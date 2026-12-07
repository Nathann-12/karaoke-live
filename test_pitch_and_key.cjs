// Unit tests for Musical Key Detector (all 24 Major/Minor keys) and Stereo Peak-Phase-Locked Pitch Shifter.
const assert = require('node:assert/strict');
const dsp = require('./extension/dsp.js');
globalThis.KaraokeDSP = dsp;
const keyDet = require('./extension/key-detector.js');
const pitch = require('./extension/pitch-shifter.js');

const SR = 44100;

function midiToHz(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}

// Synthesize a realistic 4-bar chord progression (I - V - vi - IV for major; i - VI - III - VII/V for minor)
function synthProgression(tonic, mode, seconds = 6.0) {
  const n = Math.floor(seconds * SR);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const chords = mode === 'major'
    ? [
        [0, 4, 7],       // I
        [7, 11, 14],     // V
        [9, 12, 16],     // vi
        [5, 9, 12],      // IV
        [0, 4, 7],       // I
      ]
    : [
        [0, 3, 7],       // i
        [5, 8, 12],      // iv
        [7, 11, 14],     // V
        [0, 3, 7],       // i
        [0, 3, 7],       // i
      ];
  const barLen = Math.floor(n / chords.length);
  for (let i = 0; i < n; i++) {
    const cIdx = Math.min(chords.length - 1, Math.floor(i / barLen));
    const chord = chords[cIdx];
    const t = i / SR;
    const env = Math.min(1, ((i % barLen) / 1200)) * Math.exp(-((i % barLen) / (barLen * 1.4)));
    // Bass root (octave 2: MIDI 36 + root)
    const bassMidi = 36 + ((tonic + chord[0]) % 12);
    const fBass = midiToHz(bassMidi);
    let sL = 0.24 * env * (Math.sin(2 * Math.PI * fBass * t) + 0.3 * Math.sin(4 * Math.PI * fBass * t));
    let sR = sL;
    // Chord triad (octave 4: MIDI 60 + note) with gentle stereo spread and 2nd/3rd harmonics
    for (let k = 0; k < chord.length; k++) {
      const f = midiToHz(60 + tonic + chord[k]);
      const tone = 0.12 * env * (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t) + 0.15 * Math.sin(6 * Math.PI * f * t));
      const pan = k === 0 ? 0.5 : k === 1 ? 0.35 : 0.65;
      sL += tone * (1 - pan * 0.3);
      sR += tone * (0.7 + pan * 0.3);
    }
    left[i] = sL;
    right[i] = sR;
  }
  return { left, right };
}

// 1. Test ALL 24 Major & Minor keys (both offline detectFromBuffer and streaming LiveKeyDetector)
{
  let bufExact = 0;
  let liveExact = 0;
  for (const mode of ['major', 'minor']) {
    for (let tonic = 0; tonic < 12; tonic++) {
      const { left, right } = synthProgression(tonic, mode, 5.5);
      const rBuf = keyDet.detectFromBuffer(left, right, SR);
      assert.ok(rBuf, `Buffer detector returned null for ${tonic} ${mode}`);
      if (rBuf.tonic === tonic && rBuf.mode === mode) bufExact++;
      else console.log(`  [buf mismatch] expected ${keyDet.formatKey(tonic, mode)}, got ${rBuf.label}`);

      const live = new keyDet.LiveKeyDetector(SR);
      const pkt = new Float32Array(1024);
      for (let off = 0; off + 512 <= left.length; off += 512) {
        pkt.set(left.subarray(off, off + 512), 0);
        pkt.set(right.subarray(off, off + 512), 512);
        live.pushStereoPlanar(pkt, 512);
      }
      const rLive = live.getKey();
      assert.ok(rLive, `Live detector returned null for ${tonic} ${mode}`);
      if (rLive.tonic === tonic && rLive.mode === mode) liveExact++;
      else console.log(`  [live mismatch] expected ${keyDet.formatKey(tonic, mode)}, got ${rLive.label}`);
    }
  }
  console.log(`Key detector 24-key accuracy: buffer=${bufExact}/24, live=${liveExact}/24`);
  assert.ok(bufExact >= 22, `Expected >=22/24 buffer key accuracy, got ${bufExact}`);
  assert.ok(liveExact >= 22, `Expected >=22/24 live key accuracy, got ${liveExact}`);

  // Silence & white noise must NOT falsely trigger a key
  const silentDet = new keyDet.LiveKeyDetector(SR);
  const zeros = new Float32Array(1024);
  for (let i = 0; i < 60; i++) silentDet.pushStereoPlanar(zeros, 512);
  assert.equal(silentDet.getKey(), null, 'Silence must return null key');

  // Rejected broadband windows must not change the offline harmonic scores.
  const windowSize = 8192;
  const stride = 16384;
  const song = new Float32Array(stride * 90 + windowSize);
  const chord = synthProgression(0, 'major', 2).left.subarray(1000, 1000 + windowSize);
  for (let window = 0; window < 8; window++) song.set(chord, window * stride);
  const cleanKey = keyDet.detectFromBuffer(song, null, SR);
  assert.ok(cleanKey);
  let seed = 1979;
  for (let window = 10; window < 90; window++) {
    for (let sample = 0; sample < windowSize; sample++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      song[window * stride + sample] = (seed / 0x100000000 - 0.5) * 0.9;
    }
  }
  assert.deepEqual(keyDet.detectFromBuffer(song, null, SR), cleanKey);

  // Transpose key labeling
  assert.equal(keyDet.transposeKey(0, 'major', -2).label, 'Bb Maj');
  assert.equal(keyDet.transposeKey(9, 'minor', +3).label, 'Cm');
  assert.equal(keyDet.transposeKey(0, 'major', +2).label, 'D Maj');
}

