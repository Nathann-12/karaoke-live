// Pro-grade Real-Time & Full-Song Musical Key Detector (v2):
// - 8192-pt Blackman-Harris FFT (5.38 Hz/bin, -92 dB sidelobe rejection)
// - Local noise-floor spectral peak picking with parabolic frequency interpolation
// - Automatic song tuning estimation (handles A4 = 415..466 Hz / ±50 cents drift)
// - 36-bin high-resolution HPCP (1/3-semitone) with per-frame L2 normalization
// - Essentia/Shaath Pop-Rock Major & Natural-Minor friendly profiles with polyphonic harmonic expansion
// - Dedicated clean-bass support (drum-free & vocal-free stems when available)
// - Cumulative non-decaying song evidence + modulation watcher (zero random flickering!)
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeKeyDetector = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  const FFT_SIZE = 8192;
  const HOP_SAMPLES = 4096; // ~92.9 ms at 44.1 kHz
  const LOCKED_HOP_FACTOR = 4; // ~371.5 ms once key is locked (-75% steady-state FFT CPU)
  const LOCKED_HOP_SAMPLES = HOP_SAMPLES * LOCKED_HOP_FACTOR;
  const HPCP_SIZE = 36;     // 3 bins per semitone
  const TWO_PI = 2 * Math.PI;

  // Essentia / Shaath (2011) Pop-Rock Major & Minor key profiles (C=0 .. B=11).
  // Unlike classical Krumhansl/Temperley, Shaath Minor properly supports natural minor b7 (4.3)
  // used in modern pop, rock, R&B, and Thai songs (e.g. Am - G - F - Em / Am - F - C - G).
  const SHAATH_MAJOR = [6.6, 2.0, 3.5, 2.3, 4.6, 4.0, 2.5, 5.2, 2.4, 3.7, 2.3, 3.4];
  const SHAATH_MINOR = [6.5, 2.7, 3.5, 5.4, 2.6, 3.5, 2.5, 5.2, 4.0, 2.7, 4.3, 3.2];

  // Clean musician-friendly pitch class spelling
  const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const MINOR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

  function normalize12(arr) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += arr[i];
    const mean = sum / 12;
    const out = new Float32Array(12);
    let sq = 0;
    for (let i = 0; i < 12; i++) {
      out[i] = arr[i] - mean;
      sq += out[i] * out[i];
    }
    const norm = Math.sqrt(sq) || 1;
    for (let i = 0; i < 12; i++) out[i] /= norm;
    return out;
  }

  // Polyphonic harmonic expansion (models 2nd/3rd/5th overtone bleed of real guitars, pianos, synths)
  // Eliminates false fifth shift (e.g. C Maj -> G Maj caused by strong 3rd harmonic at +7 semitones).
  function expandHarmonics(profile) {
    const out = new Float32Array(12);
    for (let i = 0; i < 12; i++) {
      const base = profile[i];
      out[i] += base * 1.0;
      out[(i + 7) % 12] += base * 0.34; // 3rd harmonic (perfect fifth)
      out[(i + 4) % 12] += base * 0.14; // 5th harmonic (major third)
    }
    return normalize12(out);
  }

  const MAJ_RAW_NORM = normalize12(SHAATH_MAJOR);
  const MIN_RAW_NORM = normalize12(SHAATH_MINOR);
  const MAJ_POLY_NORM = expandHarmonics(SHAATH_MAJOR);
  const MIN_POLY_NORM = expandHarmonics(SHAATH_MINOR);

  function createRealFFT(n) {
    if (root.KaraokeDSP?.RealFFT) return new root.KaraokeDSP.RealFFT(n);
    const m = n >> 1;
    const bits = Math.round(Math.log2(m));
    const bitrev = new Uint16Array(m);
    for (let i = 0; i < m; i++) {
      let x = i, y = 0;
      for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; }
      bitrev[i] = y;
    }
    const cCos = new Float32Array(m >> 1);
    const cSin = new Float32Array(m >> 1);
    for (let i = 0; i < (m >> 1); i++) {
      const a = (-TWO_PI * i) / m;
      cCos[i] = Math.cos(a);
      cSin[i] = Math.sin(a);
    }
    const rCos = new Float32Array(m + 1);
    const rSin = new Float32Array(m + 1);
    for (let k = 0; k <= m; k++) {
      const a = (-TWO_PI * k) / n;
      rCos[k] = Math.cos(a);
      rSin[k] = Math.sin(a);
    }
    const re = new Float32Array(m);
    const im = new Float32Array(m);
    return {
      forward(input, outRe, outIm) {
        for (let k = 0; k < m; k++) { re[k] = input[k << 1]; im[k] = input[(k << 1) + 1]; }
        for (let i = 0; i < m; i++) {
          const j = bitrev[i];
          if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
        }
        for (let size = 2; size <= m; size <<= 1) {
          const half = size >> 1;
          const step = m / size;
          for (let i = 0; i < m; i += size) {
            for (let k = 0, w = 0; k < half; k++, w += step) {
              const wr = cCos[w], wi = cSin[w];
              const j = i + k + half;
              const tr = wr * re[j] - wi * im[j];
              const ti = wr * im[j] + wi * re[j];
              re[j] = re[i + k] - tr; im[j] = im[i + k] - ti;
              re[i + k] += tr; im[i + k] += ti;
            }
          }
        }
        outRe[0] = re[0] + im[0]; outIm[0] = 0;
        outRe[m] = re[0] - im[0]; outIm[m] = 0;
        const halfM = m >> 1;
        for (let k = 1; k <= halfM; k++) {
          const j = m - k;
          const er = 0.5 * (re[k] + re[j]), ei = 0.5 * (im[k] - im[j]);
          const or = 0.5 * (im[k] + im[j]), oi = -0.5 * (re[k] - re[j]);
          const tr = rCos[k] * or - rSin[k] * oi, ti = rCos[k] * oi + rSin[k] * or;
          outRe[k] = er + tr; outIm[k] = ei + ti;
          outRe[j] = er - tr; outIm[j] = ti - ei;
        }
      },
    };
  }

  function formatKey(tonic, mode) {
    if (tonic == null || tonic < 0 || tonic > 11) return '';
    const idx = ((tonic % 12) + 12) % 12;
    return mode === 'minor' ? MINOR_NAMES[idx] + 'm' : MAJOR_NAMES[idx] + ' Maj';
  }

  function relativeKeyOf(tonic, mode) {
    if (tonic == null || tonic < 0) return null;
    const relTonic = mode === 'major' ? (tonic + 9) % 12 : (tonic + 3) % 12;
    const relMode = mode === 'major' ? 'minor' : 'major';
    return { tonic: relTonic, mode: relMode, label: formatKey(relTonic, relMode) };
  }

  function transposeKey(tonic, mode, semitones) {
    if (tonic == null || tonic < 0) return null;
    const next = (((tonic + Math.round(semitones || 0)) % 12) + 12) % 12;
    return { tonic: next, mode, label: formatKey(next, mode) };
  }

  // Fold 36-bin fine HPCP to 12 chromatic bins after compensating for estimated tuningOffset (in semitones)
  function fold36To12(hpcp36, tuningSemitones) {
    const out = new Float32Array(12);
    const shift = (tuningSemitones || 0) * 3; // in 1/3-semitone bins
    for (let pc = 0; pc < 12; pc++) {
      // Sample around the shifted center bin of pitch class `pc` with smooth [0.25, 1.0, 0.25] kernel
      const center = pc * 3 + shift;
      const cIdx = Math.floor(center);
      const frac = center - cIdx;
      const sampleAt = (k) => {
        const i0 = ((k % HPCP_SIZE) + HPCP_SIZE) % HPCP_SIZE;
        const i1 = (i0 + 1) % HPCP_SIZE;
        return hpcp36[i0] * (1 - frac) + hpcp36[i1] * frac;
      };
      out[pc] = 0.22 * sampleAt(cIdx - 1) + 1.0 * sampleAt(cIdx) + 0.22 * sampleAt(cIdx + 1);
    }
    return out;
  }

  // Non-diatonic pitch-class masks (1 = outside scale) to reject wrong-scale bass hits like Em -> D Maj
  const MAJOR_NON_DIATONIC = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0]; // {b2, b3, #4, b6, b7}
  const MINOR_NON_DIATONIC = [0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0]; // {b2, M3, #4, M6} (allows both b7 and #7)

  function scoreChroma12(chroma12, bass12, hasCleanBass, openingBass12, transitions) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += chroma12[i];
    if (sum <= 1e-6) return null;

    // Gentle power compression on final accumulated chroma balances tonic vs passing notes
    const comp = new Float32Array(12);
    let compSum = 0;
    for (let i = 0; i < 12; i++) {
      comp[i] = Math.pow(Math.max(0, chroma12[i]), 0.85);
      compSum += comp[i];
    }
    const norm = normalize12(comp);
    const share = new Float32Array(12);
    for (let i = 0; i < 12; i++) share[i] = comp[i] / (compSum || 1);

    // Bass root distribution (normalized to sum=1)
    let bSum = 0;
    for (let i = 0; i < 12; i++) bSum += bass12[i];
    const bassNorm = new Float32Array(12);
    if (bSum > 1e-6) {
      for (let i = 0; i < 12; i++) bassNorm[i] = bass12[i] / bSum;
    }

    // Phrase-opening bass distribution (gentle tie-breaker for symmetric relative loops like Am-F-C-G vs C-G-Am-F)
    let oSum = 0;
    const openNorm = new Float32Array(12);
    if (openingBass12) {
      for (let i = 0; i < 12; i++) oSum += openingBass12[i];
      if (oSum > 1e-6) {
        for (let i = 0; i < 12; i++) openNorm[i] = openingBass12[i] / oSum;
      }
    }

    // Bass transition probability (from -> to) for cadence resolution (V->I, bVII->i, IV->I)
    let trTotal = 0;
    if (transitions) {
      for (let i = 0; i < 144; i++) trTotal += transitions[i];
    }

    const bassTonicW = hasCleanBass ? 0.28 : 0.20;
    const bassFifthW = hasCleanBass ? 0.06 : 0.04;

    const candidates = [];
    for (let tonic = 0; tonic < 12; tonic++) {
      let majPoly = 0, minPoly = 0, majRaw = 0, minRaw = 0;
      let majOut = 0, minOut = 0;
      for (let k = 0; k < 12; k++) {
        const pc = (tonic + k) % 12;
        const v = norm[pc];
        majPoly += v * MAJ_POLY_NORM[k];
        minPoly += v * MIN_POLY_NORM[k];
        majRaw += v * MAJ_RAW_NORM[k];
        minRaw += v * MIN_RAW_NORM[k];
        if (MAJOR_NON_DIATONIC[k]) majOut += share[pc];
        if (MINOR_NON_DIATONIC[k]) minOut += share[pc];
      }
      const corrMaj = 0.72 * majPoly + 0.28 * majRaw;
      const corrMin = 0.72 * minPoly + 0.28 * minRaw;

      const fifth = (tonic + 7) % 12;
      const fourth = (tonic + 5) % 12;
      const bSeven = (tonic + 10) % 12;
      const bSix = (tonic + 8) % 12;

      const bHint = bassTonicW * bassNorm[tonic] + bassFifthW * bassNorm[fifth];
      // Only applied when caller passes openingBass12 (full-song Studio buffer starting at true t=0)
      const openHint = oSum > 1e-6 ? 0.07 * openNorm[tonic] : 0;

      // Cadence resolution bonus from bass root transitions
      let majCad = 0, minCad = 0;
      if (trTotal >= 3) {
        majCad = 0.20 * (transitions[fifth * 12 + tonic] + 0.65 * transitions[fourth * 12 + tonic]) / trTotal;
        minCad = 0.24 * (transitions[fifth * 12 + tonic] + 0.95 * transitions[bSeven * 12 + tonic] + 0.55 * transitions[bSix * 12 + bSeven]) / trTotal;
      }

      // Strong out-of-scale penalty rejects wrong-scale bass roots (e.g. D Maj on Em-D-C-D where C is out-of-scale)
      const majScore = corrMaj - 0.95 * majOut + bHint + openHint + majCad;
      const minScore = corrMin - 0.95 * minOut + bHint + openHint + minCad;

      candidates.push({ tonic, mode: 'major', score: majScore, corr: corrMaj });
      candidates.push({ tonic, mode: 'minor', score: minScore, corr: corrMin });
    }
    candidates.sort((a, b) => b.score - a.score);
    return { best: candidates[0], second: candidates[1], all: candidates };
  }

  class LiveKeyDetector {
    constructor(sampleRate = 44100) {
      this.sampleRate = sampleRate;
      this.fft = createRealFFT(FFT_SIZE);

      // 4-term Blackman-Harris window (-92 dB sidelobe rejection -> clean bass resolution!)
      this.win = new Float32Array(FFT_SIZE);
      for (let i = 0; i < FFT_SIZE; i++) {
        const x = (TWO_PI * i) / FFT_SIZE;
        this.win[i] = 0.35875 - 0.48829 * Math.cos(x) + 0.14128 * Math.cos(2 * x) - 0.01168 * Math.cos(3 * x);
      }

      this.ring = new Float32Array(FFT_SIZE);
      this.bassRing = new Float32Array(FFT_SIZE);
      this.buf = new Float32Array(FFT_SIZE);
      this.re = new Float32Array((FFT_SIZE >> 1) + 1);
      this.im = new Float32Array((FFT_SIZE >> 1) + 1);
      this.mag = new Float32Array((FFT_SIZE >> 1) + 1);
      this.logMag = new Float32Array((FFT_SIZE >> 1) + 1);
      this.prefixMag = new Float32Array((FFT_SIZE >> 1) + 2);
      this.frame36 = new Float32Array(HPCP_SIZE);
      this.frameBass36 = new Float32Array(HPCP_SIZE);

      this.minBin = Math.max(3, Math.floor((52 * FFT_SIZE) / sampleRate));
      this.maxBin = Math.min((FFT_SIZE >> 1) - 3, Math.ceil((2800 * FFT_SIZE) / sampleRate));
      this.bassMaxBin = Math.min(this.maxBin, Math.ceil((225 * FFT_SIZE) / sampleRate));

      this.reset();
    }

    reset() {
      this.ring.fill(0);
      this.bassRing.fill(0);
      this.hasCleanBass = false;
      this.writePos = 0;
      this.sinceHop = 0;

      // Cumulative non-decaying song evidence (guarantees same song -> same stable key!)
      this.songHpcp36 = new Float32Array(HPCP_SIZE);
      this.songBass36 = new Float32Array(HPCP_SIZE);
      this.openingBass36 = new Float32Array(HPCP_SIZE);
      this.bassTransitions = new Float32Array(144);
      this.lastBassPc = -1;
      this.candBassPc = -1;
      this.candBassStreak = 0;
      // Recent rolling window (~14s) strictly for detecting genuine permanent key modulations
      this.recentHpcp36 = new Float32Array(HPCP_SIZE);
      this.recentBass36 = new Float32Array(HPCP_SIZE);

      // Circular tuning estimator (auto-detects A4 = 415..466 Hz)
      this.tuneCos = 0;
      this.tuneSin = 0;
      this.tuneWeight = 0;
      this.tuningOffset = 0;

      this.validFrames = 0;
      this.currentKey = null;
      this.pendingId = null;
      this.pendingCount = 0;
      this.modPendingId = null;
      this.modPendingCount = 0;
    }

    // Flush short FFT ring & bass transition streak on seek within the SAME song without losing song-level key evidence.
    clearRing() {
      this.ring.fill(0);
      this.bassRing.fill(0);
      this.writePos = 0;
      this.sinceHop = 0;
      this.lastBassPc = -1;
      this.candBassPc = -1;
      this.candBassStreak = 0;
    }

    pushMono(samples, cleanBassMono = null) {
      const n = samples.length;
      this.hasCleanBass = !!cleanBassMono;
      let pos = this.writePos;
      for (let i = 0; i < n; i++) {
        this.ring[pos] = samples[i];
        if (cleanBassMono) this.bassRing[pos] = cleanBassMono[i];
        pos = (pos + 1) & (FFT_SIZE - 1);
        this.sinceHop++;
        const hopTarget = (this.currentKey && this.validFrames >= 160) ? LOCKED_HOP_SAMPLES : HOP_SAMPLES;
        if (this.sinceHop >= hopTarget) {
          this.sinceHop = 0;
          this.writePos = pos;
          this._analyzeFrame(hopTarget > HOP_SAMPLES);
        }
      }
      this.writePos = pos;
      return this.currentKey;
    }

    // Feed planar [L(frames), R(frames)] harmonic audio and optional drum-free bass stem [L(frames), R(frames)]
    pushStereoPlanar(planar, frames = 512, cleanBassPlanar = null) {
      this.hasCleanBass = !!cleanBassPlanar;
      let pos = this.writePos;
      for (let i = 0; i < frames; i++) {
        this.ring[pos] = 0.5 * (planar[i] + planar[frames + i]);
        if (cleanBassPlanar) {
          this.bassRing[pos] = 0.5 * (cleanBassPlanar[i] + cleanBassPlanar[frames + i]);
        }
        pos = (pos + 1) & (FFT_SIZE - 1);
        this.sinceHop++;
        const hopTarget = (this.currentKey && this.validFrames >= 160) ? LOCKED_HOP_SAMPLES : HOP_SAMPLES;
        if (this.sinceHop >= hopTarget) {
          this.sinceHop = 0;
          this.writePos = pos;
          this._analyzeFrame(hopTarget > HOP_SAMPLES);
        }
      }
      this.writePos = pos;
      return this.currentKey;
    }

    _extractPeaksFromRing(ring, maxBinLimit, prominenceRatio, isBassOnly) {
      let sq = 0;
      let p = this.writePos;
      for (let i = 0; i < FFT_SIZE; i++) {
        const s = ring[p];
        sq += s * s;
        this.buf[i] = s * this.win[i];
        p = (p + 1) & (FFT_SIZE - 1);
      }
      const rms = Math.sqrt(sq / FFT_SIZE);
      if (rms < 0.003) return null;

      this.fft.forward(this.buf, this.re, this.im);

      const minB = this.minBin;
      const maxB = maxBinLimit;
      const mag = this.mag;
      const logMag = this.logMag;
      const prefix = this.prefixMag;

      let magSum = 0;
      let logSum = 0;
      let count = 0;
      prefix[0] = 0;
      const padStart = Math.max(1, minB - 6);
      const padEnd = Math.min((FFT_SIZE >> 1) - 1, maxB + 6);
      for (let b = padStart; b <= padEnd; b++) {
        const m = Math.hypot(this.re[b], this.im[b]);
        mag[b] = m;
        logMag[b] = Math.log(m + 1e-10);
        prefix[b + 1] = prefix[b] + m;
        if (b >= minB && b <= maxB) {
          magSum += m;
          logSum += logMag[b];
          count++;
        }
      }

      if (!isBassOnly) {
        // Spectral flatness gate: reject broadband noise / drums / speech breaths
        const flatness = Math.exp(logSum / Math.max(1, count)) / (magSum / Math.max(1, count) + 1e-9);
        if (flatness > 0.48) return null;
      }

      const peaks = [];
      let peakEnergy = 0;
      for (let b = minB; b <= maxB; b++) {
        const m = mag[b];
        if (m <= mag[b - 1] || m < mag[b + 1]) continue;
        // Local noise floor over ±6 bins (excluding peak ±1)
        const lo = Math.max(padStart, b - 6);
        const hi = Math.min(padEnd, b + 6);
        const span = (hi - lo + 1) - 3;
        const localSum = (prefix[hi + 1] - prefix[lo]) - (mag[b - 1] + m + mag[b + 1]);
        const localFloor = span > 0 ? localSum / span : 0;
        if (m < localFloor * prominenceRatio) continue;

        // Parabolic interpolation on log-magnitude for sub-0.2 Hz accuracy
        const l0 = logMag[b - 1], l1 = logMag[b], l2 = logMag[b + 1];
        const denom = l0 - 2 * l1 + l2;
        const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l0 - l2) / denom)) : 0;
        const freq = ((b + delta) * this.sampleRate) / FFT_SIZE;
        if (freq < 52 || freq > 2800) continue;

        peaks.push({ freq, mag: m });
        peakEnergy += m;
      }

      const tonality = Math.min(1, peakEnergy / (magSum + 1e-9));
      return { peaks, tonality };
    }

    _depositPeak36(hpcp36, freq, amp) {
      const midi = 69 + 12 * Math.log2(freq / 440);
      const pos36 = ((midi * 3) % HPCP_SIZE + HPCP_SIZE) % HPCP_SIZE;
      const center = Math.round(pos36);
      // Cosine² window over ±1.5 fine bins (±0.5 semitones)
      for (let d = -2; d <= 2; d++) {
        let dist = Math.abs(pos36 - (center + d));
        if (dist > HPCP_SIZE / 2) dist = HPCP_SIZE - dist;
        if (dist < 1.5) {
          const w = Math.cos((Math.PI * dist) / 3.0);
          const idx = (((center + d) % HPCP_SIZE) + HPCP_SIZE) % HPCP_SIZE;
          hpcp36[idx] += amp * w * w;
        }
      }
    }

    _analyzeFrame(decimated = false) {
      const res = this._extractPeaksFromRing(this.ring, this.maxBin, 2.0, false);
      if (!res || res.peaks.length < 3) return;

      const frame36 = this.frame36;
      const frameBass36 = this.frameBass36;
      frame36.fill(0);
      frameBass36.fill(0);

      // Track peaks into 36-bin HPCP + auto tuning estimator
      for (let i = 0; i < res.peaks.length; i++) {
        const { freq, mag } = res.peaks[i];
        // Octave-balanced amplitude compression + gentle rolloff on high harmonics (>1.1 kHz)
        const freqW = freq < 1100 ? 1.0 : Math.max(0.4, 1.0 - (freq - 1100) / 2800);
        const amp = Math.pow(mag, 0.55) * freqW;
        this._depositPeak36(frame36, freq, amp);

        // Update circular tuning offset from mid-range tonal partials (110..2000 Hz)
        if (freq >= 110 && freq <= 2000) {
          const midi = 69 + 12 * Math.log2(freq / 440);
          const dev = midi - Math.round(midi); // [-0.5, +0.5]
          const ang = TWO_PI * dev;
          this.tuneCos += amp * Math.cos(ang);
          this.tuneSin += amp * Math.sin(ang);
          this.tuneWeight += amp;
        }

        // If no dedicated clean bass stem is provided, pick sharp bass fundamentals (52..220 Hz)
        if (!this.hasCleanBass && freq >= 52 && freq <= 220) {
          this._depositPeak36(frameBass36, freq, Math.pow(mag, 0.65));
        }
      }

      // If dedicated drum-free bass stem is provided, analyze it cleanly!
      if (this.hasCleanBass) {
        const bRes = this._extractPeaksFromRing(this.bassRing, this.bassMaxBin, 2.2, true);
        if (bRes && bRes.peaks.length) {
          // Focus on top 3 strongest bass partials (fundamental + 2nd harmonic)
          bRes.peaks.sort((a, b) => b.mag - a.mag);
          const top = Math.min(3, bRes.peaks.length);
          for (let i = 0; i < top; i++) {
            const { freq, mag } = bRes.peaks[i];
            if (freq >= 50 && freq <= 240) {
              this._depositPeak36(frameBass36, freq, Math.pow(mag, 0.65));
            }
          }
        }
      }

      // Per-frame L2 normalization weighted by tonality -> loud chorus/solo can't hijack the song!
      let normSq = 0;
      for (let i = 0; i < HPCP_SIZE; i++) normSq += frame36[i] * frame36[i];
      if (normSq <= 1e-9) return;
      const invNorm = Math.max(0.25, Math.min(1.0, res.tonality * 1.4)) / Math.sqrt(normSq);

      let bNormSq = 0;
      for (let i = 0; i < HPCP_SIZE; i++) bNormSq += frameBass36[i] * frameBass36[i];
      const invBNorm = bNormSq > 1e-9 ? (1.0 / Math.sqrt(bNormSq)) : 0;

      // Accumulate into BOTH cumulative song-level memory AND rolling ~14s modulation window
      const hopWeight = decimated ? LOCKED_HOP_FACTOR : 1;
      const recentDecay = decimated ? 0.9723 : 0.993; // 0.993^4 preserves ~14s time constant when decimated
      const isOpening = this.validFrames < 18; // first ~1.7s of harmonic music
      for (let i = 0; i < HPCP_SIZE; i++) {
        const v = frame36[i] * invNorm * hopWeight;
        const bv = frameBass36[i] * invBNorm * hopWeight;
        this.songHpcp36[i] += v;
        this.songBass36[i] += bv;
        if (isOpening) this.openingBass36[i] += bv;
        this.recentHpcp36[i] = this.recentHpcp36[i] * recentDecay + v;
        this.recentBass36[i] = this.recentBass36[i] * recentDecay + bv;
      }

      if (this.tuneWeight > 1e-6) {
        this.tuningOffset = Math.atan2(this.tuneSin, this.tuneCos) / TWO_PI; // [-0.5, +0.5] semitones
      }

      // Track stable bass root changes (held >= 3 frames ≈ 280ms) for cadence grammar
      if (invBNorm > 0) {
        const curBass12 = fold36To12(frameBass36, this.tuningOffset);
        let bestPc = -1, bestVal = 0, secondVal = 0;
        for (let pc = 0; pc < 12; pc++) {
          if (curBass12[pc] > bestVal) { secondVal = bestVal; bestVal = curBass12[pc]; bestPc = pc; }
          else if (curBass12[pc] > secondVal) { secondVal = curBass12[pc]; }
        }
        if (bestPc >= 0 && bestVal > secondVal * 1.35) {
          const minStreak = decimated ? 1 : 3;
          if (bestPc === this.candBassPc) {
            this.candBassStreak++;
            if (this.candBassStreak === minStreak && bestPc !== this.lastBassPc) {
              if (this.lastBassPc >= 0) {
                this.bassTransitions[this.lastBassPc * 12 + bestPc] += 1;
              }
              this.lastBassPc = bestPc;
            }
          } else {
            this.candBassPc = bestPc;
            this.candBassStreak = 1;
            if (minStreak === 1 && bestPc !== this.lastBassPc) {
              if (this.lastBassPc >= 0) {
                this.bassTransitions[this.lastBassPc * 12 + bestPc] += 1;
              }
              this.lastBassPc = bestPc;
            }
          }
        }
      }

      this.validFrames += hopWeight;

      // Wait ~2.8–3.5 seconds of true harmonic music before showing initial key (prevents 1-chord guesses!)
      if (this.validFrames < 30) return;

      const chroma12 = fold36To12(this.songHpcp36, this.tuningOffset);
      const bass12 = fold36To12(this.songBass36, this.tuningOffset);
      // Do NOT pass openingBass36 in live streaming mode: user may start at any bar mid-song!
      const scored = scoreChroma12(chroma12, bass12, this.hasCleanBass, null, this.bassTransitions);
      if (!scored) return;

      const best = scored.best;
      const second = scored.second;
      const corr = Math.max(0, Math.min(1, best.corr));
      if (corr < 0.36) return;

      const tuningCents = Math.round(this.tuningOffset * 100);
      const isRelativeTie = (second.tonic === relativeKeyOf(best.tonic, best.mode).tonic &&
        second.mode === relativeKeyOf(best.tonic, best.mode).mode &&
        (best.score - second.score) < 0.055);
      const makeResult = (cand, confVal, locked, relTie) => ({
        tonic: cand.tonic,
        mode: cand.mode,
        label: formatKey(cand.tonic, cand.mode),
        relativeLabel: relativeKeyOf(cand.tonic, cand.mode).label,
        relativeTie: !!relTie,
        confidence: Math.round(Math.max(0, Math.min(1, confVal)) * 100),
        tuningCents,
        locked: !!locked,
      });

      const isLocked = this.validFrames >= 100 && (best.score - second.score) >= 0.04;
      const bestId = `${best.tonic}:${best.mode}`;

      if (!this.currentKey) {
        this.currentKey = makeResult(best, corr, isLocked, isRelativeTie);
        this.pendingId = null;
        this.pendingCount = 0;
        return;
      }

      const curId = `${this.currentKey.tonic}:${this.currentKey.mode}`;
      if (bestId === curId) {
        this.currentKey.confidence = Math.round(corr * 100);
        this.currentKey.tuningCents = tuningCents;
        this.currentKey.locked = isLocked;
        this.currentKey.relativeTie = isRelativeTie;
        this.pendingId = null;
        this.pendingCount = 0;

        // Check rolling recent window ONLY for genuine permanent key modulation (e.g. final chorus +1/+2 st)
        if (this.validFrames >= 140) {
          const rChroma = fold36To12(this.recentHpcp36, this.tuningOffset);
          const rBass = fold36To12(this.recentBass36, this.tuningOffset);
          const rScored = scoreChroma12(rChroma, rBass, this.hasCleanBass, null, null);
          if (rScored) {
            const rBest = rScored.best;
            const rId = `${rBest.tonic}:${rBest.mode}`;
            const rCur = rScored.all.find((c) => c.tonic === this.currentKey.tonic && c.mode === this.currentKey.mode);
            if (rId !== curId && rBest.corr >= 0.65 && (rBest.score - (rCur?.score ?? 0)) >= 0.14) {
              if (this.modPendingId === rId) {
                this.modPendingCount += hopWeight;
                // Require ~7.5 seconds of continuous strong modulation evidence
                if (this.modPendingCount >= 75) {
                  this.currentKey = makeResult(rBest, rBest.corr, true, false);
                  // Re-anchor song accumulator to the new modulated key
                  this.songHpcp36.set(this.recentHpcp36);
                  this.songBass36.set(this.recentBass36);
                  this.bassTransitions.fill(0);
                  this.modPendingId = null;
                  this.modPendingCount = 0;
                }
              } else {
                this.modPendingId = rId;
                this.modPendingCount = hopWeight;
              }
            } else {
              this.modPendingId = null;
              this.modPendingCount = 0;
            }
          }
        }
        return;
      }

      // Cumulative song-level revision (requires clear sustained lead -> never flickers!)
      const curCand = scored.all.find((c) => c.tonic === this.currentKey.tonic && c.mode === this.currentKey.mode);
      const margin = best.score - (curCand?.score ?? 0);
      const neededCount = this.validFrames < 90 ? 6 : 12;
      if (margin >= 0.035) {
        if (this.pendingId === bestId) {
          this.pendingCount += hopWeight;
          if (this.pendingCount >= neededCount) {
            this.currentKey = makeResult(best, corr, isLocked, isRelativeTie);
            this.pendingId = null;
            this.pendingCount = 0;
          }
        } else {
          this.pendingId = bestId;
          this.pendingCount = hopWeight;
        }
      } else {
        this.pendingId = null;
        this.pendingCount = 0;
      }
    }

    getKey() {
      return this.currentKey;
    }
  }

  // Instant full-song key detection for local Studio files (supports optional drum-free bass buffer!)
  function detectFromBuffer(left, right, sampleRate = 44100, bassLeft = null, bassRight = null) {
    const det = new LiveKeyDetector(sampleRate);
    const total = left.length;
    if (total < FFT_SIZE) return null;
    if (bassLeft) det.hasCleanBass = true;

    const maxWindows = 110;
    const step = Math.max(HOP_SAMPLES, Math.floor((total - FFT_SIZE) / maxWindows));

    for (let pos = 0; pos + FFT_SIZE <= total; pos += step) {
      for (let i = 0; i < FFT_SIZE; i++) {
        det.ring[i] = right ? 0.5 * (left[pos + i] + right[pos + i]) : left[pos + i];
        if (bassLeft) {
          det.bassRing[i] = bassRight ? 0.5 * (bassLeft[pos + i] + bassRight[pos + i]) : bassLeft[pos + i];
        }
      }
      det.writePos = 0;
      det._analyzeFrame();
    }

    if (det.validFrames < 3) return null;
    const chroma12 = fold36To12(det.songHpcp36, det.tuningOffset);
    const bass12 = fold36To12(det.songBass36, det.tuningOffset);
    const open12 = fold36To12(det.openingBass36, det.tuningOffset);
    const scored = scoreChroma12(chroma12, bass12, det.hasCleanBass, open12, det.bassTransitions);
    if (!scored || scored.best.corr < 0.30) return null;
    const best = scored.best;
    return {
      tonic: best.tonic,
      mode: best.mode,
      label: formatKey(best.tonic, best.mode),
      relativeLabel: relativeKeyOf(best.tonic, best.mode).label,
      confidence: Math.round(Math.max(0, Math.min(1, best.corr)) * 100),
      tuningCents: Math.round(det.tuningOffset * 100),
      locked: true,
    };
  }

  return {
    LiveKeyDetector,
    detectFromBuffer,
    formatKey,
    relativeKeyOf,
    transposeKey,
    MAJOR_NAMES,
    MINOR_NAMES,
  };
});
