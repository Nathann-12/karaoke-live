// Realistic MIR Key Detection Benchmark Suite:
// Tests modern Pop/Thai progressions (including Natural Minor i-bVII-bVI, IV-V-iii-vi),
// rich guitar/piano harmonics (strong 3rd/5th overtones), detuned A4=432Hz/450Hz recordings,
// wrong-pitch kick drum contamination, bridge stability, and start-offset consistency.
const dsp = require('./extension/dsp.js');
globalThis.KaraokeDSP = dsp;
const keyDet = require('./extension/key-detector.js');

const SR = 44100;
const TAB_N = 4096;
const SIN_TAB = new Float32Array(TAB_N);
for (let i = 0; i < TAB_N; i++) SIN_TAB[i] = Math.sin((2 * Math.PI * i) / TAB_N);
const fastSin = (phase) => SIN_TAB[((phase * TAB_N) | 0) & (TAB_N - 1)];

function midiToHz(m, a4 = 440) {
  return a4 * Math.pow(2, (m - 69) / 12);
}

// Rich polyphonic pop/rock synth with realistic guitar/piano overtones (up to 6 harmonics) + optional off-key kick & hi-hat
function synthTrack({ tonic, mode, chords, seconds = 16, a4 = 440, addDrums = false, wrongKickMidi = null, returnStems = false }) {
  const n = Math.floor(seconds * SR);
  const harmL = new Float32Array(n);
  const harmR = new Float32Array(n);
  const bassL = new Float32Array(n);
  const bassR = new Float32Array(n);
  const drumL = new Float32Array(n);
  const drumR = new Float32Array(n);

  const barLen = Math.floor(SR * 2.0); // 120 BPM, 1 chord per 4 beats (2 sec)
  let rng = (tonic + 1) * 9301 + (mode === 'minor' ? 49297 : 1337);
  const rand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return (rng / 0x80000000) - 1; };

  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const barIdx = Math.floor(i / barLen);
    const chord = chords[barIdx % chords.length];
    const inBar = i % barLen;
    const env = Math.min(1, inBar / 600) * Math.exp(-inBar / (barLen * 1.1));

    const bassRoot = ((tonic + chord[0]) % 12 + 12) % 12;
    const fBass = midiToHz(36 + bassRoot, a4) * t;
    const bVal = 0.28 * env * (
      1.0 * fastSin(fBass) +
      0.55 * fastSin(2 * fBass) +
      0.28 * fastSin(3 * fBass) +
      0.12 * fastSin(4 * fBass)
    );
    bassL[i] = bVal;
    bassR[i] = bVal;

    let cL = 0, cR = 0;
    for (let k = 0; k < chord.length; k++) {
      const ft = midiToHz(60 + tonic + chord[k], a4) * t;
      const tone = 0.11 * env * (
        1.0 * fastSin(ft) +
        0.65 * fastSin(2 * ft) +
        0.42 * fastSin(3 * ft) +
        0.25 * fastSin(4 * ft) +
        0.16 * fastSin(5 * ft) +
        0.08 * fastSin(6 * ft)
      );
      const pan = k === 0 ? 0.5 : k === 1 ? 0.25 : 0.75;
      cL += tone * (1.2 - pan * 0.4);
      cR += tone * (0.8 + pan * 0.4);
    }
    harmL[i] = bVal + cL;
    harmR[i] = bVal + cR;

    if (addDrums) {
      const beatPos = t % 0.5;
      const beatNum = Math.floor(t / 0.5) % 4;
      let d = 0;
      if (beatNum === 0 || beatNum === 2) {
        const kickMidi = wrongKickMidi ?? (36 + ((tonic + 6) % 12));
        const fKick = midiToHz(kickMidi, 440) * (1 + 1.5 * Math.exp(-beatPos * 45));
        d += 0.45 * Math.exp(-beatPos * 16) * fastSin(fKick * beatPos);
      } else {
        d += 0.30 * Math.exp(-beatPos * 28) * rand();
      }
      const hatPos = t % 0.25;
      d += 0.08 * Math.exp(-hatPos * 60) * rand();
      drumL[i] = d;
      drumR[i] = d * 0.96;
    }
  }

  const mixL = new Float32Array(n);
  const mixR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mixL[i] = harmL[i] + drumL[i];
    mixR[i] = harmR[i] + drumR[i];
  }
  return returnStems ? { mixL, mixR, harmL, harmR, bassL, bassR } : { mixL, mixR };
}

