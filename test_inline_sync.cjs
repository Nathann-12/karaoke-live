// Unit tests for inline-sync math: latency compensation, keyframe seek, queue pruning, and live-mixer dynamic delay.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

// 1. Test inline-sync math helpers
const inlineCtx = {
  chrome: { runtime: { id: 'test', onMessage: { addListener() {} }, sendMessage() {} } },
  globalThis: {},
  Math, Number, Array, Object, String,
};
inlineCtx.globalThis = inlineCtx;
vm.runInNewContext(fs.readFileSync('extension/inline-sync.js', 'utf8'), inlineCtx);
const m = inlineCtx.__karaokeInlineSync._math;

assert.equal(m.computeEffectiveDelay(9500, 58, 120, 0), 9678);
assert.equal(m.computeEffectiveDelay(2500, 60, 120, -150), 2530);
assert.equal(m.computeEffectiveDelay(2500, 0, 120, -5000), 200);
assert.equal(m.slewAudioLatency(30, 130, 100), 42);
assert.equal(m.slewAudioLatency(130, 30, 100), 118);
assert.equal(m.slewAudioLatency(30, 130, 10000), 60, 'a hidden tab must not jump on the next animation frame');
assert.equal(m.slewAudioLatency(127, 130, 100), 130);

const q = [
  { tsMs: 1000, keyFrame: true },
  { tsMs: 1500, keyFrame: false },
  { tsMs: 2000, keyFrame: true },
  { tsMs: 2500, keyFrame: false },
  { tsMs: 3000, keyFrame: true },
];
assert.equal(m.findKeyframeIndex(q, 2400), 2);
assert.equal(m.findKeyframeIndex(q, 1200), 0);
assert.equal(m.findKeyframeIndex(q, 3100), 4);

const prunedIdx = m.pruneEncodedQueue(q, 4, 2100);
assert.equal(q.length, 2);
assert.equal(prunedIdx, 1);
assert.equal(q[0].tsMs, 2500);

const caps = [
  { tsMs: 1000, words: 'first' },
  { tsMs: 3000, words: 'second' },
];
assert.equal(m.lookupCaption(caps, 1500), 'first');
assert.equal(m.lookupCaption(caps, 3100), 'second');
assert.equal(m.lookupCaption(caps, 1500), 'first', 'non-destructive lookup must survive +delay seek back');

assert.deepEqual(Array.from(m.fitEvenDimensions(1920, 1080, 854, 480)), [852, 480]);
assert.deepEqual(Array.from(m.fitEvenDimensions(640, 360, 854, 480)), [640, 360]);

// Native cached video keeps advancing while the clock message and sound travel.
{
  let receive;
  const messages = [];
  const ctx = vm.createContext({
    performance: { timeOrigin: 100000, now: () => 500 },
    chrome: { runtime: {
      id: 'test',
      getURL: path => path,
      onConnect: { addListener() {} },
      onMessage: { addListener(listener) { receive = listener; } },
    } },
    messages,
  });
  vm.runInContext(fs.readFileSync('extension/offscreen.js', 'utf8'), ctx);
  vm.runInContext(`session = { tabId: 2, cacheActive: true, audioLatencyMs: 60,
    node: { port: { postMessage: message => messages.push(message) } } }`, ctx);
  receive({ target: 'audio', type: 'cache-sync', mediaTimeSec: 4, measuredAtMs: 100480 },
    { id: 'test', tab: { id: 2 } }, () => {});
  assert.equal(messages[0].samplePos, Math.round(4.080 * 44100));

  const clock = vm.runInContext(`(() => {
    const audio = { state: "running", baseLatency: 0.01, outputLatency: 0.02 };
    const tracker = createOutputClock(audio);
    return {
      read(now, queued, age = 10) {
        audio.currentTime = now / 1000;
        audio.getOutputTimestamp = () => ({
          performanceTime: now - age,
          contextTime: audio.currentTime - (queued + age) / 1000,
        });
        return tracker.read(now);
      },
      withoutTimestamps() { delete audio.getOutputTimestamp; return tracker.read(6000); },
    };
  })()`, ctx);
  assert.equal(clock.read(1000, 70), 30, 'use reported latency until observations agree');
  assert.equal(clock.read(1250, 71), 30);
  assert.equal(clock.read(1500, 69), 70);
  assert.equal(clock.read(2000, 400), 71, 'ignore a single bad timestamp');
  assert.equal(clock.read(2250, 72, 300), 30, 'stale timestamp falls back to reported latency');
  assert.equal(clock.withoutTimestamps(), 30);
}

// 2. Test LiveMixer custom delayFrames (adaptive six-stem mode), Pause-in-place, and Seek Flush
let Mixer;
const mixerCtx = {
  AudioWorkletProcessor: class {
    constructor() {
      this.posted = [];
      this.port = { postMessage: (msg) => this.posted.push(msg) };
    }
  },
  registerProcessor(name, klass) { Mixer = klass; },
  Float32Array, Int32Array, ArrayBuffer, DataView, Math, Number,
};
vm.runInNewContext(fs.readFileSync('extension/live-mixer.js', 'utf8'), mixerCtx);
const fastSix = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1], delayFrames: 242550 } });
assert.equal(fastSix.delayFrames, 242550);
const defaultSix = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1] } });
assert.equal(defaultSix.delayFrames, 617400);

