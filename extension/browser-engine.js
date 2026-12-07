// In-browser WebGPU / WASM AI audio separator using ONNX Runtime Web + KaraokeDSP + KaraokeModelStore.
// Runs directly inside offscreen.html (live streaming) or studio.html (0 ms full-song separation) with zero Python needed.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeBrowserEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  const PACKET_FRAMES = 512;
  const HD_WINDOW_PACKETS = 135;
  const HD_EDGE_PACKETS = 16;
  const HD_STEP_PACKETS = HD_WINDOW_PACKETS - 2 * HD_EDGE_PACKETS; // 103
  const SIX_WINDOW_PACKETS = 672;
  const SIX_EDGE_PACKETS = 84;
  const SIX_STEP_PACKETS = SIX_WINDOW_PACKETS - 2 * SIX_EDGE_PACKETS; // 504
  const SIX_FAST_LEFT_PACKETS = 392;
  const SIX_FAST_STEP_PACKETS = 216;
  const SIX_XFADE_PACKETS = 16;

  let ortModulePromise = null;

  async function loadOrt() {
    if (!ortModulePromise) {
      const base = (typeof chrome !== 'undefined' && chrome.runtime?.getURL)
        ? chrome.runtime.getURL('vendor/ort/')
        : './vendor/ort/';
      ortModulePromise = import(base + 'ort.webgpu.bundle.min.mjs').then((mod) => {
        const ort = mod.default || mod;
        ort.env.wasm.wasmPaths = base;
        ort.env.wasm.simd = true;
        ort.env.wasm.numThreads = self.crossOriginIsolated
          ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4))
          : 1;
        return ort;
      });
    }
    return ortModulePromise;
  }

  async function hasWebGpu() {
    if (typeof navigator === 'undefined' || !navigator.gpu) return false;
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
        || await navigator.gpu.requestAdapter();
      return !!adapter;
    } catch {
      return false;
    }
  }

  async function ensureModelBytes(mode, onStatus) {
    const store = root.KaraokeModelStore;
    if (!store) throw new Error('KaraokeModelStore not loaded');
    let cached = await store.getModel(mode);
    if (cached?.bytes) return cached.bytes;
    if (mode === 'hd') {
      onStatus?.('Downloading the HD model (64 MB)…');
      const dl = await store.downloadModel('hd', (p) => {
        if (p.stage === 'download') onStatus?.(`Downloading HD model: ${p.pct}%…`);
        else if (p.stage === 'verify') onStatus?.('Verifying the HD model…');
      });
      return dl.bytes;
    }
    throw new Error('Use the complete GitHub download or import the six-stem model in Studio.');
  }

  class BrowserSession {
    constructor(mode, ort, session, backend, dsp, spec, meta) {
      this.mode = mode;
      this.ort = ort;
      this.session = session;
      this.backend = backend; // 'webgpu' | 'wasm'
      this.dsp = dsp;
      this.spec = spec;
      this.inputNames = session.inputNames || [];
      this.outputNames = session.outputNames || [];
      this.warmMs = meta.warmMs;
      this.delayMs = meta.delayMs;
      this.deadlineMs = meta.deadlineMs;
      this.leftPackets = meta.leftPackets;
      this.stepPackets = meta.stepPackets;
      this.leftPadStart = meta.leftPadStart;
      this.closed = false;
      this._inFlight = Promise.resolve();
    }

    _runSerialized(fn) {
      const p = this._inFlight.then(fn, fn);
      this._inFlight = p.catch(() => {});
      return p;
    }

    async separateHdWindow(left, right) {
      return this._runSerialized(async () => {
        if (this.closed) throw new Error('closed');
        const len = left.length;
        const specIn = this.spec.forward(left, right);
        const inName = this.inputNames[0] || 'input';
        const outName = this.outputNames[0] || 'output';
        const tensor = new this.ort.Tensor('float32', specIn, [1, 4, 3072, 256]);
        const res = await this.session.run({ [inName]: tensor });
        const [accL, accR] = this.spec.inverse(res[outName].data, len);
        const vocL = new Float32Array(len);
        const vocR = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          vocL[i] = left[i] - accL[i];
          vocR[i] = right[i] - accR[i];
        }
        return { vocL, vocR, accL, accR };
      });
    }

    // stereoPlanar: Float32Array of length 2 * MODEL_SAMPLES ([L..., R...])
    // Optional [startSample, endSample) skips inverse STFT outside the kept output slice!
    // returns Float32Array of shape [6, 2, MODEL_SAMPLES] ordered as [drums, bass, vocals, other, guitar, piano]
    async separateSixWindow(stereoPlanar, startSample = 0, endSample = this.dsp.MODEL_SAMPLES) {
      return this._runSerialized(async () => {
        if (this.closed) throw new Error('closed');
        const L = this.dsp.MODEL_SAMPLES;
        let peak = 0;
        for (let i = 0; i < stereoPlanar.length; i++) {
          const a = Math.abs(stereoPlanar[i]);
          if (a > peak) peak = a;
        }
        if (peak <= 1e-5) return new Float32Array(6 * 2 * L);
        const specIn = this.spec.forward(stereoPlanar);
        const feeds = {
          mix: new this.ort.Tensor('float32', stereoPlanar, [1, 2, L]),
          spec_in: new this.ort.Tensor('float32', specIn, [1, 4, 2048, 336]),
        };
        const res = await this.session.run(feeds);
        const specOut = res.spec_out.data;
        const waveOut = res.wave_out.data;
        const sStart = Math.max(0, Math.min(L, startSample | 0));
        const sEnd = Math.max(sStart, Math.min(L, endSample | 0));
        const stemsF = this.spec.inverse(specOut, sStart, sEnd); // [6, 2, L] (exact inside [sStart, sEnd))
        if (!this._sixOrdered) this._sixOrdered = new Float32Array(6 * 2 * L);
        const ordered = this._sixOrdered;
        const stemStride = 2 * L;
        const order = this.dsp.STEM_ORDER;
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
      });
    }

    async close() {
      if (this.closed) return;
      this.closed = true;
      try { await this._inFlight.catch(() => {}); } catch {}
      try { await this.session.release(); } catch {}
    }
  }

  async function createWorkerBrowserSession(mode, bytes, options = {}) {
    const dsp = root.KaraokeDSP;
    const getUrl = (p) => (typeof chrome !== 'undefined' && chrome.runtime?.getURL) ? chrome.runtime.getURL(p) : './' + p;
    const workerUrl = getUrl('ml-worker.js');
    const ortBase = getUrl('vendor/ort/');
    const modelBuf = options.modelBytes
      ? bytes.slice().buffer
      : ((bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) ? bytes.buffer : bytes.slice().buffer);

    return new Promise((resolve, reject) => {
      const w = new Worker(workerUrl, { type: 'module' });
      let nextId = 1;
      let initialized = false;
      let closed = false;
      const pending = new Map();

      function failAll(err) {
        for (const { rej } of pending.values()) rej(err);
        pending.clear();
      }

      const proxy = {
        mode,
        dsp,
        backend: 'wasm',
        warmMs: 0,
        delayMs: mode === 'six' ? 14000 : 2500,
        deadlineMs: mode === 'six' ? 5851 : 1196,
        leftPackets: mode === 'six' ? SIX_EDGE_PACKETS : HD_EDGE_PACKETS,
        stepPackets: mode === 'six' ? SIX_STEP_PACKETS : HD_STEP_PACKETS,
        leftPadStart: mode === 'six',
        separateHdWindow(left, right) {
          if (closed) return Promise.reject(new Error('closed'));
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej, kind: 'hd' });
            const lBuf = left.slice().buffer;
            const rBuf = right.slice().buffer;
            w.postMessage({ type: 'hd', id, left: lBuf, right: rBuf }, [lBuf, rBuf]);
          });
        },
        separateSixWindow(stereoPlanar, startSample = 0, endSample = dsp.MODEL_SAMPLES) {
          if (closed) return Promise.reject(new Error('closed'));
          return new Promise((res, rej) => {
            const id = nextId++;
            pending.set(id, { res, rej, kind: 'six' });
            const pBuf = stereoPlanar.slice().buffer;
            w.postMessage({ type: 'six', id, planar: pBuf, startSample, endSample }, [pBuf]);
          });
        },
        async close() {
          if (closed) return;
          closed = true;
          failAll(new Error('closed'));
          try {
            await new Promise((done) => {
              const timer = setTimeout(done, 400);
              const id = nextId++;
              const prev = w.onmessage;
              w.onmessage = (ev) => {
                if (ev.data?.type === 'closed' && ev.data?.id === id) { clearTimeout(timer); done(); }
                else prev?.(ev);
              };
              w.postMessage({ type: 'close', id });
            });
          } catch {}
          try { w.terminate(); } catch {}
        },
      };

      w.onerror = (e) => {
        const err = new Error(e?.message || 'ML worker failed');
        closed = true;
        try { w.terminate(); } catch {}
        if (!initialized) reject(err);
        else failAll(err);
      };

      w.onmessage = ({ data }) => {
        if (data.type === 'status') {
          options.onStatus?.(data.message);
          return;
        }
        if (data.type === 'ready') {
          initialized = true;
          Object.assign(proxy, data.meta);
          resolve(proxy);
          return;
        }
        if (data.type === 'error' && !initialized) {
          closed = true;
          try { w.terminate(); } catch {}
          reject(new Error(data.message || 'ML worker init failed'));
          return;
        }
        const slot = pending.get(data.id);
        if (!slot) return;
        pending.delete(data.id);
        if (data.type === 'error') {
          slot.rej(new Error(data.message || 'ML worker error'));
        } else if (slot.kind === 'hd') {
          slot.res({
            vocL: new Float32Array(data.vocL),
            vocR: new Float32Array(data.vocR),
            accL: new Float32Array(data.accL),
            accR: new Float32Array(data.accR),
          });
        } else {
          slot.res(new Float32Array(data.stems));
        }
      };

      w.postMessage({
        type: 'init',
        mode,
        ortBase,
        modelBytes: modelBuf,
        preferredBackend: options.preferredBackend || null,
        liveOnly: !!options.liveOnly,
      }, [modelBuf]);
    });
  }

  async function createBrowserSession(mode, options = {}) {
    const dsp = root.KaraokeDSP;
    if (!dsp) throw new Error('KaraokeDSP not loaded');
    const onStatus = options.onStatus;
    const bytes = options.modelBytes || await ensureModelBytes(mode, onStatus);

    // Run HD and 6-stem DSP + WebGPU/WASM inference off the main thread whenever Web Workers are available.
    if (typeof Worker !== 'undefined' && !options.inThread) {
      return createWorkerBrowserSession(mode, bytes, options);
    }

    const ort = await loadOrt();

    const tryOrder = options.preferredBackend
      ? [options.preferredBackend]
      : ((await hasWebGpu()) ? ['webgpu', 'wasm'] : ['wasm']);

    let lastErr = null;
    for (const ep of tryOrder) {
      let session = null;
      try {
        onStatus?.(`Loading the model in your browser (${ep === 'webgpu' ? 'WebGPU' : 'WASM CPU'})…`);
        session = await ort.InferenceSession.create(bytes, {
          executionProviders: [ep],
          graphOptimizationLevel: 'all',
        });

        if (mode === 'hd') {
          const spec = new dsp.MdxSpectrogram();
          const probe = dsp.makeSelfTestSignal(dsp.HD_WINDOW_SAMPLES);
          const pL = probe.subarray(0, dsp.HD_WINDOW_SAMPLES);
          const pR = probe.subarray(dsp.HD_WINDOW_SAMPLES);
          const tmp = new BrowserSession('hd', ort, session, ep, dsp, spec, {
            warmMs: 0, delayMs: 2500, deadlineMs: 1196,
            leftPackets: HD_EDGE_PACKETS, stepPackets: HD_STEP_PACKETS, leftPadStart: false,
          });
          // Cold + warm self-test
          const cold = await tmp.separateHdWindow(pL, pR);
          if (!Number.isFinite(cold.vocL[1000])) throw new Error('HD output non-finite');
          const t0 = performance.now();
          const warm = await tmp.separateHdWindow(pL, pR);
          const warmMs = Math.round(performance.now() - t0);
          if (!Number.isFinite(warm.vocL[1000])) throw new Error('HD warm output non-finite');
          if (options.liveOnly && warmMs > 1150) {
            await tmp.close();
            throw new Error(`This browser cannot run HD in real time (${(warmMs / 1000).toFixed(2)} s per window). Try Studio or the optional Windows HD engine.`);
          }
          tmp.warmMs = warmMs;
          return tmp;
        } else {
          const spec = new dsp.DemucsSpectrogram();
          const probe = dsp.makeSelfTestSignal(dsp.MODEL_SAMPLES);
          const tmp = new BrowserSession('six', ort, session, ep, dsp, spec, {
            warmMs: 0, delayMs: 14000, deadlineMs: 5851,
            leftPackets: SIX_EDGE_PACKETS, stepPackets: SIX_STEP_PACKETS, leftPadStart: true,
          });
          const cold = await tmp.separateSixWindow(probe);
          let check = dsp.verifyStemsOutput(probe, cold, dsp.MODEL_SAMPLES);
          if (!check.ok) throw new Error('6-stem cold check failed: ' + check.reason);
          const t0 = performance.now();
          const warm = await tmp.separateSixWindow(probe);
          const warmMs = Math.round(performance.now() - t0);
          check = dsp.verifyStemsOutput(probe, warm, dsp.MODEL_SAMPLES);
          if (!check.ok) throw new Error('6-stem warm check failed: ' + check.reason);

          tmp.warmMs = warmMs;
          if (ep === 'webgpu' && warmMs < 1500) {
            tmp.leftPackets = SIX_FAST_LEFT_PACKETS;
            tmp.stepPackets = SIX_FAST_STEP_PACKETS;
            tmp.leftPadStart = true;
            tmp.delayMs = warmMs < 1100 ? 5500 : 6500;
          } else if (warmMs < 3500) {
            tmp.leftPackets = SIX_EDGE_PACKETS;
            tmp.stepPackets = SIX_STEP_PACKETS;
            tmp.leftPadStart = true;
            tmp.delayMs = 10500;
          } else {
            tmp.leftPackets = SIX_EDGE_PACKETS;
            tmp.stepPackets = SIX_STEP_PACKETS;
            tmp.leftPadStart = true;
            tmp.delayMs = 14000;
          }
          tmp.deadlineMs = Math.round((tmp.stepPackets * PACKET_FRAMES * 1000) / 44100);
          if (options.liveOnly && warmMs > tmp.deadlineMs * 0.98) {
            await tmp.close();
            lastErr = new Error(`This browser cannot run six stems in real time (${(warmMs / 1000).toFixed(1)} s per window). Try Studio or the optional Windows six-stem engine.`);
            continue;
          }
          return tmp;
        }
      } catch (err) {
        lastErr = err;
        try { await session?.release(); } catch {}
      }
    }
    throw lastErr || new Error('Could not start the separation engine in your browser.');
  }

  // Live packet adapter matching offscreen.js WebSocket transport interface
  function createLiveAdapter(browserSession, { onStemPacket, onPerformance, onError }) {
    const mode = browserSession.mode;
    const winPackets = mode === 'six' ? SIX_WINDOW_PACKETS : HD_WINDOW_PACKETS;
    const leftPackets = browserSession.leftPackets;
    const stepPackets = browserSession.stepPackets;
    const leftPadStart = browserSession.leftPadStart;
    const stemCount = mode === 'six' ? 6 : 4;
    const blocks = [];
    let expected = null;
    let first = 0;
    let generation = 0;
    const queue = [];
    let running = false;
    let closed = false;
    let prevTail = null;
    let expectedStart = null;

    async function drainQueue() {
      if (running || closed) return;
      running = true;
      try {
        while (queue.length && !closed) {
          const item = queue.shift();
          if (item.gen !== generation) {
            prevTail = null;
            expectedStart = null;
            continue;
          }
          if (item.bypass) {
            prevTail = null;
            expectedStart = null;
            onPerformance?.(0);
            for (let i = 0; i < stepPackets; i++) {
              if (closed || item.gen !== generation) break;
              const buf = new ArrayBuffer(4 + stemCount * 2 * PACKET_FRAMES * 4);
              new DataView(buf).setInt32(0, item.start + i * PACKET_FRAMES, true);
              onStemPacket(buf, 0);
            }
            continue;
          }
          const t0 = performance.now();
          if (mode === 'hd') {
            const { vocL, vocR } = await browserSession.separateHdWindow(item.left, item.right);
            const ms = Math.round((performance.now() - t0) * 10) / 10;
            if (closed || item.gen !== generation) continue;
            onPerformance?.(ms);
            const begin = leftPackets * PACKET_FRAMES;
            for (let i = 0; i < stepPackets; i++) {
              if (closed || item.gen !== generation) break;
              const buf = new ArrayBuffer(4 + stemCount * 2 * PACKET_FRAMES * 4);
              new DataView(buf).setInt32(0, item.start + i * PACKET_FRAMES, true);
              const out = new Float32Array(buf, 4);
              const off = begin + i * PACKET_FRAMES;
              // vocal stem = index 2 -> channels 4,5
              out.set(vocL.subarray(off, off + PACKET_FRAMES), 4 * PACKET_FRAMES);
              out.set(vocR.subarray(off, off + PACKET_FRAMES), 5 * PACKET_FRAMES);
              onStemPacket(buf, item.mask);
            }
          } else {
            const L = browserSession.dsp.MODEL_SAMPLES;
            const begin = leftPackets * PACKET_FRAMES;
            const stepSamples = stepPackets * PACKET_FRAMES;
            const xfadeSamples = SIX_XFADE_PACKETS * PACKET_FRAMES;
            const sliceEnd = Math.min(L, begin + stepSamples + xfadeSamples);
            const stems = await browserSession.separateSixWindow(item.planar, begin, sliceEnd);
            const ms = Math.round((performance.now() - t0) * 10) / 10;
            if (closed || item.gen !== generation) {
              prevTail = null;
              expectedStart = null;
              continue;
            }
            onPerformance?.(ms);
            const chunk = new Float32Array(12 * stepSamples);
            for (let ch = 0; ch < 12; ch++) {
              chunk.set(stems.subarray(ch * L + begin, ch * L + begin + stepSamples), ch * stepSamples);
            }
            if (expectedStart === item.start && prevTail) {
              browserSession.dsp.crossfadePlanar(prevTail, chunk, 12, stepSamples, xfadeSamples);
            }
            if (begin + stepSamples + xfadeSamples <= L) {
              prevTail = new Float32Array(12 * xfadeSamples);
              for (let ch = 0; ch < 12; ch++) {
                prevTail.set(
                  stems.subarray(ch * L + begin + stepSamples, ch * L + begin + stepSamples + xfadeSamples),
                  ch * xfadeSamples
                );
              }
            } else {
              prevTail = null;
            }
            expectedStart = item.start + stepSamples;
            for (let i = 0; i < stepPackets; i++) {
              if (closed || item.gen !== generation) {
                prevTail = null;
                expectedStart = null;
                break;
              }
              const buf = new ArrayBuffer(4 + 12 * PACKET_FRAMES * 4);
              new DataView(buf).setInt32(0, item.start + i * PACKET_FRAMES, true);
              const out = new Float32Array(buf, 4);
              const pOff = i * PACKET_FRAMES;
              for (let ch = 0; ch < 12; ch++) {
                out.set(chunk.subarray(ch * stepSamples + pOff, ch * stepSamples + pOff + PACKET_FRAMES), ch * PACKET_FRAMES);
              }
              onStemPacket(buf, item.mask);
            }
          }
        }
      } catch (err) {
        if (!closed) onError?.(err);
      } finally {
        running = false;
      }
    }

    return {
      backend: 'browser:' + browserSession.backend,
      delayMs: browserSession.delayMs,
      deadlineMs: browserSession.deadlineMs,
      warmMs: browserSession.warmMs,
      send(packetBuffer) {
        if (closed) return false;
        const view = new DataView(packetBuffer);
        const frame = view.getInt32(0, true);
        const mask = view.getUint32(4, true);
        const floats = new Float32Array(packetBuffer, 8);
        const left = floats.slice(0, PACKET_FRAMES);
        const right = floats.slice(PACKET_FRAMES, 2 * PACKET_FRAMES);

        if (expected !== null && frame !== expected) {
          generation++;
          queue.length = 0;
          blocks.length = 0;
        }
        if (blocks.length === 0) {
          if (leftPadStart && leftPackets > 0) {
            const z = new Float32Array(PACKET_FRAMES);
            for (let i = 0; i < leftPackets; i++) blocks.push([z, z, 0]);
            first = frame - leftPackets * PACKET_FRAMES;
          } else {
            first = frame;
          }
        }
        blocks.push([left, right, mask]);
        expected = frame + PACKET_FRAMES;
        if (blocks.length < winPackets) return true;

        const start = first + leftPackets * PACKET_FRAMES;
        let windowMask = 0;
        for (let i = 0; i < winPackets; i++) windowMask |= blocks[i][2];
        if (windowMask === 0) {
          if (queue.length >= 2) queue.shift();
          queue.push({ gen: generation, start, bypass: true, mask: 0 });
        } else if (mode === 'hd') {
          const total = winPackets * PACKET_FRAMES;
          const wL = new Float32Array(total);
          const wR = new Float32Array(total);
          for (let i = 0; i < winPackets; i++) {
            wL.set(blocks[i][0], i * PACKET_FRAMES);
            wR.set(blocks[i][1], i * PACKET_FRAMES);
          }
          if (queue.length >= 2) queue.shift();
          queue.push({ gen: generation, start, left: wL, right: wR, mask: windowMask });
        } else {
          const L = browserSession.dsp.MODEL_SAMPLES;
          const planar = new Float32Array(2 * L);
          for (let i = 0; i < winPackets; i++) {
            const pos = i * PACKET_FRAMES;
            const copy = Math.min(PACKET_FRAMES, L - pos);
            if (copy <= 0) break;
            planar.set(blocks[i][0].subarray(0, copy), pos);
            planar.set(blocks[i][1].subarray(0, copy), L + pos);
          }
          if (queue.length >= 2) queue.shift();
          queue.push({ gen: generation, start, planar, mask: windowMask });
        }
        blocks.splice(0, stepPackets);
        first += stepPackets * PACKET_FRAMES;
        drainQueue();
        return true;
      },
      async close() {
        closed = true;
        queue.length = 0;
        blocks.length = 0;
        await browserSession.close();
      },
    };
  }

  // Full-song 0 ms offline separator for studio.html (returns planar [stem][ch] Float32Arrays at 44100 Hz)
  async function separateFullSong(browserSession, left, right, onProgress, abortSignal) {
    const mode = browserSession.mode;
    const totalSamples = left.length;
    const startedAt = performance.now();

    if (mode === 'hd') {
      const winLen = HD_WINDOW_PACKETS * PACKET_FRAMES; // 69120
      const edge = HD_EDGE_PACKETS * PACKET_FRAMES; // 8192
      const step = HD_STEP_PACKETS * PACKET_FRAMES; // 52736
      const fade = 4096;
      const vocL = new Float32Array(totalSamples);
      const vocR = new Float32Array(totalSamples);
      const instL = new Float32Array(totalSamples);
      const instR = new Float32Array(totalSamples);
      const totalWindows = Math.max(1, Math.ceil(totalSamples / step));
      let prevTail = null;

      for (let w = 0; w < totalWindows; w++) {
        if (abortSignal?.aborted) throw new Error('Separation canceled.');
        const outStart = w * step;
        const winStart = outStart - edge;
        const wL = new Float32Array(winLen);
        const wR = new Float32Array(winLen);
        for (let i = 0; i < winLen; i++) {
          const s = winStart + i;
          if (s >= 0 && s < totalSamples) { wL[i] = left[s]; wR[i] = right[s]; }
        }
        const { vocL: vL, vocR: vR, accL: aL, accR: aR } = await browserSession.separateHdWindow(wL, wR);
        const copyLen = Math.min(step, totalSamples - outStart);
        const chunk = new Float32Array(4 * copyLen);
        chunk.set(vL.subarray(edge, edge + copyLen), 0);
        chunk.set(vR.subarray(edge, edge + copyLen), copyLen);
        chunk.set(aL.subarray(edge, edge + copyLen), 2 * copyLen);
        chunk.set(aR.subarray(edge, edge + copyLen), 3 * copyLen);
        if (prevTail) browserSession.dsp.crossfadePlanar(prevTail, chunk, 4, copyLen, fade);
        if (edge + step + fade <= winLen) {
          prevTail = new Float32Array(4 * fade);
          prevTail.set(vL.subarray(edge + step, edge + step + fade), 0);
          prevTail.set(vR.subarray(edge + step, edge + step + fade), fade);
          prevTail.set(aL.subarray(edge + step, edge + step + fade), 2 * fade);
          prevTail.set(aR.subarray(edge + step, edge + step + fade), 3 * fade);
        }
        vocL.set(chunk.subarray(0, copyLen), outStart);
        vocR.set(chunk.subarray(copyLen, 2 * copyLen), outStart);
        instL.set(chunk.subarray(2 * copyLen, 3 * copyLen), outStart);
        instR.set(chunk.subarray(3 * copyLen, 4 * copyLen), outStart);

        const done = w + 1;
        const elapsed = (performance.now() - startedAt) / 1000;
        const etaSec = (elapsed / done) * (totalWindows - done);
        onProgress?.({ done, total: totalWindows, pct: Math.round((done * 100) / totalWindows), etaSec, backend: browserSession.backend });
      }
      return {
        mode: 'hd',
        sampleRate: 44100,
        length: totalSamples,
        stems: [
          { id: 'vocals', label: 'Vocals', left: vocL, right: vocR },
          { id: 'instrumental', label: 'Instrumental', left: instL, right: instR },
        ],
      };
    }

    // 6-stem symmetric full-context separation
    const L = browserSession.dsp.MODEL_SAMPLES;
    const edge = SIX_EDGE_PACKETS * PACKET_FRAMES; // 43008
    const step = SIX_STEP_PACKETS * PACKET_FRAMES; // 258048
    const fade = SIX_XFADE_PACKETS * PACKET_FRAMES; // 8192
    const names = [
      ['drums', 'Drums'],
      ['bass', 'Bass'],
      ['vocals', 'Vocals'],
      ['other', 'Other'],
      ['guitar', 'Guitar'],
      ['piano', 'Piano / Keys'],
    ];
    const stemLefts = names.map(() => new Float32Array(totalSamples));
    const stemRights = names.map(() => new Float32Array(totalSamples));
    const totalWindows = Math.max(1, Math.ceil(totalSamples / step));
    let prevTail = null;

    for (let w = 0; w < totalWindows; w++) {
      if (abortSignal?.aborted) throw new Error('Separation canceled.');
      const outStart = w * step;
      const winStart = outStart - edge;
      const planar = new Float32Array(2 * L);
      for (let i = 0; i < L; i++) {
        const s = winStart + i;
        if (s >= 0 && s < totalSamples) {
          planar[i] = left[s];
          planar[L + i] = right[s];
        }
      }
      const copyLen = Math.min(step, totalSamples - outStart);
      const stems = await browserSession.separateSixWindow(planar, edge, Math.min(L, edge + copyLen + fade)); // [6, 2, L]
      const chunk = new Float32Array(12 * copyLen);
      for (let ch = 0; ch < 12; ch++) {
        chunk.set(stems.subarray(ch * L + edge, ch * L + edge + copyLen), ch * copyLen);
      }
      if (prevTail) browserSession.dsp.crossfadePlanar(prevTail, chunk, 12, copyLen, fade);
      if (edge + step + fade <= L) {
        prevTail = new Float32Array(12 * fade);
        for (let ch = 0; ch < 12; ch++) {
          prevTail.set(stems.subarray(ch * L + edge + step, ch * L + edge + step + fade), ch * fade);
        }
      }
      for (let s = 0; s < 6; s++) {
        stemLefts[s].set(chunk.subarray((s * 2) * copyLen, (s * 2 + 1) * copyLen), outStart);
        stemRights[s].set(chunk.subarray((s * 2 + 1) * copyLen, (s * 2 + 2) * copyLen), outStart);
      }
      const done = w + 1;
      const elapsed = (performance.now() - startedAt) / 1000;
      const etaSec = (elapsed / done) * (totalWindows - done);
      onProgress?.({ done, total: totalWindows, pct: Math.round((done * 100) / totalWindows), etaSec, backend: browserSession.backend });
    }
    return {
      mode: 'six',
      sampleRate: 44100,
      length: totalSamples,
      stems: names.map(([id, label], idx) => ({ id, label, left: stemLefts[idx], right: stemRights[idx] })),
    };
  }

  // Spectral vocal cleanup matching engine.py's KaraokeCleanup (1024-pt periodic sqrt-Hann).
  class FastKaraokeCleanup {
    constructor(dsp) {
      const N = 2 * PACKET_FRAMES; // 1024
      this.fft = new dsp.RealFFT(N);
      this.win = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        this.win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
      }
      this.tmp = new Float32Array(N);
      this.vRe = [new Float32Array(PACKET_FRAMES + 1), new Float32Array(PACKET_FRAMES + 1)];
      this.vIm = [new Float32Array(PACKET_FRAMES + 1), new Float32Array(PACKET_FRAMES + 1)];
      this.rRe = [new Float32Array(PACKET_FRAMES + 1), new Float32Array(PACKET_FRAMES + 1)];
      this.rIm = [new Float32Array(PACKET_FRAMES + 1), new Float32Array(PACKET_FRAMES + 1)];
      this.cleaned = [new Float32Array(N), new Float32Array(N)];
      this.reset();
    }

    reset() {
      this.original = new Float32Array(2 * PACKET_FRAMES);
      this.stems = new Float32Array(4 * 2 * PACKET_FRAMES);
      this.tail = new Float32Array(2 * PACKET_FRAMES);
      this.vocalsOnly = false;
    }

    push(original, stems, vocalsOnly) {
      const delayed = this.stems;
      if (this.vocalsOnly || vocalsOnly) {
        const N = 2 * PACKET_FRAMES;
        const bins = PACKET_FRAMES + 1;
        const win = this.win;
        const tmp = this.tmp;
        const vocOff = 2 * 2 * PACKET_FRAMES;
        for (let c = 0; c < 2; c++) {
          const chOff = c * PACKET_FRAMES;
          // Windowed voice [previous_voice, next_voice]
          for (let i = 0; i < PACKET_FRAMES; i++) {
            const pv = this.vocalsOnly ? delayed[vocOff + chOff + i] : 0;
            const nv = vocalsOnly ? stems[vocOff + chOff + i] : 0;
            tmp[i] = pv * win[i];
            tmp[PACKET_FRAMES + i] = nv * win[PACKET_FRAMES + i];
          }
          this.fft.forward(tmp, this.vRe[c], this.vIm[c]);
          // Windowed residual [this.original - prev_voice, original - next_voice]
          for (let i = 0; i < PACKET_FRAMES; i++) {
            const pv = this.vocalsOnly ? delayed[vocOff + chOff + i] : 0;
            const nv = vocalsOnly ? stems[vocOff + chOff + i] : 0;
            tmp[i] = (this.original[chOff + i] - pv) * win[i];
            tmp[PACKET_FRAMES + i] = (original[chOff + i] - nv) * win[PACKET_FRAMES + i];
          }
          this.fft.forward(tmp, this.rRe[c], this.rIm[c]);
        }
        for (let k = 0; k < bins; k++) {
          const vp = this.vRe[0][k] ** 2 + this.vIm[0][k] ** 2 + this.vRe[1][k] ** 2 + this.vIm[1][k] ** 2;
          const rp = this.rRe[0][k] ** 2 + this.rIm[0][k] ** 2 + this.rRe[1][k] ** 2 + this.rIm[1][k] ** 2;
          const gain = 1 - (0.8 * vp) / (vp + rp + 1e-12);
          this.rRe[0][k] *= gain;
          this.rIm[0][k] *= gain;
          this.rRe[1][k] *= gain;
          this.rIm[1][k] *= gain;
        }
        for (let c = 0; c < 2; c++) {
          const chOff = c * PACKET_FRAMES;
          this.fft.inverse(this.rRe[c], this.rIm[c], this.cleaned[c]);
          for (let i = 0; i < N; i++) this.cleaned[c][i] *= win[i];
          if (this.vocalsOnly) {
            for (let i = 0; i < PACKET_FRAMES; i++) {
              delayed[vocOff + chOff + i] = this.original[chOff + i] - (this.tail[chOff + i] + this.cleaned[c][i]);
            }
          }
          for (let i = 0; i < PACKET_FRAMES; i++) {
            this.tail[chOff + i] = this.cleaned[c][PACKET_FRAMES + i];
          }
        }
      } else {
        this.tail.fill(0);
      }
      this.original = original;
      this.stems = stems;
      this.vocalsOnly = vocalsOnly;
      return delayed;
    }
  }

  // Ultra-low-latency (~116 ms) 4-stem in-browser separator powered by 3 parallel pure-WASM Web Workers.
  async function createFastBrowserAdapter(callbacks = {}) {
    const dsp = root.KaraokeDSP;
    if (!dsp) throw new Error('KaraokeDSP not loaded');
    const getUrl = (p) => (typeof chrome !== 'undefined' && chrome.runtime?.getURL) ? chrome.runtime.getURL(p) : './' + p;
    const ortBase = getUrl('vendor/ort/');
    const workerUrl = getUrl('fast-worker.js');
    const branchFiles = ['drums', 'bass', 'vocals'];
    const idleBranchMs = Number.isFinite(callbacks.idleBranchMs) ? Math.max(0, callbacks.idleBranchMs) : 30000;

    let cb = { ...callbacks };
    const branches = new Set();
    const workers = new Array(branchFiles.length);
    const lastUsedAt = [0, 0, 0];
    const failedBranches = new Set();
    let loadingBranch = false;
    let closed = false;

    let fatalError = null;
    function spawnBranch(name, branchIndex) {
      return new Promise((resolve, reject) => {
        const w = new Worker(workerUrl, { type: 'module' });
        let nextId = 1;
        let initTimer;
        let dead = false;
        const pending = new Map();
        const failRuntime = (err) => {
          if (dead) return;
          dead = true;
          clearTimeout(initTimer);
          branches.delete(api);
          for (const { rej } of pending.values()) rej(err);
          pending.clear();
          try { w.terminate(); } catch {}
          if (Number.isInteger(branchIndex) && workers[branchIndex] === api) {
            workers[branchIndex] = undefined;
            if (branchIndex !== 2) failedBranches.add(branchIndex);
          }
          if (cb.onError) cb.onError(err);
          else if (!fatalError) fatalError = err;
        };
        const api = {
          name,
          worker: w,
          run(audioCopy, reset) {
            if (dead) return Promise.reject(new Error(`Worker ${name} failed`));
            return new Promise((res, rej) => {
              const id = nextId++;
              pending.set(id, { res, rej });
              try {
                w.postMessage({ type: 'run', id, reset: !!reset, audio: audioCopy.buffer }, [audioCopy.buffer]);
              } catch (err) {
                pending.delete(id);
                failRuntime(err instanceof Error ? err : new Error(String(err)));
                rej(err);
              }
            });
          },
          close(error = new Error('Worker closed before initialization')) {
            if (dead) return;
            dead = true;
            clearTimeout(initTimer);
            branches.delete(api);
            reject(error);
            for (const { rej } of pending.values()) rej(new Error('closed'));
            pending.clear();
            try { w.terminate(); } catch {}
          },
        };
        branches.add(api);
        initTimer = setTimeout(() => api.close(new Error(`Worker ${name} initialization timed out`)), 30000);
        let initialized = false;
        w.onerror = (e) => {
          const err = new Error(e?.message || `Worker ${name} failed`);
          if (!initialized) api.close(err);
          else failRuntime(err);
        };
        w.onmessage = ({ data }) => {
          if (data.type === 'ready') {
            clearTimeout(initTimer);
            initialized = true;
            resolve(api);
            return;
          }
          const slot = pending.get(data.id);
          if (slot) {
            pending.delete(data.id);
            if (data.type === 'done') slot.res(new Float32Array(data.out));
            else slot.rej(new Error(data.message || 'worker error'));
          } else if (data.type === 'error') {
            const err = new Error(data.message || `Worker ${name} error`);
            if (!initialized) api.close(err);
            else failRuntime(err);
          }
        };
        try {
          w.postMessage({ type: 'init', ortBase, modelUrl: getUrl(`models/fast/${name}.onnx`) });
        } catch (error) {
          api.close(error);
        }
      });
    }

    cb.onStatus?.('Starting Fast mode…');
    // The default karaoke mix needs only the vocal model.
    try {
      workers[2] = await spawnBranch(branchFiles[2], 2);
      lastUsedAt[2] = performance.now();
    } catch (error) {
      for (const branch of branches) branch.close();
      throw error;
    }
    const cleanup = new FastKaraokeCleanup(dsp);
    const HOP = 128;

    function loadRequestedBranch(mask) {
      if (loadingBranch) return;
      const index = branchFiles.findIndex((_, i) => (mask & (1 << i)) && !workers[i] && !failedBranches.has(i));
      if (index < 0) return;
      loadingBranch = true;
      const name = branchFiles[index];
      cb.onStatus?.(`Preparing the ${name} stem…`);
      spawnBranch(name, index).then(worker => {
        if (closed) worker.close();
        else {
          workers[index] = worker;
          lastUsedAt[index] = performance.now();
          cb.onStatus?.(null);
        }
      }).catch(() => {
        if (!closed) {
          failedBranches.add(index);
          cb.onStatus?.(`The ${name} stem could not start. Restart Fast mode to retry.`);
        }
      }).finally(() => { loadingBranch = false; });
    }

    function releaseIdleOptionalBranches(now, requestedMask) {
      if (idleBranchMs <= 0) return;
      // Keep vocals (index 2) warm; release idle optional drums/bass workers to reclaim ~45-90 MB RAM.
      for (let i = 0; i < 2; i++) {
        if (workers[i] && !(requestedMask & (1 << i)) && lastUsedAt[i] > 0 && (now - lastUsedAt[i]) >= idleBranchMs) {
          const idleWorker = workers[i];
          workers[i] = undefined;
          lastUsedAt[i] = 0;
          idleWorker.close();
        }
      }
    }

    const previous = new Float32Array(2 * HOP);
    let expectedFrame = null;
    let prevMask = 0;
    let busy = false;
    const queue = [];

    function resetStream() {
      previous.fill(0);
      expectedFrame = null;
      prevMask = 0;
      cleanup.reset();
    }

    async function processOne(pkt) {
      const { frame, mask: requestedMask, audio } = pkt;
      const t0 = performance.now();
      let forceResetAll = false;
      if (expectedFrame === null || frame !== expectedFrame) {
        resetStream();
        forceResetAll = true;
      }
      const selected = [];
      const resets = [];
      loadRequestedBranch(requestedMask);
      releaseIdleOptionalBranches(t0, requestedMask);
      let mask = 0;
      for (let i = 0; i < 3; i++) {
        if (workers[i] && (requestedMask & (1 << i))) {
          mask |= 1 << i;
          lastUsedAt[i] = t0;
          selected.push(i);
          resets.push(forceResetAll || !(prevMask & (1 << i)));
        }
      }
      const emittedMask = prevMask;
      prevMask = mask;

      // Build original = [previous(128), audio(0..383)] for L and R
      const original = new Float32Array(2 * PACKET_FRAMES);
      original.set(previous.subarray(0, HOP), 0);
      original.set(audio.subarray(0, PACKET_FRAMES - HOP), HOP);
      original.set(previous.subarray(HOP, 2 * HOP), PACKET_FRAMES);
      original.set(audio.subarray(PACKET_FRAMES, 2 * PACKET_FRAMES - HOP), PACKET_FRAMES + HOP);

      const stemResults = selected.length
        ? await Promise.all(selected.map((idx, pos) => workers[idx].run(audio.slice(), resets[pos])))
        : [];
      if (closed) return;

      const output = new Float32Array(4 * 2 * PACKET_FRAMES);
      const stride = 2 * PACKET_FRAMES;
      for (let pos = 0; pos < selected.length; pos++) {
        output.set(stemResults[pos], selected[pos] * stride);
      }
      if (mask === 7) {
        const dOff = 0, bOff = stride, vOff = 2 * stride, oOff = 3 * stride;
        for (let i = 0; i < stride; i++) {
          output[oOff + i] = original[i] - (output[dOff + i] + output[bOff + i] + output[vOff + i]);
        }
      }

      previous.set(audio.subarray(PACKET_FRAMES - HOP, PACKET_FRAMES), 0);
      previous.set(audio.subarray(2 * PACKET_FRAMES - HOP, 2 * PACKET_FRAMES), HOP);
      expectedFrame = frame + PACKET_FRAMES;
      const delayed = cleanup.push(original, output, mask === 4);

      const outBuf = new ArrayBuffer(4 + 4 * 2 * PACKET_FRAMES * 4);
      new DataView(outBuf).setInt32(0, frame - HOP - PACKET_FRAMES, true);
      new Float32Array(outBuf, 4).set(delayed);
      cb.onPerformance?.(performance.now() - t0);
      cb.onStemPacket?.(outBuf, emittedMask);
    }

    async function drain() {
      if (busy || closed) return;
      busy = true;
      try {
        while (queue.length && !closed) {
          // Bound queue to avoid latency buildup if tab stalls briefly
          if (queue.length > 10) queue.splice(0, queue.length - 4);
          const pkt = queue.shift();
          await processOne(pkt);
        }
      } catch (err) {
        if (!closed) cb.onError?.(err);
      } finally {
        busy = false;
      }
    }

    return {
      backend: 'wasm',
      delayMs: 116, // 5120 frames (~0.116s) — smooth against JS timer jitter, zero video sync overlay needed
      setCallbacks(next) {
        cb = { ...cb, ...next };
        if (fatalError && cb.onError) {
          const err = fatalError;
          fatalError = null;
          cb.onError(err);
        }
      },
      send(arrayBuffer) {
        if (closed) return;
        if (fatalError) {
          const err = fatalError;
          fatalError = null;
          cb.onError?.(err);
          return;
        }
        const view = new DataView(arrayBuffer);
        const frame = view.getInt32(0, true);
        const mask = view.getUint32(4, true);
        const audio = new Float32Array(arrayBuffer, 8);
        queue.push({ frame, mask, audio });
        drain();
      },
      async close() {
        closed = true;
        queue.length = 0;
        for (const branch of branches) branch.close();
      },
    };
  }

  return {
    createBrowserSession,
    createLiveAdapter,
    createFastBrowserAdapter,
    FastKaraokeCleanup,
    separateFullSong,
    hasWebGpu,
  };
});