function runLive(left, right, bassL = null, bassR = null) {
  const det = new keyDet.LiveKeyDetector(SR);
  const pkt = new Float32Array(1024);
  const bPkt = bassL ? new Float32Array(1024) : null;
  const history = [];
  for (let off = 0; off + 512 <= left.length; off += 512) {
    pkt.set(left.subarray(off, off + 512), 0);
    pkt.set(right.subarray(off, off + 512), 512);
    if (bPkt) {
      bPkt.set(bassL.subarray(off, off + 512), 0);
      bPkt.set(bassR.subarray(off, off + 512), 512);
    }
    const k = det.pushStereoPlanar(pkt, 512, bPkt);
    if (k && off % (512 * 20) === 0) history.push(k.label);
  }
  return { final: det.getKey(), history };
}

const SUITES = [
  { name: 'Pop Major (I-V-vi-IV)', mode: 'major', chords: [[0,4,7], [7,11,14], [9,12,16], [5,9,12]] },
  { name: 'Thai Pop Major (IV-V-iii-vi-ii-V-I-I)', mode: 'major', chords: [[5,9,12], [7,11,14], [4,7,11], [9,12,16], [2,5,9], [7,11,14], [0,4,7], [0,4,7]] },
  { name: 'Pop Natural Minor (i-bVI-bIII-bVII)', mode: 'minor', chords: [[0,3,7], [8,12,15], [3,7,10], [10,14,17]] },
  { name: 'Thai Rock Minor (i-bVII-bVI-bVII)', mode: 'minor', chords: [[0,3,7], [10,14,17], [8,12,15], [10,14,17]] },
  { name: 'Ballad Harmonic Minor (i-iv-V-i)', mode: 'minor', chords: [[0,3,7], [5,8,12], [7,11,14], [0,3,7]] },
  { name: 'Detuned A4=432Hz (-32c) Major', mode: 'major', a4: 432, chords: [[0,4,7], [5,9,12], [7,11,14], [0,4,7]] },
  { name: 'Detuned A4=450Hz (+39c) Minor', mode: 'minor', a4: 450, chords: [[0,3,7], [10,14,17], [8,12,15], [7,11,14]] },
  { name: 'Raw Mix w/ Wrong-Key Kick + Snare (Minor)', mode: 'minor', addDrums: true, chords: [[0,3,7], [8,12,15], [10,14,17], [0,3,7]] },
];

let grandExact = 0, grandTotal = 0;
for (const s of SUITES) {
  let exact = 0;
  let relOk = 0;
  const fails = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    const { mixL, mixR } = synthTrack({ tonic, mode: s.mode, chords: s.chords, seconds: 16, a4: s.a4 || 440, addDrums: !!s.addDrums });
    const { final } = runLive(mixL, mixR);
    grandTotal++;
    const exp = keyDet.formatKey(tonic, s.mode);
    const relTonic = s.mode === 'major' ? (tonic + 9) % 12 : (tonic + 3) % 12;
    const relMode = s.mode === 'major' ? 'minor' : 'major';
    if (final && final.tonic === tonic && final.mode === s.mode) {
      exact++; grandExact++;
    } else if (final && final.tonic === relTonic && final.mode === relMode) {
      relOk++;
      fails.push(`${exp}->${final.label}(rel)`);
    } else {
      fails.push(`${exp}->${final ? final.label : 'null'}`);
    }
  }
  console.log(`${s.name.padEnd(44)} : ${String(exact).padStart(2)}/12 exact (+${relOk} rel) ${fails.length ? '| ' + fails.slice(0, 4).join(', ') : ''}`);
}

// Stability & Consistency test: same Thai Pop song started at 3 different offsets + bridge check!
const song = synthTrack({
  tonic: 0, mode: 'major', seconds: 32, addDrums: true, returnStems: true,
  chords: [
    [0,4,7], [7,11,14], [9,12,16], [5,9,12], // verse (8s)
    [0,4,7], [7,11,14], [5,9,12], [7,11,14], // chorus (8s)
    [5,9,12], [7,11,14], [9,12,16], [9,12,16], // bridge on F-G-Am-Am (8s)
    [0,4,7], [5,9,12], [7,11,14], [0,4,7], // outro (8s)
  ],
});
const run0 = runLive(song.harmL, song.harmR, song.bassL, song.bassR);
const run6 = runLive(song.harmL.subarray(6 * SR), song.harmR.subarray(6 * SR), song.bassL.subarray(6 * SR), song.bassR.subarray(6 * SR));
const run14 = runLive(song.harmL.subarray(14 * SR), song.harmR.subarray(14 * SR), song.bassL.subarray(14 * SR), song.bassR.subarray(14 * SR));
const flips0 = run0.history.filter((k, i, a) => i > 0 && k !== a[i - 1]).length;
console.log(`Consistency (C Maj): t=0s->${run0.final?.label} (flips=${flips0}), t=6s->${run6.final?.label}, t=14s->${run14.final?.label}`);
console.log(`GRAND TOTAL EXACT: ${grandExact}/${grandTotal} (${((grandExact * 100) / grandTotal).toFixed(1)}%)`);