// 2. Test StereoPitchShifter accuracy, stereo preservation, zero-click continuity, and CPU speed
{
  // Bit-exact bypass when semitones === 0
  const bypass = new pitch.StereoPitchShifter();
  const inL = new Float32Array(512), inR = new Float32Array(512);
  const outL = new Float32Array(512), outR = new Float32Array(512);
  for (let i = 0; i < 512; i++) { inL[i] = Math.sin(0.1 * i); inR[i] = Math.cos(0.1 * i); }
  bypass.process(inL, inR, outL, outR);
  for (let i = 0; i < 512; i++) {
    assert.equal(outL[i], inL[i]);
    assert.equal(outR[i], inR[i]);
  }

  // Measure pitch shift accuracy across -6..+6 semitones using parabolic-interpolated 16384-pt FFT peak
  const fft = new dsp.RealFFT(16384);
  const re = new Float32Array(8193), im = new Float32Array(8193);
  const win = new Float32Array(16384);
  for (let i = 0; i < 16384; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 16384);

  function measureDominantHz(buf, offset) {
    const frame = new Float32Array(16384);
    for (let i = 0; i < 16384; i++) frame[i] = buf[offset + i] * win[i];
    fft.forward(frame, re, im);
    let bestBin = 1, bestMag = 0;
    for (let k = 10; k < 4000; k++) {
      const m = Math.hypot(re[k], im[k]);
      if (m > bestMag) { bestMag = m; bestBin = k; }
    }
    const m0 = Math.hypot(re[bestBin - 1], im[bestBin - 1]);
    const m1 = bestMag;
    const m2 = Math.hypot(re[bestBin + 1], im[bestBin + 1]);
    const delta = 0.5 * (m0 - m2) / (m0 - 2 * m1 + m2 || 1);
    return ((bestBin + delta) * SR) / 16384;
  }

  const baseHz = 440.0;
  const total = 32768;
  const srcL = new Float32Array(total);
  const srcR = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / SR;
    srcL[i] = 0.5 * Math.sin(2 * Math.PI * baseHz * t) + 0.15 * Math.sin(2 * Math.PI * baseHz * 2 * t);
    // Stereo: right channel scaled 0.6x and phase-shifted 0.4 rad to verify stereo preservation!
    srcR[i] = 0.3 * Math.sin(2 * Math.PI * baseHz * t + 0.4) + 0.09 * Math.sin(2 * Math.PI * baseHz * 2 * t + 0.4);
  }

  const testSemis = [-6, -4, -2, -1, 1, 2, 4, 6];
  let maxCentsErr = 0;
  let worstMsPer512 = 0;

  for (const st of testSemis) {
    const shifter = new pitch.StereoPitchShifter();
    shifter.setSemitones(st);
    const resL = new Float32Array(total);
    const resR = new Float32Array(total);

    const t0 = performance.now();
    for (let off = 0; off < total; off += 128) {
      shifter.process(
        srcL.subarray(off, off + 128),
        srcR.subarray(off, off + 128),
        resL.subarray(off, off + 128),
        resR.subarray(off, off + 128)
      );
    }
    const msPer512 = ((performance.now() - t0) / (total / 512));
    worstMsPer512 = Math.max(worstMsPer512, msPer512);

    // Check finiteness, RMS stereo ratio (should stay ~0.60), and pitch accuracy
    let sqL = 0, sqR = 0, maxJump = 0;
    for (let i = 8192; i < total - 1; i++) {
      assert.ok(Number.isFinite(resL[i]) && Number.isFinite(resR[i]), `Non-finite output at st=${st}`);
      sqL += resL[i] * resL[i];
      sqR += resR[i] * resR[i];
      const jump = Math.abs(resL[i + 1] - resL[i]);
      if (jump > maxJump) maxJump = jump;
    }
    const rmsRatio = Math.sqrt(sqR / sqL);
    assert.ok(Math.abs(rmsRatio - 0.6) < 0.08, `Stereo L/R balance drifted at st=${st}: ${rmsRatio.toFixed(3)}`);
    assert.ok(maxJump < 0.35, `Possible click/discontinuity at st=${st}: maxJump=${maxJump.toFixed(3)}`);

    const measuredHz = measureDominantHz(resL, 8192);
    const expectedHz = baseHz * Math.pow(2, st / 12);
    const centsErr = Math.abs(1200 * Math.log2(measuredHz / expectedHz));
    maxCentsErr = Math.max(maxCentsErr, centsErr);
    assert.ok(centsErr < 5.0, `Pitch error too large at st=${st}: expected ${expectedHz.toFixed(2)}Hz, got ${measuredHz.toFixed(2)}Hz (${centsErr.toFixed(2)} cents)`);
  }

  // Verify offline processBuffer helper for Studio WAV export
  const offline = pitch.processBuffer(srcL, srcR, -3);
  assert.equal(offline.left.length, total);
  const offHz = measureDominantHz(offline.left, 8192);
  const offExp = baseHz * Math.pow(2, -3 / 12);
  const offCents = Math.abs(1200 * Math.log2(offHz / offExp));
  assert.ok(offCents < 5.0, `Offline processBuffer pitch error: ${offCents.toFixed(2)} cents`);

  console.log(`StereoPitchShifter verified (-6..+6 st): maxPitchError=${maxCentsErr.toFixed(2)} cents, worstCPU=${worstMsPer512.toFixed(3)} ms/512 (budget 11.61ms)`);
}

