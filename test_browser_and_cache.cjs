// Unit tests for in-browser DSP, TimelineCache (0 ms rewind), and LiveMixer cache playback mode.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const dsp = require('./extension/dsp.js');
const fp16 = require('./extension/onnx-fp16.js');
const { TimelineCache, PACKET_FRAMES } = require('./extension/timeline-cache.js');

// 1. Verify DSP roundtrips and verifyStemsOutput gate
{
  const sig = dsp.makeSelfTestSignal(dsp.HD_WINDOW_SAMPLES);
  const mdx = new dsp.MdxSpectrogram();
  const spec = mdx.forward(sig.subarray(0, dsp.HD_WINDOW_SAMPLES), sig.subarray(dsp.HD_WINDOW_SAMPLES));
  const [l, r] = mdx.inverse(spec, dsp.HD_WINDOW_SAMPLES);
  let s = 0, e = 0;
  for (let i = 4096; i < dsp.HD_WINDOW_SAMPLES - 4096; i++) {
    s += sig[i] * sig[i];
    const d = sig[i] - l[i];
    e += d * d;
  }
  const snr = 10 * Math.log10((s + 1e-12) / (e + 1e-12));
  assert.ok(snr > 80, 'MDX STFT/ISTFT roundtrip SNR too low: ' + snr);

  const mix = dsp.makeSelfTestSignal(4096);
  const good = new Float32Array(6 * 2 * 4096);
  for (let i = 0; i < 2 * 4096; i++) {
    good[i] = mix[i] * 0.5;
    good[2 * 4096 + i] = mix[i] * 0.5;
  }
  assert.equal(dsp.verifyStemsOutput(mix, good, 4096).ok, true);
  good[10] = NaN;
  assert.equal(dsp.verifyStemsOutput(mix, good, 4096).ok, false);
}

// 2. Verify TimelineCache recording, Int16 precision, coverage hit/miss, video switch, and LRU bound
{
  const cache = new TimelineCache('six', 2); // 2 seconds max (~172 slots)
  const dry = new Float32Array(2 * PACKET_FRAMES).fill(0.8);
  const stems = new Float32Array(6 * 2 * PACKET_FRAMES);
  stems.fill(0.25, 4 * PACKET_FRAMES, 6 * PACKET_FRAMES); // vocals = index 2 -> ch 4,5

  // Record 2.0 seconds (173 slots > maxSlots=172 -> proves oldest slot 0 is LRU-evicted while rest remain!)
  const baseSlot = TimelineCache.timeToSlot(10.0);
  const count = Math.ceil((2.0 * 44100) / PACKET_FRAMES);
  for (let i = 0; i < count; i++) cache.record('vidA', baseSlot + i, dry, stems);
  assert.equal(cache.packSlotPacket(baseSlot), null, 'oldest slot should be LRU-evicted when exceeding maxSlots');

  const hit = cache.getCoverage('vidA', 10.0, 1.5);
  assert.equal(hit.hit, true, 'must hit cached ~2.0s range (within +-2 slot tolerance)');
  assert.ok(hit.cachedEndSec >= 11.9, 'expected end >= 11.9s, got ' + hit.cachedEndSec);

  const missForward = cache.getCoverage('vidA', 25.0, 1.5);
  assert.equal(missForward.hit, false, 'unplayed future timestamp must miss');

  const missWrongVid = cache.getCoverage('vidB', 10.0, 1.5);
  assert.equal(missWrongVid.hit, false, 'different videoId must miss');

  const pkt = cache.packSlotPacket(baseSlot + 1);
  assert.ok(pkt instanceof ArrayBuffer);
  assert.equal(new DataView(pkt).getInt32(0, true), baseSlot + 1);
  const dryBack = new Float32Array(pkt, 4, 2 * PACKET_FRAMES);
  const stemsBack = new Float32Array(pkt, 4 + 2 * PACKET_FRAMES * 4, 6 * 2 * PACKET_FRAMES);
  assert.ok(Math.abs(dryBack[0] - 0.8) < 0.001);
  assert.ok(Math.abs(stemsBack[4 * PACKET_FRAMES] - 0.25) < 0.001);

  // Switching video clears previous video's cache cleanly
  cache.setVideo('vidB');
  assert.equal(cache.stats().slots, 0);

  // 2 consecutive missing slots must still count as cached coverage
  const gapCache = new TimelineCache('six', 5);
  for (let s = 0; s < 10; s++) gapCache.record('vidC', s, dry, stems);
  for (let s = 12; s < 200; s++) gapCache.record('vidC', s, dry, stems);
  const gapCov = gapCache.getCoverage('vidC', 0, 1.5);
  assert.equal(gapCov.hit, true, 'TimelineCache must tolerate 2 consecutive missing slots');
  assert.equal(gapCov.endSlot, 199);
}