// 2a. Pause-in-place: freezes frame pointer, ramps audio smoothly to 0, keeps ring buffer & accepts in-flight stems, resumes cleanly
{
  const delay = 4096;
  const m2 = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1], delayFrames: delay } });
  m2.frame = delay;
  m2.blend = 1;
  m2.gains = m2.mix.slice();
  for (let i = 0; i < 1024; i++) {
    m2.dry[0][i] = 0.8; m2.dry[1][i] = 0.8;
    m2.timestamps[i] = i;
    m2.stems[4][i] = 0.2; m2.stems[5][i] = 0.2; // vocal stem = index 2 -> channels 4,5
  }
  const zeros = [new Float32Array(128), new Float32Array(128)];
  let out = [new Float32Array(128), new Float32Array(128)];
  m2.process([zeros], [out]);
  assert.ok(Math.abs(out[0][127] - 0.6) < 0.001, `expected 0.6 before pause, got ${out[0][127]}`);
  const frameBeforePause = m2.frame;
  const postedBeforePause = m2.posted.length;

  m2.port.onmessage({ data: { type: 'transport', action: 'pause' } });
  // Run 4 quanta (512 samples > 400-sample ~9ms ramp)
  for (let q = 0; q < 4; q++) {
    out = [new Float32Array(128), new Float32Array(128)];
    m2.process([zeros], [out]);
  }
  assert.equal(out[0][127], 0, 'output must fade to exact 0 while paused');
  assert.equal(m2.frame, frameBeforePause, 'frame pointer must stay frozen while paused');
  assert.equal(m2.posted.length, postedBeforePause, 'must not send audio packets while paused');

  // Verify in-flight stems arriving during pause are still stored cleanly
  const pkt = new ArrayBuffer(4 + 6 * 2 * 512 * 4);
  new DataView(pkt).setInt32(0, 1024, true);
  const stemFloats = new Float32Array(pkt, 4);
  stemFloats.fill(0.25, 4 * 512, 6 * 512);
  m2.port.onmessage({ data: pkt });
  assert.equal(m2.timestamps[1024], 1024, 'in-flight stems must still be accepted during pause');

  // Resume and verify smooth ramp back up from exact paused sample
  m2.port.onmessage({ data: { type: 'transport', action: 'resume' } });
  for (let q = 0; q < 4; q++) {
    out = [new Float32Array(128), new Float32Array(128)];
    m2.process([zeros], [out]);
  }
  assert.equal(m2.frame, frameBeforePause + 512, 'frame must resume from exact paused sample');
  assert.ok(Math.abs(out[0][127] - 0.6) < 0.001, `expected 0.6 after resume ramp, got ${out[0][127]}`);
}

// 2b. Seek Flush: zeroes ring buffer, jumps frame by aligned discontinuity, rejects stale stems, stays silent until post-seek delay
{
  const delay = 4096;
  const m3 = new Mixer({ processorOptions: { mode: 'six', mix: [1, 1, 0, 1, 1, 1], delayFrames: delay } });
  m3.frame = delay + 700;
  m3.playing = true;
  m3.lastOutLeft = 0.7;
  m3.lastOutRight = 0.7;
  m3.dry[0][700] = 0.9;
  m3.timestamps[700] = 700;
  const oldFrame = m3.frame;

  m3.port.onmessage({ data: { type: 'transport', action: 'flush', seeking: true } });
  assert.equal(m3.paused, true);
  assert.equal(m3.playing, false);
  assert.equal(m3.frame % 512, 0, 'flushed frame must be packet-aligned');
  assert.ok(m3.frame >= oldFrame + 512 * 256, 'flushed frame must jump by discontinuity');
  assert.equal(m3.minDepartureFrame, m3.frame);
  assert.equal(m3.timestamps[700], -1, 'old timestamps must be wiped');
  assert.equal(m3.dry[0][700], 0, 'old dry samples must be wiped');

  // Stale pre-flush stems must be discarded
  const stalePkt = new ArrayBuffer(4 + 6 * 2 * 512 * 4);
  new DataView(stalePkt).setInt32(0, oldFrame - 512, true);
  m3.port.onmessage({ data: stalePkt });
  assert.equal(m3.timestamps[(oldFrame - 512) % 1048576], -1, 'stale pre-flush stems must be rejected');

  // Resume after seeked: first `delay` samples must output pure silence (0 old audio!), packets start at minDepartureFrame
  m3.posted.length = 0;
  m3.port.onmessage({ data: { type: 'transport', action: 'resume' } });
  const newDry = [new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.5)];
  const postStart = m3.minDepartureFrame;
  for (let q = 0; q < delay / 128; q++) {
    const out = [new Float32Array(128), new Float32Array(128)];
    m3.process([newDry], [out]);
    for (let s = 0; s < 128; s++) {
      assert.equal(out[0][s], 0, 'zero old audio allowed before post-seek delay completes');
    }
  }
  const sentPackets = m3.posted.filter((x) => x instanceof ArrayBuffer);
  assert.ok(sentPackets.length >= 1);
  assert.equal(new DataView(sentPackets[0]).getInt32(0, true), postStart, 'first post-seek packet must start at minDepartureFrame');

  // Deliver post-seek stems for postStart and verify separated playback resumes
  const freshPkt = new ArrayBuffer(4 + 6 * 2 * 512 * 4);
  new DataView(freshPkt).setInt32(0, postStart, true);
  new Float32Array(freshPkt, 4).fill(0.2, 4 * 512, 6 * 512);
  m3.port.onmessage({ data: freshPkt });
  let out = [new Float32Array(128), new Float32Array(128)];
  for (let q = 0; q < 4; q++) {
    out = [new Float32Array(128), new Float32Array(128)];
    m3.process([newDry], [out]);
  }
  assert.equal(m3.playing, true, 'post-seek separated playback must activate');
  assert.ok(Math.abs(out[0][127] - 0.3) < 0.01, `expected post-seek separated 0.3, got ${out[0][127]}`);
}

console.log('Inline sync math, non-destructive captions, Pause-in-place, and Seek Flush: OK');