console.log('Key Detector & Stereo Pitch Shifter DSP tests: ALL OK');

// The worklet and WAV exporter must render the same timeline across block sizes.
{
  const { left, right } = synthProgression(0, 'major', 0.7);
  for (const shift of [-6, -1, 1, 6]) {
    const shifter = new pitch.StereoPitchShifter();
    shifter.setSemitones(shift);
    const latency = pitch.PITCH_SHIFT_LATENCY_FRAMES;
    const inL = new Float32Array(left.length + latency);
    const inR = new Float32Array(inL.length);
    inL.set(left);
    inR.set(right);
    const outL = new Float32Array(inL.length);
    const outR = new Float32Array(inL.length);
    for (let pos = 0; pos < inL.length; pos += 128) {
      const end = pos + 128;
      shifter.process(inL.subarray(pos, end), inR.subarray(pos, end),
        outL.subarray(pos, end), outR.subarray(pos, end));
    }
    assert.ok(outL.subarray(0, latency).every(value => value === 0));
    const exported = pitch.processBuffer(left, right, shift);
    assert.deepEqual(outL.subarray(latency), exported.left);
    assert.deepEqual(outR.subarray(latency), exported.right);
  }
  console.log('Worklet-sized blocks and WAV export are sample-aligned and identical after latency compensation');
}