// 3. Verify LiveMixer 0 ms Cache Playback Mode (real-time slider mute, drift sync, refill, exhaustion)
{
  let Mixer;
  const ctx = {
    AudioWorkletProcessor: class {
      constructor() {
        this.posted = [];
        this.port = { postMessage: (msg) => this.posted.push(msg) };
      }
    },
    registerProcessor(name, klass) { Mixer = klass; },
    Float32Array, Int32Array, ArrayBuffer, DataView, Map, Math, Number,
  };
  vm.runInNewContext(fs.readFileSync('extension/live-mixer.js', 'utf8'), ctx);

  const m = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1], delayFrames: 242550 } });
  const cache = new TimelineCache('six', 10);
  const dry = new Float32Array(2 * PACKET_FRAMES).fill(0.8);
  const stems = new Float32Array(6 * 2 * PACKET_FRAMES);
  stems.fill(0.25, 4 * PACKET_FRAMES, 6 * PACKET_FRAMES); // vocals = 0.25
  for (let s = 100; s < 106; s++) cache.record('v1', s, dry, stems);

  m.port.onmessage({ data: { type: 'cache-enter', startSlot: 100, endSlot: 105, paused: false } });
  for (let s = 100; s < 106; s++) {
    m.port.onmessage({ data: { type: 'cache-packet', buffer: cache.packSlotPacket(s) } });
  }
  assert.equal(m.cacheMode, true);

  const dummyIn = [new Float32Array(128).fill(0.99), new Float32Array(128).fill(0.99)];
  let out;
  for (let q = 0; q < 5; q++) {
    out = [new Float32Array(128), new Float32Array(128)];
    m.process([dummyIn], [out]);
  }
  // Output must be cached separated audio (0.8 - 0.25 = 0.55), NOT dummy live tabCapture input (0.99)!
  assert.ok(Math.abs(out[0][127] - 0.55) < 0.01, `expected cached vocal-muted 0.55, got ${out[0][127]}`);
  // Live input packets must NOT be posted to backend while playing from cache
  assert.equal(m.posted.filter((x) => x instanceof ArrayBuffer).length, 0);
  // enterCache must NOT spuriously emit a duplicate cache-need when slots were just pre-pushed
  assert.equal(m.posted.filter((x) => x?.type === 'cache-need').length, 0);
  const keyAudio = m.posted.filter((x) => x?.type === 'cache-key-audio');
  assert.equal(keyAudio.length, 1);
  assert.equal(keyAudio[0].samples.length, PACKET_FRAMES);
  assert.ok(keyAudio[0].samples.every((value) => Math.abs(value - 0.8) < 0.001));

  // Verify drift sync ignores tiny <45ms drift (1920 samples) and snaps when >2000 samples off
  m.port.onmessage({ data: { type: 'cache-sync', samplePos: 105 * 512 } });
  assert.equal(m.cacheSamplePos, 100 * 512 + 5 * 128, 'small drift (<45ms) must not cause micro-snap');
  m.port.onmessage({ data: { type: 'cache-sync', samplePos: 105 * 512 + 256 } });
  assert.equal(m.cacheSamplePos, 105 * 512 + 256, 'large drift (>45ms) must snap cleanly');

  // Advance past endSlot (105) -> must emit cache-exhausted and exit cacheMode cleanly!
  for (let q = 0; q < 5; q++) {
    out = [new Float32Array(128), new Float32Array(128)];
    m.process([dummyIn], [out]);
  }
  assert.equal(m.cacheMode, false, 'must exit cacheMode when cached range completes');
  assert.ok(m.posted.some((x) => x?.type === 'cache-exhausted'), 'must notify cache-exhausted');

  // Verify backward syncCache snap into a pruned slot emits cache-need instead of stalling
  const mPrune = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1], delayFrames: 242550 } });
  for (let s = 120; s <= 150; s++) cache.record('v2', s, dry, stems);
  mPrune.port.onmessage({ data: { type: 'cache-enter', startSlot: 100, endSlot: 300, paused: false } });
  for (let s = 120; s <= 149; s++) {
    mPrune.port.onmessage({ data: { type: 'cache-packet', buffer: cache.packSlotPacket(s) } });
  }
  assert.equal(mPrune.cacheSlots.has(122), true, 'slot 122 should exist before advancing');
  mPrune.cacheSamplePos = 141 * PACKET_FRAMES;
  mPrune.cacheRequestedUpTo = 240;
  // Trigger prune (deletes slots < 141 - 8 = 133)
  mPrune.port.onmessage({ data: { type: 'cache-packet', buffer: cache.packSlotPacket(150) } });
  assert.equal(mPrune.cacheSlots.has(122), false, 'slot 122 must be pruned once past 133');
  mPrune.posted.length = 0;
  mPrune.port.onmessage({ data: { type: 'cache-sync', samplePos: 122 * PACKET_FRAMES } });
  assert.ok(mPrune.posted.some((x) => x?.type === 'cache-need' && x.fromSlot === 122), 'backward snap into pruned slot must emit cache-need');

  // 4. Verify right-sized power-of-2 ring buffers (RAM savings) and 6-stem guitar/piano mask stays within 1..7 wire protocol
  const mFast = new Mixer({ processorOptions: { mode: 'standard', mix: [1, 1, 0, 1], delayFrames: 5120 } });
  const mHd = new Mixer({ processorOptions: { mode: 'hd', mix: [1, 1, 0, 1] } });
  const mSix = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 1, 1, 0, 1] } });
  assert.equal(mFast.ringFrames, 16384, 'Fast mode must use compact 16K ring buffer (~0.7 MB)');
  assert.equal(mHd.ringFrames, 131072, 'HD mode must use compact 128K ring buffer (~5.8 MB)');
  assert.equal(mSix.ringFrames, 1048576, 'Six-stem default delay must use 1M ring buffer');
  for (let q = 0; q < 4; q++) {
    const o = [new Float32Array(128), new Float32Array(128)];
    mSix.process([[new Float32Array(128), new Float32Array(128)]], [o]);
  }
  const sixPkt = mSix.posted.find((x) => x instanceof ArrayBuffer);
  const sixMask = sixPkt ? new DataView(sixPkt).getUint32(4, true) : 0;
  assert.equal(sixMask, 7, 'Guitar mute must set non-zero wire-safe mask (7) for six-stem engines');
}

// 5. Verify IEEE-754 float32 -> float16 encoding edge cases
{
  assert.equal(fp16.float32ToFloat16(0), 0x0000);
  assert.equal(fp16.float32ToFloat16(1.0), 0x3c00);
  assert.equal(fp16.float32ToFloat16(-2.0), 0xc000);
  assert.equal(fp16.float32ToFloat16(1e9), 0x7bff, 'Overflow must clamp cleanly to max finite FP16 (65504)');
  assert.equal(fp16.float32ToFloat16(-1e9), 0xfbff, 'Negative overflow must clamp cleanly to -65504');
  assert.equal(fp16.float32ToFloat16(65520), 0x7bff, '65520 must clamp cleanly to max finite FP16 rather than +Inf');
  assert.equal(fp16.float32ToFloat16(-65520), 0xfbff, '-65520 must clamp cleanly to -65504 rather than -Inf');
  assert.equal(new dsp.RealFFT(2048).isSimd, true, 'RealFFT must activate WASM SIMD kernel on SIMD-capable runtimes');
}

console.log('Browser DSP, ONNX FP16, TimelineCache (0 ms rewind), and LiveMixer compact ring/cache mode: OK');
