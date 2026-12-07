// Off-main-thread WebGPU / WASM inference + STFT/ISTFT worker for HD (MDX-Net) and 6-stem (HT-Demucs).
// Keeps offscreen.html audio transport and studio.html UI 100% responsive during DSP and GPU/WASM runs,
// and automatically upgrades HD MDX-Net to FP16 when WebGPU shader-f16 is available (-50% VRAM, ~1.6x GPU speed).
import './dsp.js';
import './onnx-fp16.js';
import * as ortModule from './vendor/ort/ort.webgpu.bundle.min.mjs';

const ort = ortModule.default || ortModule;
const dsp = globalThis.KaraokeDSP;
const fp16Conv = globalThis.KaraokeOnnxFp16;

const PACKET_FRAMES = 512;
const HD_EDGE_PACKETS = 16;
const HD_STEP_PACKETS = 103;
const SIX_EDGE_PACKETS = 84;
const SIX_STEP_PACKETS = 504;
const SIX_FAST_LEFT_PACKETS = 392;
const SIX_FAST_STEP_PACKETS = 216;

let mode = null;
let session = null;
let spec = null;
let inputNames = [];
let outputNames = [];
let closing = false;
let msgChain = Promise.resolve();

async function detectWebGpu() {
  if (typeof navigator === 'undefined' || !navigator.gpu) return { ok: false, hasF16: false };
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
      || await navigator.gpu.requestAdapter();
    if (!adapter) return { ok: false, hasF16: false };
    return { ok: true, hasF16: !!adapter.features?.has('shader-f16') };
  } catch {
    return { ok: false, hasF16: false };
  }
}

async function runHd(left, right) {
  if (closing || !session || !spec) throw new Error('closed');
  const len = left.length;
  const specIn = spec.forward(left, right);
  const inName = inputNames[0] || 'input';
  const outName = outputNames[0] || 'output';
  const tensor = new ort.Tensor('float32', specIn, [1, 4, 3072, 256]);
  const res = await session.run({ [inName]: tensor });
  if (closing || !spec) throw new Error('closed');
  const [accL, accR] = spec.inverse(res[outName].data, len);
  const vocL = new Float32Array(len);
  const vocR = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    vocL[i] = left[i] - accL[i];
    vocR[i] = right[i] - accR[i];
  }
  return { vocL, vocR, accL, accR };
}

async function runSix(stereoPlanar, startSample = 0, endSample = dsp.MODEL_SAMPLES) {
  const L = dsp.MODEL_SAMPLES;
  let peak = 0;
  for (let i = 0; i < stereoPlanar.length; i++) {
    const a = Math.abs(stereoPlanar[i]);
    if (a > peak) peak = a;
  }
  const ordered = new Float32Array(6 * 2 * L);
  if (peak <= 1e-5) return ordered;
  const specIn = spec.forward(stereoPlanar);
  const feeds = {
    mix: new ort.Tensor('float32', stereoPlanar, [1, 2, L]),
    spec_in: new ort.Tensor('float32', specIn, [1, 4, 2048, 336]),
  };
  const res = await session.run(feeds);
  if (closing || !spec) throw new Error('closed');
  const specOut = res.spec_out.data;
  const waveOut = res.wave_out.data;
  const sStart = Math.max(0, Math.min(L, startSample | 0));
  const sEnd = Math.max(sStart, Math.min(L, endSample | 0));
  const stemsF = spec.inverse(specOut, sStart, sEnd);
  const stemStride = 2 * L;
  const order = dsp.STEM_ORDER;
  for (let dstStem = 0; dstStem < 6; dstStem++) {
    const srcStem = order[dstStem];
    const dstL = dstStem * stemStride;
    const srcL = srcStem * stemStride;
    const dstR = dstL + L;
    const srcR = srcL + L;
    for (let i = sStart; i < sEnd; i++) {
      ordered[dstL + i] = waveOut[srcL + i] + stemsF[srcL + i];
      ordered[dstR + i] = waveOut[srcR + i] + stemsF[srcR + i];
    }
  }
  return ordered;
}

