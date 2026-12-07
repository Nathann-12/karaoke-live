const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const frames = 512;
const stride = 2 * frames;
const analyzed = [];
const mixers = [];
let adapterCallbacks;

class WorkletNode {
  constructor() {
    this.port = { postMessage() {} };
    mixers.push(this);
  }
  addEventListener() {}
  connect() {}
}

const ctx = vm.createContext({
  ArrayBuffer, Float32Array, DataView, performance, setTimeout, clearTimeout,
  WebSocket: class { static OPEN = 1; },
  chrome: { runtime: {
    id: 'test', getURL: name => name, onConnect: { addListener() {} },
    onMessage: { addListener() {} }, sendMessage: async () => {},
  } },
  navigator: { mediaDevices: { getUserMedia: async () => ({
    getTracks: () => [], getAudioTracks: () => [],
  }) } },
  AudioWorkletNode: WorkletNode,
  AudioContext: class {
    sampleRate = 44100;
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect() {} }; }
    async resume() {}
    async close() {}
  },
  KaraokeBrowserEngine: {
    async createFastBrowserAdapter() {
      return { delayMs: 116, send() {}, async close() {}, setCallbacks(callbacks) { adapterCallbacks = callbacks; } };
    },
  },
  KaraokeKeyDetector: {
    LiveKeyDetector: class {
      getKey() { return null; }
      reset() {}
      pushStereoPlanar(data, _size, bass) {
        analyzed.push({ left: [...data.subarray(0, frames)], right: [...data.subarray(frames)], bass: !!bass });
      }
    },
  },
});
vm.runInContext(fs.readFileSync('extension/offscreen.js', 'utf8'), ctx);

function input(frame, mask, left, right) {
  const bytes = new ArrayBuffer(8 + stride * 4);
  const header = new DataView(bytes);
  header.setInt32(0, frame, true);
  header.setUint32(4, mask, true);
  const pcm = new Float32Array(bytes, 8);
  pcm.fill(left, 0, frames);
  pcm.fill(right, frames);
  mixers[0].port.onmessage({ data: bytes });
}

function output(frame, { bass, vocal, other }) {
  const bytes = new ArrayBuffer(4 + 4 * stride * 4);
  new DataView(bytes).setInt32(0, frame, true);
  const stems = new Float32Array(bytes, 4);
  stems.fill(bass, stride, 2 * stride);
  stems.fill(vocal, 2 * stride, 3 * stride);
  stems.fill(other, 3 * stride, 4 * stride);
  adapterCallbacks.onStemPacket(bytes);
  return analyzed[analyzed.length - 1];
}

(async () => {
  const started = await vm.runInContext("start('test', 1, false, 'fast', true, 'browser')", ctx);
  assert.equal(started.active, true, started.error);
  input(0, 0, 0.75, 0.625);
  input(512, 6, 0.5, 0.25);
  input(1024, 7, 0.625, 0.375);
  // This result belongs to input 512 even though input 1024 requests all stems.
  const partial = output(384, { bass: 0.125, vocal: 0.25, other: 0 });
  assert.deepEqual([partial.left[0], partial.left[128], partial.right[0], partial.right[128]],
    [0.5, 0.25, 0.375, 0]);
  assert.equal(partial.bass, false);

  input(1536, 0, 0.5, 0.5);
  const full = output(896, { bass: 0.125, vocal: 0.25, other: 0.25 });
  assert.equal(full.left[0], 0.375);
  assert.equal(full.bass, true);

  input(2048, 4, 0.5, 0.5);
  const dry = output(1408, { bass: 0, vocal: 0, other: 0 });
  assert.equal(dry.left[128], 0.5);
  assert.equal(dry.bass, false);
  console.log('Fast key detection uses the mask of the aligned input packet across mixer changes');
})().catch(error => { console.error(error); process.exitCode = 1; });
