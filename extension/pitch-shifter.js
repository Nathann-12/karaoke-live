// High-quality Stereo Peak-Phase-Locked Phase Vocoder Pitch Shifter (Transpose -12..+12 semitones).
// Uses Laroche & Dolson rigid peak phase locking + linked stereo phase rotation so polyphonic mixes
// keep crisp stereo imaging without metallic hollowness.
// Works inside AudioWorkletGlobalScope, browser window, and Node.js (CommonJS).
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokePitchShifter = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (root) {
  const N = 2048;
  const HALF = N >> 1; // 1024
  const BINS = HALF + 1; // 1025
  const HA = 512; // 75% overlap (4x COLA)
  const TWO_PI = 2 * Math.PI;
  const PITCH_SHIFT_LATENCY_FRAMES = N; // ~46.4 ms at 44.1 kHz when active; 0 when semitones === 0

  function wrapPi(x) {
    let r = x % TWO_PI;
    if (r > Math.PI) r -= TWO_PI;
    else if (r < -Math.PI) r += TWO_PI;
    return r;
  }

  // Self-contained fast Radix-2 RealFFT (so AudioWorklet doesn't need external imports)
  class FastRealFFT {
    constructor(size) {
      this.n = size;
      this.m = size >> 1;
      const bits = Math.round(Math.log2(this.m));
      this.bitrev = new Uint16Array(this.m);
      for (let i = 0; i < this.m; i++) {
        let x = i, y = 0;
        for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; }
        this.bitrev[i] = y;
      }
      this.cCos = new Float32Array(this.m >> 1);
      this.cSin = new Float32Array(this.m >> 1);
      for (let i = 0; i < (this.m >> 1); i++) {
        const a = (-TWO_PI * i) / this.m;
        this.cCos[i] = Math.cos(a);
        this.cSin[i] = Math.sin(a);
      }
      this.rCos = new Float32Array(this.m + 1);
      this.rSin = new Float32Array(this.m + 1);
      for (let k = 0; k <= this.m; k++) {
        const a = (-TWO_PI * k) / size;
        this.rCos[k] = Math.cos(a);
        this.rSin[k] = Math.sin(a);
      }
      this.re = new Float32Array(this.m);
      this.im = new Float32Array(this.m);
    }

    _cfft(inverse) {
      const m = this.m;
      const re = this.re;
      const im = this.im;
      const br = this.bitrev;
      for (let i = 0; i < m; i++) {
        const j = br[i];
        if (i < j) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      const cos = this.cCos;
      const sin = this.cSin;
      const sign = inverse ? -1 : 1;
      for (let size = 2; size <= m; size <<= 1) {
        const half = size >> 1;
        const step = m / size;
        for (let i = 0; i < m; i += size) {
          for (let k = 0, w = 0; k < half; k++, w += step) {
            const wr = cos[w];
            const wi = sign * sin[w];
            const j = i + k + half;
            const tr = wr * re[j] - wi * im[j];
            const ti = wr * im[j] + wi * re[j];
            re[j] = re[i + k] - tr;
            im[j] = im[i + k] - ti;
            re[i + k] += tr;
            im[i + k] += ti;
          }
        }
      }
      if (inverse) {
        const inv = 1 / m;
        for (let i = 0; i < m; i++) { re[i] *= inv; im[i] *= inv; }
      }
    }

    forward(input, outRe, outIm) {
      const m = this.m;
      const re = this.re, im = this.im;
      for (let k = 0; k < m; k++) { re[k] = input[k << 1]; im[k] = input[(k << 1) + 1]; }
      this._cfft(false);
      outRe[0] = re[0] + im[0]; outIm[0] = 0;
      outRe[m] = re[0] - im[0]; outIm[m] = 0;
      const halfM = m >> 1;
      const cos = this.rCos, sin = this.rSin;
      for (let k = 1; k <= halfM; k++) {
        const j = m - k;
        const er = 0.5 * (re[k] + re[j]), ei = 0.5 * (im[k] - im[j]);
        const or = 0.5 * (im[k] + im[j]), oi = -0.5 * (re[k] - re[j]);
        const tr = cos[k] * or - sin[k] * oi, ti = cos[k] * oi + sin[k] * or;
        outRe[k] = er + tr; outIm[k] = ei + ti;
        outRe[j] = er - tr; outIm[j] = ti - ei;
      }
    }

    inverse(inRe, inIm, output) {
      const m = this.m;
      const re = this.re, im = this.im;
      re[0] = 0.5 * (inRe[0] + inRe[m]);
      im[0] = 0.5 * (inRe[0] - inRe[m]);
      const halfM = m >> 1;
      const cos = this.rCos, sin = this.rSin;
      for (let k = 1; k <= halfM; k++) {
        const j = m - k;
        const er = 0.5 * (inRe[k] + inRe[j]), ei = 0.5 * (inIm[k] - inIm[j]);
        const dr = 0.5 * (inRe[k] - inRe[j]), di = 0.5 * (inIm[k] + inIm[j]);
        const tr = cos[k] * dr + sin[k] * di, ti = -sin[k] * dr + cos[k] * di;
        re[k] = er - ti; im[k] = ei + tr;
        re[j] = er + ti; im[j] = tr - ei;
      }
      this._cfft(true);
      for (let k = 0; k < m; k++) { output[k << 1] = re[k]; output[(k << 1) + 1] = im[k]; }
    }
  }

  class StereoPitchShifter {
    constructor() {
      this.fft = root.KaraokeDSP?.RealFFT ? new root.KaraokeDSP.RealFFT(N) : new FastRealFFT(N);
      this.win = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        this.win[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / N);
      }
      this.omega = new Float32Array(BINS);
      for (let k = 0; k < BINS; k++) {
        this.omega[k] = (TWO_PI * k) / N;
      }

      // Scratch FFT buffers
      this.frame = new Float32Array(N);
      this.reL = new Float32Array(BINS);
      this.imL = new Float32Array(BINS);
      this.reR = new Float32Array(BINS);
      this.imR = new Float32Array(BINS);
      this.magMix = new Float32Array(BINS);
      this.prevPhase = new Float32Array(BINS);
      this.synthPhase = new Float32Array(BINS);
      this.peakList = new Int32Array(BINS);
      this.rotCos = new Float32Array(BINS);
      this.rotSin = new Float32Array(BINS);
      this.synL = new Float32Array(N);
      this.synR = new Float32Array(N);

      // Ring / FIFO buffers
      this.inL = new Float32Array(N);
      this.inR = new Float32Array(N);
      this.olaL = new Float32Array(N * 4);
      this.olaR = new Float32Array(N * 4);
      this.olaNorm = new Float32Array(N * 4);
      this.outCap = 16384;
      this.outL = new Float32Array(this.outCap);
      this.outR = new Float32Array(this.outCap);

      this.semitones = 0;
      this.ratio = 1;
      this.reset();
    }

    reset() {
      this.inL.fill(0);
      this.inR.fill(0);
      this.inFill = 0;
      this.olaL.fill(0);
      this.olaR.fill(0);
      this.olaNorm.fill(0);
      this.olaReady = 0;
      this.prevPhase.fill(0);
      this.synthPhase.fill(0);
      this.firstFrame = true;
      this.outRead = 0;
      this.outWrite = 0;
      this.outCount = 0;
      this.resampPhase = 0;
      // Pre-fill 1 hop of zeros so resampler always has clean lookback
      this.prevOutL = new Float32Array(4);
      this.prevOutR = new Float32Array(4);
      this.lastBlockL = 0;
      this.lastBlockR = 0;
      this.fade = 0;
    }

    setSemitones(st) {
      const clamped = Math.max(-12, Math.min(12, Math.round(st || 0)));
      if (clamped === this.semitones) return;
      const wasZero = this.semitones === 0;
      this.semitones = clamped;
      this.ratio = Math.pow(2, clamped / 12);
      if (wasZero && clamped !== 0) {
        this.reset();
      } else if (clamped === 0) {
        this.fade = 0;
      }
    }

    _processHop() {
      const win = this.win;
      const frame = this.frame;
      for (let i = 0; i < N; i++) frame[i] = this.inL[i] * win[i];
      this.fft.forward(frame, this.reL, this.imL);
      for (let i = 0; i < N; i++) frame[i] = this.inR[i] * win[i];
      this.fft.forward(frame, this.reR, this.imR);

      // Combined stereo magnitude and coherent stereo phase reference
      const magMix = this.magMix;
      for (let k = 0; k < BINS; k++) {
        magMix[k] = Math.hypot(this.reL[k], this.imL[k]) + Math.hypot(this.reR[k], this.imR[k]);
      }

      const Hs = Math.max(64, Math.round(HA * this.ratio));
      const stretch = Hs / HA;

      if (this.firstFrame) {
        this.firstFrame = false;
        for (let k = 0; k < BINS; k++) {
          const ph = Math.atan2(this.imL[k] + this.imR[k], this.reL[k] + this.reR[k]);
          this.prevPhase[k] = ph;
          this.synthPhase[k] = ph;
          this.rotCos[k] = 1;
          this.rotSin[k] = 0;
        }
      } else {
        // 1. Find spectral peaks (Laroche & Dolson rigid peak phase locking)
        let numPeaks = 0;
        for (let k = 2; k < BINS - 2; k++) {
          const m = magMix[k];
          if (m > magMix[k - 1] && m >= magMix[k + 1] && m > magMix[k - 2] && m >= magMix[k + 2]) {
            this.peakList[numPeaks++] = k;
          }
        }

        // Compute current coherent phase for each bin (falls back to stronger channel if L+R cancels)
        const curPhase = this.synL; // reuse scratch array (length N >= BINS)
        for (let k = 0; k < BINS; k++) {
          const sr = this.reL[k] + this.reR[k];
          const si = this.imL[k] + this.imR[k];
          if (sr * sr + si * si > 1e-12) {
            curPhase[k] = Math.atan2(si, sr);
          } else {
            const mL = this.reL[k] * this.reL[k] + this.imL[k] * this.imL[k];
            const mR = this.reR[k] * this.reR[k] + this.imR[k] * this.imR[k];
            curPhase[k] = mL >= mR
              ? Math.atan2(this.imL[k], this.reL[k])
              : Math.atan2(this.imR[k], this.reR[k]);
          }
        }

        if (numPeaks === 0) {
          for (let k = 0; k < BINS; k++) {
            const expected = this.omega[k] * HA;
            const dev = wrapPi(curPhase[k] - this.prevPhase[k] - expected);
            const trueFreq = this.omega[k] + dev / HA;
            this.synthPhase[k] = wrapPi(this.synthPhase[k] + trueFreq * Hs);
            const rot = this.synthPhase[k] - curPhase[k];
            this.rotCos[k] = Math.cos(rot);
            this.rotSin[k] = Math.sin(rot);
            this.prevPhase[k] = curPhase[k];
          }
        } else {
          // Advance each peak bin's synthesis phase, then lock its neighborhood to the peak's rotation!
          for (let pIdx = 0; pIdx < numPeaks; pIdx++) {
            const p = this.peakList[pIdx];
            const expected = this.omega[p] * HA;
            const dev = wrapPi(curPhase[p] - this.prevPhase[p] - expected);
            const trueFreq = this.omega[p] + dev / HA;
            const nextSynth = wrapPi(this.synthPhase[p] + trueFreq * Hs);
            const rot = nextSynth - curPhase[p];
            const c = Math.cos(rot);
            const s = Math.sin(rot);

            const lo = pIdx === 0 ? 0 : ((this.peakList[pIdx - 1] + p) >> 1) + 1;
            const hi = pIdx === numPeaks - 1 ? BINS - 1 : (p + this.peakList[pIdx + 1]) >> 1;
            for (let k = lo; k <= hi; k++) {
              this.synthPhase[k] = wrapPi(curPhase[k] + rot);
              this.rotCos[k] = c;
              this.rotSin[k] = s;
              this.prevPhase[k] = curPhase[k];
            }
          }
        }
      }

      // Apply IDENTICAL phase rotation to both L & R -> preserves 100% stereo image!
      this.imL[0] = 0; this.imR[0] = 0;
      this.imL[HALF] = 0; this.imR[HALF] = 0;
      for (let k = 1; k < HALF; k++) {
        const c = this.rotCos[k], s = this.rotSin[k];
        const rl = this.reL[k], il = this.imL[k];
        this.reL[k] = rl * c - il * s;
        this.imL[k] = rl * s + il * c;
        const rr = this.reR[k], ir = this.imR[k];
        this.reR[k] = rr * c - ir * s;
        this.imR[k] = rr * s + ir * c;
      }

      this.fft.inverse(this.reL, this.imL, this.synL);
      this.fft.inverse(this.reR, this.imR, this.synR);

      // Overlap-add into synthesis buffer with synthesis window + exact gain normalization buffer
      const olaL = this.olaL, olaR = this.olaR, olaNorm = this.olaNorm;
      for (let i = 0; i < N; i++) {
        const w = win[i];
        olaL[i] += this.synL[i] * w;
        olaR[i] += this.synR[i] * w;
        olaNorm[i] += w * w;
      }

      // Extract Hs stretched samples (normalized) and resample back by `stretch` to exactly HA (512) output samples
      const normL = new Float32Array(Hs + 4);
      const normR = new Float32Array(Hs + 4);
      normL[0] = this.prevOutL[0]; normL[1] = this.prevOutL[1]; normL[2] = this.prevOutL[2];
      normR[0] = this.prevOutR[0]; normR[1] = this.prevOutR[1]; normR[2] = this.prevOutR[2];
      for (let i = 0; i < Hs; i++) {
        const d = olaNorm[i] > 1e-4 ? (1 / olaNorm[i]) : 0;
        normL[i + 3] = olaL[i] * d;
        normR[i + 3] = olaR[i] * d;
      }
      // Peek 1 sample ahead for cubic interpolation tail
      const dTail = olaNorm[Hs] > 1e-4 ? (1 / olaNorm[Hs]) : 0;
      normL[Hs + 3] = olaL[Hs] * dTail;
      normR[Hs + 3] = olaR[Hs] * dTail;

      this.prevOutL[0] = normL[Hs]; this.prevOutL[1] = normL[Hs + 1]; this.prevOutL[2] = normL[Hs + 2];
      this.prevOutR[0] = normR[Hs]; this.prevOutR[1] = normR[Hs + 1]; this.prevOutR[2] = normR[Hs + 2];

      // Shift OLA buffer left by Hs
      const keep = Math.max(0, N - Hs);
      olaL.copyWithin(0, Hs, N);
      olaR.copyWithin(0, Hs, N);
      olaNorm.copyWithin(0, Hs, N);
      olaL.fill(0, keep, N);
      olaR.fill(0, keep, N);
      olaNorm.fill(0, keep, N);

      // Exact Catmull-Rom 4-point cubic interpolation from Hs -> HA (512) samples
      // Notice step = Hs / HA = stretch, so `HA` output samples consume exact `Hs` stretched samples!
      const cap = this.outCap;
      for (let i = 0; i < HA; i++) {
        const pos = i * stretch;
        const idx = Math.floor(pos);
        const f = pos - idx;
        const p = idx + 2; // centered at norm[idx + 2] (previous 1 sample + current + next 2)
        const y0L = normL[p - 1], y1L = normL[p], y2L = normL[p + 1], y3L = normL[p + 2];
        const a0L = -0.5 * y0L + 1.5 * y1L - 1.5 * y2L + 0.5 * y3L;
        const a1L = y0L - 2.5 * y1L + 2.0 * y2L - 0.5 * y3L;
        const a2L = -0.5 * y0L + 0.5 * y2L;
        const valL = ((a0L * f + a1L) * f + a2L) * f + y1L;

        const y0R = normR[p - 1], y1R = normR[p], y2R = normR[p + 1], y3R = normR[p + 2];
        const a0R = -0.5 * y0R + 1.5 * y1R - 1.5 * y2R + 0.5 * y3R;
        const a1R = y0R - 2.5 * y1R + 2.0 * y2R - 0.5 * y3R;
        const a2R = -0.5 * y0R + 0.5 * y2R;
        const valR = ((a0R * f + a1R) * f + a2R) * f + y1R;

        if (this.outCount < cap) {
          this.outL[this.outWrite] = valL;
          this.outR[this.outWrite] = valR;
          this.outWrite = (this.outWrite + 1) & (cap - 1);
          this.outCount++;
        }
      }
    }

    // Process an arbitrary block (e.g. 128 samples in AudioWorklet or full song chunk)
    process(inL, inR, outL, outR) {
      const len = inL.length;
      if (this.semitones === 0) {
        if (outL !== inL) outL.set(inL);
        if (outR !== inR) outR.set(inR);
        return;
      }

      const cap = this.outCap;
      for (let i = 0; i < len; i++) {
        // Read the input first so callers can also process in place.
        const inputL = inL[i], inputR = inR[i];
        if (this.outCount > 0) {
          this.fade = Math.min(1, this.fade + 0.004);
          const sL = this.outL[this.outRead] * this.fade;
          const sR = this.outR[this.outRead] * this.fade;
          this.outRead = (this.outRead + 1) & (cap - 1);
          this.outCount--;
          outL[i] = Math.max(-1, Math.min(1, sL));
          outR[i] = Math.max(-1, Math.min(1, sR));
        } else {
          outL[i] = 0;
          outR[i] = 0;
        }
        this.inL[this.inFill] = inputL;
        this.inR[this.inFill] = inputR;
        if (++this.inFill === N) {
          this._processHop();
          this.inL.copyWithin(0, HA, N);
          this.inR.copyWithin(0, HA, N);
          this.inFill = N - HA;
        }
      }
    }
  }

  // Offline buffer transpose (compensated for latency so WAV export starts at sample 0 cleanly!)
  function processBuffer(left, right, semitones) {
    const st = Math.max(-12, Math.min(12, Math.round(semitones || 0)));
    if (st === 0) return { left: left.slice(), right: right.slice() };
    const n = left.length;
    const shifter = new StereoPitchShifter();
    shifter.setSemitones(st);
    const pad = N; // flush tail equal to algorithmic latency
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    const blk = 512;
    const inBlkL = new Float32Array(blk);
    const inBlkR = new Float32Array(blk);
    const outBlkL = new Float32Array(blk);
    const outBlkR = new Float32Array(blk);
    let written = 0;
    const skip = PITCH_SHIFT_LATENCY_FRAMES;
    let produced = 0;

    for (let pos = 0; pos < n + pad; pos += blk) {
      for (let i = 0; i < blk; i++) {
        const idx = pos + i;
        inBlkL[i] = idx < n ? left[idx] : 0;
        inBlkR[i] = idx < n ? right[idx] : 0;
      }
      shifter.process(inBlkL, inBlkR, outBlkL, outBlkR);
      for (let i = 0; i < blk; i++) {
        if (produced >= skip && written < n) {
          outL[written] = outBlkL[i];
          outR[written] = outBlkR[i];
          written++;
        }
        produced++;
      }
    }
    return { left: outL, right: outR };
  }

  return {
    PITCH_SHIFT_LATENCY_FRAMES,
    StereoPitchShifter,
    processBuffer,
  };
});
