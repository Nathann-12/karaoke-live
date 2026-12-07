// Real-time and full-song Musical Key Detector (8192-pt FFT + Harmonic Chroma + Bass-Weighted Temperley Profiles).
// Works in browser globals and Node.js (CommonJS). Depends optionally on KaraokeDSP.RealFFT (falls back to built-in FFT).
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeKeyDetector = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  const FFT_SIZE = 8192; // 5.38 Hz/bin at 44.1 kHz — resolves bass notes cleanly down to C2 (65 Hz)
  const HOP_SAMPLES = 4096;

  // Temperley (2001) pop/rock-friendly key profiles (C=0 .. B=11)
  const MAJOR_PROFILE = [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0];
  const MINOR_PROFILE = [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0];

  // Clean musician-friendly pitch class spelling (prefer common flat/sharp names per mode)
  const MAJOR_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const MINOR_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

  function normalizeProfile(arr) {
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

  const MAJ_NORM = normalizeProfile(MAJOR_PROFILE);
  const MIN_NORM = normalizeProfile(MINOR_PROFILE);

  function createRealFFT(n) {
    if (root.KaraokeDSP?.RealFFT) return new root.KaraokeDSP.RealFFT(n);
    // Minimal self-contained Radix-2 RealFFT fallback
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
      const a = (-2 * Math.PI * i) / m;
      cCos[i] = Math.cos(a);
      cSin[i] = Math.sin(a);
    }
    const rCos = new Float32Array(m + 1);
    const rSin = new Float32Array(m + 1);
    for (let k = 0; k <= m; k++) {
      const a = (-2 * Math.PI * k) / n;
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
    if (mode === 'minor') return MINOR_NAMES[idx] + 'm';
    return MAJOR_NAMES[idx] + ' Maj';
  }

  function transposeKey(tonic, mode, semitones) {
    if (tonic == null || tonic < 0) return null;
    const next = (((tonic + Math.round(semitones || 0)) % 12) + 12) % 12;
    return { tonic: next, mode, label: formatKey(next, mode) };
  }

  function scoreChroma(chroma, bassChroma) {
    // Normalize full chroma
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += chroma[i];
    if (sum <= 1e-6) return null;
    const mean = sum / 12;
    const norm = new Float32Array(12);
    let sq = 0;
    for (let i = 0; i < 12; i++) {
      norm[i] = chroma[i] - mean;
      sq += norm[i] * norm[i];
    }
    const denom = Math.sqrt(sq);
    if (denom <= 1e-6) return null;
    for (let i = 0; i < 12; i++) norm[i] /= denom;

    // Normalize bass chroma for gentle tonic disambiguation (resolves C Maj vs Am)
    let bSum = 0;
    for (let i = 0; i < 12; i++) bSum += bassChroma[i];
    const bassNorm = new Float32Array(12);
    if (bSum > 1e-6) {
      for (let i = 0; i < 12; i++) bassNorm[i] = bassChroma[i] / bSum;
    }

    const candidates = [];
    for (let tonic = 0; tonic < 12; tonic++) {
      let majCorr = 0;
      let minCorr = 0;
      for (let k = 0; k < 12; k++) {
        const pc = (tonic + k) % 12;
        majCorr += norm[pc] * MAJ_NORM[k];
        minCorr += norm[pc] * MIN_NORM[k];
      }
      // Gentle bass tonic + dominant (fifth) weight to break relative major/minor ties cleanly
      const fifth = (tonic + 7) % 12;
      const bassHint = 0.22 * bassNorm[tonic] + 0.08 * bassNorm[fifth];
      candidates.push({ tonic, mode: 'major', score: majCorr + bassHint, corr: majCorr });
      candidates.push({ tonic, mode: 'minor', score: minCorr + bassHint, corr: minCorr });
    }
    candidates.sort((a, b) => b.score - a.score);
    return {
      best: candidates[0],
      second: candidates[1],
      all: candidates,
    };
  }

  class LiveKeyDetector {
    constructor(sampleRate = 44100) {
      this.sampleRate = sampleRate;
      this.fft = createRealFFT(FFT_SIZE);
      this.win = new Float32Array(FFT_SIZE);
      for (let i = 0; i < FFT_SIZE; i++) {
        this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
      }
      this.ring = new Float32Array(FFT_SIZE);
      this.buf = new Float32Array(FFT_SIZE);
      this.re = new Float32Array((FFT_SIZE >> 1) + 1);
      this.im = new Float32Array((FFT_SIZE >> 1) + 1);

      // Precompute bin -> pitch class & weight lookup (60 Hz .. 2400 Hz)
      const minBin = Math.max(2, Math.floor((60 * FFT_SIZE) / sampleRate));
      const maxBin = Math.min((FFT_SIZE >> 1) - 1, Math.ceil((2400 * FFT_SIZE) / sampleRate));
      this.minBin = minBin;
      this.maxBin = maxBin;
      this.binPc = new Int8Array(maxBin + 1).fill(-1);
      this.binWeight = new Float32Array(maxBin + 1);
      this.binIsBass = new Uint8Array(maxBin + 1);
      for (let b = minBin; b <= maxBin; b++) {
        const freq = (b * sampleRate) / FFT_SIZE;
        const midi = 69 + 12 * Math.log2(freq / 440);
        const nearest = Math.round(midi);
        const dev = Math.abs(midi - nearest); // 0 .. 0.5 semitones
        if (dev <= 0.36) {
          this.binPc[b] = ((nearest % 12) + 12) % 12;
          // Gaussian tuning selectivity + gentle low-mid harmonic weighting
          const tuneW = Math.exp(-(dev * dev) / (2 * 0.16 * 0.16));
          const freqW = freq < 220 ? 1.25 : freq < 900 ? 1.0 : 0.7;
          this.binWeight[b] = tuneW * freqW;
          if (freq >= 60 && freq <= 230) this.binIsBass[b] = 1;
        }
      }
      this.reset();
    }

    reset() {
      this.ring.fill(0);
      this.writePos = 0;
      this.sinceHop = 0;
      this.chroma = new Float32Array(12);
      this.bassChroma = new Float32Array(12);
      this.validFrames = 0;
      this.currentKey = null; // { tonic, mode, label, confidence }
      this.pendingId = null;
      this.pendingCount = 0;
    }

    pushMono(samples) {
      const n = samples.length;
      for (let i = 0; i < n; i++) {
        this.ring[this.writePos] = samples[i];
        this.writePos = (this.writePos + 1) & (FFT_SIZE - 1);
        this.sinceHop++;
        if (this.sinceHop >= HOP_SAMPLES) {
          this.sinceHop = 0;
          this._analyzeFrame();
        }
      }
      return this.currentKey;
    }

    // Convenience for planar [L(512), R(512)] packets from LiveMixer
    pushStereoPlanar(planar, frames = 512) {
      let pos = this.writePos;
      for (let i = 0; i < frames; i++) {
        this.ring[pos] = 0.5 * (planar[i] + planar[frames + i]);
        pos = (pos + 1) & (FFT_SIZE - 1);
        this.sinceHop++;
        if (this.sinceHop >= HOP_SAMPLES) {
          this.sinceHop = 0;
          this.writePos = pos;
          this._analyzeFrame();
        }
      }
      this.writePos = pos;
      return this.currentKey;
    }

    _analyzeFrame() {
      // Unwrap ring buffer into windowed analysis frame + compute RMS gate
      let sq = 0;
      let p = this.writePos;
      for (let i = 0; i < FFT_SIZE; i++) {
        const s = this.ring[p];
        sq += s * s;
        this.buf[i] = s * this.win[i];
        p = (p + 1) & (FFT_SIZE - 1);
      }
      const rms = Math.sqrt(sq / FFT_SIZE);
      if (rms < 0.004) return; // ignore silence / noise floor

      this.fft.forward(this.buf, this.re, this.im);

      const frameChroma = new Float32Array(12);
      const frameBass = new Float32Array(12);
      let magSum = 0;
      let logSum = 0;
      let count = 0;

      for (let b = this.minBin; b <= this.maxBin; b++) {
        const mag = Math.hypot(this.re[b], this.im[b]);
        magSum += mag;
        logSum += Math.log(mag + 1e-7);
        count++;
        const pc = this.binPc[b];
        if (pc >= 0) {
          // Log-compressed magnitude prevents a single resonant note from swamping chords
          const energy = Math.log1p(mag * 4.0) * this.binWeight[b];
          frameChroma[pc] += energy;
          if (this.binIsBass[b]) frameBass[pc] += energy;
        }
      }

      // Spectral flatness gate: skip pure broadband noise / percussive clicks
      const geoMean = Math.exp(logSum / Math.max(1, count));
      const arithMean = magSum / Math.max(1, count) + 1e-7;
      const flatness = geoMean / arithMean;
      if (flatness > 0.55) return;

      // Smooth EMA (~18 sec effective window at ~10.7 hops/sec -> decay ~0.992)
      const decay = this.validFrames < 40 ? 0.96 : 0.992;
      for (let i = 0; i < 12; i++) {
        this.chroma[i] = this.chroma[i] * decay + frameChroma[i];
        this.bassChroma[i] = this.bassChroma[i] * decay + frameBass[i];
      }
      this.validFrames++;

      // Need ~1.5 seconds of harmonic content before publishing first key
      if (this.validFrames < 14) return;

      const scored = scoreChroma(this.chroma, this.bassChroma);
      if (!scored) return;
      const best = scored.best;
      const confidence = Math.max(0, Math.min(1, best.corr));
      if (confidence < 0.32) return;

      const bestId = `${best.tonic}:${best.mode}`;
      if (!this.currentKey) {
        this.currentKey = {
          tonic: best.tonic,
          mode: best.mode,
          label: formatKey(best.tonic, best.mode),
          confidence: Math.round(confidence * 100),
        };
        this.pendingId = null;
        this.pendingCount = 0;
        return;
      }

      const curId = `${this.currentKey.tonic}:${this.currentKey.mode}`;
      if (bestId === curId) {
        this.currentKey.confidence = Math.round(confidence * 100);
        this.pendingId = null;
        this.pendingCount = 0;
        return;
      }

      // Hysteresis: require new key to clearly beat current key for 6 consecutive frames (~0.6s)
      const curCand = scored.all.find((c) => c.tonic === this.currentKey.tonic && c.mode === this.currentKey.mode);
      const margin = best.score - (curCand?.score ?? 0);
      if (margin >= 0.045) {
        if (this.pendingId === bestId) {
          this.pendingCount++;
          if (this.pendingCount >= 6) {
            this.currentKey = {
              tonic: best.tonic,
              mode: best.mode,
              label: formatKey(best.tonic, best.mode),
              confidence: Math.round(confidence * 100),
            };
            this.pendingId = null;
            this.pendingCount = 0;
          }
        } else {
          this.pendingId = bestId;
          this.pendingCount = 1;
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

  // Instant full-song key detection for local Studio files (samples evenly across the whole track).
  function detectFromBuffer(left, right, sampleRate = 44100) {
    const det = new LiveKeyDetector(sampleRate);
    const total = left.length;
    if (total < FFT_SIZE) return null;
    // Sample up to ~90 evenly spaced windows across the whole track (takes < 30 ms total!)
    const maxWindows = 90;
    const step = Math.max(HOP_SAMPLES, Math.floor((total - FFT_SIZE) / maxWindows));
    const totalChroma = new Float32Array(12);
    const totalBass = new Float32Array(12);
    const frameChroma = new Float32Array(12);
    const frameBass = new Float32Array(12);
    let used = 0;

    for (let pos = 0; pos + FFT_SIZE <= total; pos += step) {
      let sq = 0;
      for (let i = 0; i < FFT_SIZE; i++) {
        const s = right ? 0.5 * (left[pos + i] + right[pos + i]) : left[pos + i];
        sq += s * s;
        det.buf[i] = s * det.win[i];
      }
      if (Math.sqrt(sq / FFT_SIZE) < 0.004) continue;
      det.fft.forward(det.buf, det.re, det.im);
      frameChroma.fill(0);
      frameBass.fill(0);
      let magSum = 0, logSum = 0, count = 0;
      for (let b = det.minBin; b <= det.maxBin; b++) {
        const mag = Math.hypot(det.re[b], det.im[b]);
        magSum += mag;
        logSum += Math.log(mag + 1e-7);
        count++;
        const pc = det.binPc[b];
        if (pc >= 0) {
          const energy = Math.log1p(mag * 4.0) * det.binWeight[b];
          frameChroma[pc] += energy;
          if (det.binIsBass[b]) frameBass[pc] += energy;
        }
      }
      if (Math.exp(logSum / Math.max(1, count)) / (magSum / Math.max(1, count) + 1e-7) <= 0.55) {
        for (let pc = 0; pc < 12; pc++) {
          totalChroma[pc] += frameChroma[pc];
          totalBass[pc] += frameBass[pc];
        }
        used++;
      }
    }
    if (used < 3) return null;
    const scored = scoreChroma(totalChroma, totalBass);
    if (!scored || scored.best.corr < 0.30) return null;
    return {
      tonic: scored.best.tonic,
      mode: scored.best.mode,
      label: formatKey(scored.best.tonic, scored.best.mode),
      confidence: Math.round(Math.max(0, Math.min(1, scored.best.corr)) * 100),
    };
  }

  return {
    LiveKeyDetector,
    detectFromBuffer,
    formatKey,
    transposeKey,
    MAJOR_NAMES,
    MINOR_NAMES,
  };
});
