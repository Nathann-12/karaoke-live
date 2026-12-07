// Dedicated pure-WASM Web Worker for one StemgenRT branch (drums, bass, or vocals).
// Uses non-asyncify ort-wasm-simd-threaded.wasm (~2x faster than asyncify build)
// and runs 3 workers in parallel across CPU cores without requiring COOP/COEP.
import * as ortModule from './vendor/ort/ort.wasm.bundle.min.mjs';

const ort = ortModule.default || ortModule;
const HOP = 128;
const PACKET_FRAMES = 512;

let sess = null;
let stateNames = [];
let nextStateNames = [];
let outName = '';
let feeds = {};
let fused512 = false;
const hopBuf = new Float32Array(2 * HOP);
const hopTensor = new ort.Tensor('float32', hopBuf, [1, 2, HOP]);

function stateShape(name) {
  if (name.endsWith('audio_history')) return name.startsWith('bass_') ? [1, 2, 3968] : [1, 2, 896];
  if (name.endsWith('local_hidden')) return name.startsWith('bass_') ? [2, 17, 80] : [2, 20, 96];
  if (name.endsWith('global_hidden')) return name.startsWith('bass_') ? [2, 1, 160] : [2, 1, 192];
  return [1, 1, 2, HOP];
}

function resetStates() {
  feeds = { audio_chunk: hopTensor };
  for (let i = 0; i < stateNames.length; i++) {
    const name = stateNames[i];
    const shape = stateShape(name);
    const size = shape.reduce((a, b) => a * b, 1);
    feeds[name] = new ort.Tensor('float32', new Float32Array(size), shape);
  }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') {
      ort.env.wasm.wasmPaths = data.ortBase;
      ort.env.wasm.simd = true;
      ort.env.wasm.numThreads = 1;
      let bytes;
      if (data.bytes) {
        bytes = data.bytes instanceof Uint8Array ? data.bytes : new Uint8Array(data.bytes);
      } else if (data.modelUrl) {
        const resp = await fetch(data.modelUrl);
        if (!resp.ok) throw new Error(`Could not load the model (${resp.status})`);
        bytes = new Uint8Array(await resp.arrayBuffer());
      } else {
        throw new Error('Missing modelUrl or bytes');
      }
      sess = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
      stateNames = sess.inputNames.filter((n) => n !== 'audio_chunk');
      nextStateNames = stateNames.map((n) => 'next_' + n);
      outName = sess.outputNames[0];
      resetStates();
      // Auto-detect fused 4-hop (512-frame) ONNX models vs legacy 128-frame hop models and prime WASM JIT
      try {
        feeds.audio_chunk = new ort.Tensor('float32', new Float32Array(2 * PACKET_FRAMES), [1, 2, PACKET_FRAMES]);
        const r = await sess.run(feeds);
        for (let i = 0; i < stateNames.length; i++) feeds[stateNames[i]] = r[nextStateNames[i]];
        fused512 = true;
      } catch {
        fused512 = false;
        resetStates();
        hopBuf.fill(0);
        for (let k = 0; k < 4; k++) {
          const r = await sess.run(feeds);
          for (let i = 0; i < stateNames.length; i++) feeds[stateNames[i]] = r[nextStateNames[i]];
        }
      }
      resetStates();
      self.postMessage({ type: 'ready' });
      return;
    }

    if (data.type === 'reset') {
      resetStates();
      self.postMessage({ type: 'reset-ok', id: data.id });
      return;
    }

    if (data.type === 'run') {
      if (!sess) throw new Error('Worker not initialized');
      if (data.reset) resetStates();
      const audio = new Float32Array(data.audio); // planar [L(512), R(512)]
      if (fused512) {
        feeds.audio_chunk = new ort.Tensor('float32', audio, [1, 2, PACKET_FRAMES]);
        const res = await sess.run(feeds);
        const stem = res[outName].data;
        const out = (stem.byteOffset === 0 && stem.byteLength === stem.buffer.byteLength)
          ? stem
          : stem.slice();
        for (let i = 0; i < stateNames.length; i++) feeds[stateNames[i]] = res[nextStateNames[i]];
        self.postMessage({ type: 'done', id: data.id, out: out.buffer }, [out.buffer]);
        return;
      }
      const out = new Float32Array(2 * PACKET_FRAMES);
      for (let off = 0; off < PACKET_FRAMES; off += HOP) {
        hopBuf.set(audio.subarray(off, off + HOP), 0);
        hopBuf.set(audio.subarray(PACKET_FRAMES + off, PACKET_FRAMES + off + HOP), HOP);
        const res = await sess.run(feeds);
        const stem = res[outName].data;
        out.set(stem.subarray(0, HOP), off);
        out.set(stem.subarray(HOP, 2 * HOP), PACKET_FRAMES + off);
        for (let i = 0; i < stateNames.length; i++) feeds[stateNames[i]] = res[nextStateNames[i]];
      }
      self.postMessage({ type: 'done', id: data.id, out: out.buffer }, [out.buffer]);
      return;
    }

    if (data.type === 'close') {
      if (sess) { try { await sess.release(); } catch {} sess = null; }
      self.postMessage({ type: 'closed' });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: data?.id, message: String(err?.message || err) });
  }
};