async function initEngine(cfg) {
  ort.env.logLevel = 'error';
  ort.env.wasm.wasmPaths = cfg.ortBase;
  ort.env.wasm.simd = true;
  ort.env.wasm.numThreads = self.crossOriginIsolated
    ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4))
    : 1;

  mode = cfg.mode;
  const rawBytes = new Uint8Array(cfg.modelBytes);
  const gpu = await detectWebGpu();
  const tryOrder = cfg.preferredBackend
    ? [cfg.preferredBackend]
    : (gpu.ok ? ['webgpu', 'wasm'] : ['wasm']);

  let lastErr = null;
  for (const ep of tryOrder) {
    // On WebGPU with shader-f16, try automatic FP16 conversion for HD and 6-stem first, falling back cleanly to FP32.
    const variants = (ep === 'webgpu' && gpu.hasF16 && fp16Conv)
      ? ['fp16', 'fp32']
      : ['fp32'];

    for (const variant of variants) {
      let curSession = null;
      try {
        let modelBuf = rawBytes;
        if (variant === 'fp16') {
          self.postMessage({
            type: 'status',
            message: mode === 'hd'
              ? 'Loading HD model in your browser (WebGPU FP16)…'
              : 'Loading 6-stem model in your browser (WebGPU FP16)…',
          });
          const converted = mode === 'hd'
            ? fp16Conv.convertSingleIoModelToFp16(rawBytes)
            : fp16Conv.convertDemucsModelToFp16(rawBytes);
          if (!converted) continue;
          modelBuf = converted;
        } else {
          self.postMessage({ type: 'status', message: `Loading the model in your browser (${ep === 'webgpu' ? 'WebGPU' : 'WASM CPU'})…` });
        }

        curSession = await ort.InferenceSession.create(modelBuf, {
          executionProviders: [ep],
          graphOptimizationLevel: 'all',
          logSeverityLevel: 3,
        });
        session = curSession;
        inputNames = curSession.inputNames || [];
        outputNames = curSession.outputNames || [];

        if (mode === 'hd') {
          spec = new dsp.MdxSpectrogram();
          const probe = dsp.makeSelfTestSignal(dsp.HD_WINDOW_SAMPLES);
          const pL = probe.subarray(0, dsp.HD_WINDOW_SAMPLES);
          const pR = probe.subarray(dsp.HD_WINDOW_SAMPLES);
          const cold = await runHd(pL, pR);
          if (!Number.isFinite(cold.vocL[1000])) throw new Error('HD output non-finite');
          const t0 = performance.now();
          const warm = await runHd(pL, pR);
          const warmMs = Math.round(performance.now() - t0);
          if (!Number.isFinite(warm.vocL[1000])) throw new Error('HD warm output non-finite');
          if (cfg.liveOnly && warmMs > 1150) {
            await curSession.release();
            session = null;
            throw new Error(`This browser cannot run HD in real time (${(warmMs / 1000).toFixed(2)} s per window). Try Fast mode or Studio.`);
          }
          return {
            backend: variant === 'fp16' ? 'webgpu-fp16' : ep,
            warmMs,
            delayMs: 2500,
            deadlineMs: 1196,
            leftPackets: HD_EDGE_PACKETS,
            stepPackets: HD_STEP_PACKETS,
            leftPadStart: false,
          };
        } else {
          spec = new dsp.DemucsSpectrogram();
          const probe = dsp.makeSelfTestSignal(dsp.MODEL_SAMPLES);
          const cold = await runSix(probe);
          let check = dsp.verifyStemsOutput(probe, cold, dsp.MODEL_SAMPLES);
          if (!check.ok) throw new Error('6-stem cold check failed: ' + check.reason);
          const t0 = performance.now();
          const warm = await runSix(probe);
          const warmMs = Math.round(performance.now() - t0);
          check = dsp.verifyStemsOutput(probe, warm, dsp.MODEL_SAMPLES);
          if (!check.ok) throw new Error('6-stem warm check failed: ' + check.reason);

          let leftPackets = SIX_EDGE_PACKETS;
          let stepPackets = SIX_STEP_PACKETS;
          let delayMs = 14000;
          if (ep === 'webgpu' && warmMs < 1500) {
            leftPackets = SIX_FAST_LEFT_PACKETS;
            stepPackets = SIX_FAST_STEP_PACKETS;
            delayMs = warmMs < 1100 ? 5500 : 6500;
          } else if (warmMs < 3500) {
            delayMs = 10500;
          }
          const deadlineMs = Math.round((stepPackets * PACKET_FRAMES * 1000) / 44100);
          if (cfg.liveOnly && warmMs > deadlineMs * 0.98) {
            await curSession.release();
            session = null;
            lastErr = new Error(`This browser cannot run six stems in real time (${(warmMs / 1000).toFixed(1)} s per window). Try Fast mode or Studio.`);
            break;
          }
          return {
            backend: variant === 'fp16' ? 'webgpu-fp16' : ep,
            warmMs,
            delayMs,
            deadlineMs,
            leftPackets,
            stepPackets,
            leftPadStart: true,
          };
        }
      } catch (err) {
        lastErr = err;
        session = null;
        try { await curSession?.release(); } catch {}
      }
    }
  }
  throw lastErr || new Error('Could not start the separation engine in your browser.');
}

async function handleMessage(data) {
  try {
    if (data.type === 'init') {
      closing = false;
      const meta = await initEngine(data);
      self.postMessage({ type: 'ready', meta });
      return;
    }
    if (data.type === 'hd') {
      const left = new Float32Array(data.left);
      const right = new Float32Array(data.right);
      const out = await runHd(left, right);
      self.postMessage(
        { type: 'done', id: data.id, vocL: out.vocL.buffer, vocR: out.vocR.buffer, accL: out.accL.buffer, accR: out.accR.buffer },
        [out.vocL.buffer, out.vocR.buffer, out.accL.buffer, out.accR.buffer]
      );
      return;
    }
    if (data.type === 'six') {
      const planar = new Float32Array(data.planar);
      const stems = await runSix(planar, data.startSample, data.endSample);
      self.postMessage({ type: 'done', id: data.id, stems: stems.buffer }, [stems.buffer]);
      return;
    }
    if (data.type === 'close') {
      if (session) { try { await session.release(); } catch {} session = null; }
      spec = null;
      closing = false;
      self.postMessage({ type: 'closed', id: data.id });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: data?.id, message: String(err?.message || err) });
  }
}

self.onmessage = ({ data }) => {
  if (data?.type === 'close') closing = true;
  msgChain = msgChain.then(() => handleMessage(data), () => handleMessage(data));
};
