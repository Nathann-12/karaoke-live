// High-precision Float32 FFT, STFT/ISTFT, and verification DSP for in-browser HD (MDX-Net) and 6-stem (HTDemucs).
// Works as both ES module / browser global and CommonJS (for Node unit tests).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeDSP = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const MODEL_SAMPLES = 343980;
  const HD_WINDOW_SAMPLES = 135 * 512;
  const HD_TOTAL_SAMPLES = 1024 * 255;
  const STEM_ORDER = [0, 1, 3, 2, 4, 5]; // drums, bass, vocals, other, guitar, piano

  class Radix2FFT {
    constructor(n) {
      if ((n & (n - 1)) !== 0) throw new Error('FFT size must be power of two');
      this.n = n;
      const bits = Math.round(Math.log2(n));
      this.bitrev = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        let x = i, y = 0;
        for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; }
        this.bitrev[i] = y;
      }
      this.cos = new Float32Array(n >> 1);
      this.sin = new Float32Array(n >> 1);
      for (let i = 0; i < (n >> 1); i++) {
        const a = (-2 * Math.PI * i) / n;
        this.cos[i] = Math.cos(a);
        this.sin[i] = Math.sin(a);
      }
    }

    transform(re, im, inverse) {
      const n = this.n;
      const bitrev = this.bitrev;
      for (let i = 0; i < n; i++) {
        const j = bitrev[i];
        if (i < j) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      const cos = this.cos;
      const sin = this.sin;
      const sign = inverse ? -1 : 1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let i = 0; i < n; i += size) {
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
        const invN = 1 / n;
        for (let i = 0; i < n; i++) {
          re[i] *= invN;
          im[i] *= invN;
        }
      }
    }
  }

  class RealFFT {
    constructor(n) {
      if ((n & (n - 1)) !== 0 || n < 4) throw new Error('RealFFT size must be power of two >= 4');
      this.n = n;
      this.m = n >> 1;
      this.cfft = new Radix2FFT(this.m);
      this.re = new Float32Array(this.m);
      this.im = new Float32Array(this.m);
      this.cos = new Float32Array(this.m + 1);
      this.sin = new Float32Array(this.m + 1);
      for (let k = 0; k <= this.m; k++) {
        const a = (-2 * Math.PI * k) / n;
        this.cos[k] = Math.cos(a);
        this.sin[k] = Math.sin(a);
      }
    }

    forward(input, outRe, outIm) {
      const m = this.m;
      const re = this.re;
      const im = this.im;
      for (let k = 0; k < m; k++) {
        re[k] = input[k << 1];
        im[k] = input[(k << 1) + 1];
      }
      this.cfft.transform(re, im, false);
      outRe[0] = re[0] + im[0];
      outIm[0] = 0;
      outRe[m] = re[0] - im[0];
      outIm[m] = 0;
      const halfM = m >> 1;
      const cos = this.cos;
      const sin = this.sin;
      for (let k = 1; k <= halfM; k++) {
        const j = m - k;
        const er = 0.5 * (re[k] + re[j]);
        const ei = 0.5 * (im[k] - im[j]);
        const or = 0.5 * (im[k] + im[j]);
        const oi = -0.5 * (re[k] - re[j]);
        const wr = cos[k];
        const wi = sin[k];
        const tr = wr * or - wi * oi;
        const ti = wr * oi + wi * or;
        outRe[k] = er + tr;
        outIm[k] = ei + ti;
        outRe[j] = er - tr;
        outIm[j] = ti - ei;
      }
    }

    inverse(inRe, inIm, output) {
      const m = this.m;
      const re = this.re;
      const im = this.im;
      re[0] = 0.5 * (inRe[0] + inRe[m]);
      im[0] = 0.5 * (inRe[0] - inRe[m]);
      const halfM = m >> 1;
      const cos = this.cos;
      const sin = this.sin;
      for (let k = 1; k <= halfM; k++) {
        const j = m - k;
        const er = 0.5 * (inRe[k] + inRe[j]);
        const ei = 0.5 * (inIm[k] - inIm[j]);
        const dr = 0.5 * (inRe[k] - inRe[j]);
        const di = 0.5 * (inIm[k] + inIm[j]);
        const wr = cos[k];
        const wi = -sin[k]; // exp(+i*2*pi*k/n)
        const or = wr * dr - wi * di;
        const oi = wr * di + wi * dr;
        re[k] = er - oi;
        im[k] = ei + or;
        re[j] = er + oi;
        im[j] = or - ei;
      }
      this.cfft.transform(re, im, true);
      for (let k = 0; k < m; k++) {
        output[k << 1] = re[k];
        output[(k << 1) + 1] = im[k];
      }
    }
  }

  class RealFFT6144 {
    constructor() {
      this.n = 6144;
      this.sub = 2048;
      this.rfft2048 = new RealFFT(2048);
      this.s0 = new Float32Array(2048);
      this.s1 = new Float32Array(2048);
      this.s2 = new Float32Array(2048);
      this.r0 = new Float32Array(1025);
      this.i0 = new Float32Array(1025);
      this.r1 = new Float32Array(1025);
      this.i1 = new Float32Array(1025);
      this.r2 = new Float32Array(1025);
      this.i2 = new Float32Array(1025);
      this.cos1 = new Float32Array(3073);
      this.sin1 = new Float32Array(3073);
      this.cos2 = new Float32Array(3073);
      this.sin2 = new Float32Array(3073);
      for (let k = 0; k <= 3072; k++) {
        const a1 = (-2 * Math.PI * k) / 6144;
        this.cos1[k] = Math.cos(a1);
        this.sin1[k] = Math.sin(a1);
        const a2 = (-4 * Math.PI * k) / 6144;
        this.cos2[k] = Math.cos(a2);
        this.sin2[k] = Math.sin(a2);
      }
    }

    forward(input, outRe, outIm) {
      const s0 = this.s0, s1 = this.s1, s2 = this.s2;
      for (let m = 0, p = 0; m < 2048; m++, p += 3) {
        s0[m] = input[p];
        s1[m] = input[p + 1];
        s2[m] = input[p + 2];
      }
      this.rfft2048.forward(s0, this.r0, this.i0);
      this.rfft2048.forward(s1, this.r1, this.i1);
      this.rfft2048.forward(s2, this.r2, this.i2);
      const r0 = this.r0, i0 = this.i0, r1 = this.r1, i1 = this.i1, r2 = this.r2, i2 = this.i2;
      const c1 = this.cos1, sn1 = this.sin1, c2 = this.cos2, sn2 = this.sin2;
      for (let k = 0; k <= 3072; k++) {
        const m = k & 2047;
        let idx = m, sgn = 1;
        if (m > 1024) { idx = 2048 - m; sgn = -1; }
        const a0r = r0[idx], a0i = sgn * i0[idx];
        const a1r = r1[idx], a1i = sgn * i1[idx];
        const a2r = r2[idx], a2i = sgn * i2[idx];
        const t1r = c1[k] * a1r - sn1[k] * a1i;
        const t1i = c1[k] * a1i + sn1[k] * a1r;
        const t2r = c2[k] * a2r - sn2[k] * a2i;
        const t2i = c2[k] * a2i + sn2[k] * a2r;
        outRe[k] = a0r + t1r + t2r;
        outIm[k] = a0i + t1i + t2i;
      }
    }

    inverse(inRe, inIm, output) {
      // w3 = exp(+i * 2*pi/3) = -0.5 + i * sqrt(3)/2
      const SQRT3_2 = 0.8660254037844386;
      const INV3 = 1 / 3;
      const r0 = this.r0, i0 = this.i0, r1 = this.r1, i1 = this.i1, r2 = this.r2, i2 = this.i2;
      const c1 = this.cos1, sn1 = this.sin1, c2 = this.cos2, sn2 = this.sin2;
      for (let m = 0; m <= 1024; m++) {
        // A = X[m], B = X[m + 2048], C = X[m + 4096] = conj(X[2048 - m])
        const ar = inRe[m], ai = inIm[m];
        const bIdx = m + 2048;
        const br = inRe[bIdx], bi = inIm[bIdx];
        const cIdx = 2048 - m;
        const cr = inRe[cIdx], ci = -inIm[cIdx];

        r0[m] = (ar + br + cr) * INV3;
        i0[m] = (ai + bi + ci) * INV3;

        // U1 = (A + w3*B + w3^2*C) / 3
        const sumBCr = br + cr, sumBCi = bi + ci;
        const diffBCr = br - cr, diffBCi = bi - ci;
        const u1r = (ar - 0.5 * sumBCr - SQRT3_2 * diffBCi) * INV3;
        const u1i = (ai - 0.5 * sumBCi + SQRT3_2 * diffBCr) * INV3;
        // Multiply by exp(+i * 2*pi*m / 6144) = c1[m] - i*sn1[m]
        const w1r = c1[m], w1i = -sn1[m];
        r1[m] = u1r * w1r - u1i * w1i;
        i1[m] = u1r * w1i + u1i * w1r;

        // U2 = (A + w3^2*B + w3*C) / 3
        const u2r = (ar - 0.5 * sumBCr + SQRT3_2 * diffBCi) * INV3;
        const u2i = (ai - 0.5 * sumBCi - SQRT3_2 * diffBCr) * INV3;
        // Multiply by exp(+i * 4*pi*m / 6144) = c2[m] - i*sn2[m]
        const w2r = c2[m], w2i = -sn2[m];
        r2[m] = u2r * w2r - u2i * w2i;
        i2[m] = u2r * w2i + u2i * w2r;
      }
      this.rfft2048.inverse(r0, i0, this.s0);
      this.rfft2048.inverse(r1, i1, this.s1);
      this.rfft2048.inverse(r2, i2, this.s2);
      const s0 = this.s0, s1 = this.s1, s2 = this.s2;
      for (let m = 0, p = 0; m < 2048; m++, p += 3) {
        output[p] = s0[m];
        output[p + 1] = s1[m];
        output[p + 2] = s2[m];
      }
    }
  }

  function reflectPad1D(src, padLeft, padRight, dst) {
    const n = src.length;
    for (let i = 0; i < padLeft; i++) {
      dst[i] = src[padLeft - i];
    }
    dst.set(src, padLeft);
    for (let i = 0; i < padRight; i++) {
      dst[padLeft + n + i] = src[n - 2 - i];
    }
    return dst;
  }

  class DemucsSpectrogram {
    constructor(nfft = 4096, hop = 1024, length = MODEL_SAMPLES) {
      this.nfft = nfft;
      this.hop = hop;
      this.length = length;
      this.freqBins = nfft >> 1; // 2048
      this.frames = Math.ceil(length / hop); // 336
      this.pad = (hop >> 1) * 3; // 1536
      this.right = this.pad + this.frames * hop - length; // 1620
      this.totalFrames = 1 + Math.floor((length + this.pad + this.right) / hop); // 340
      this.offset = (nfft >> 1) + this.pad; // 3584
      this.scale = 1 / Math.sqrt(nfft);
      this.iscale = Math.sqrt(nfft);
      this.window = new Float32Array(nfft);
      for (let i = 0; i < nfft; i++) {
        this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / nfft));
      }
      const envLen = nfft + hop * (this.totalFrames - 1);
      const env = new Float32Array(envLen);
      for (let t = 0; t < this.totalFrames; t++) {
        const base = t * hop;
        for (let i = 0; i < nfft; i++) {
          const w = this.window[i];
          env[base + i] += w * w;
        }
      }
      this.invEnv = new Float32Array(length);
      for (let i = 0; i < length; i++) {
        this.invEnv[i] = 1 / env[this.offset + i];
      }
      this.rfft = new RealFFT(nfft);
      this.pad1 = new Float32Array(length + this.pad + this.right);
      this.pad2 = new Float32Array(this.pad1.length + nfft);
      this.frameBuf = new Float32Array(nfft);
      this.specRe = new Float32Array(this.freqBins + 1);
      this.specIm = new Float32Array(this.freqBins + 1);
      this.olaBuf = new Float32Array(envLen);
    }

    // stereoMix: Float32Array of length 2 * length (planar [L..., R...])
    // returns Float32Array of shape [1, 4, 2048, 336]
    forward(stereoMix) {
      const L = this.length;
      const F = this.freqBins;
      const T = this.frames;
      const out = new Float32Array(4 * F * T);
      const w = this.window;
      const scale = this.scale;
      const startBase = 2 * this.hop;
      for (let ch = 0; ch < 2; ch++) {
        const chSlice = stereoMix.subarray(ch * L, (ch + 1) * L);
        reflectPad1D(chSlice, this.pad, this.right, this.pad1);
        reflectPad1D(this.pad1, this.nfft >> 1, this.nfft >> 1, this.pad2);
        const rePlane = (ch * 2) * F * T;
        const imPlane = (ch * 2 + 1) * F * T;
        for (let t = 0; t < T; t++) {
          const pos = startBase + t * this.hop;
          for (let i = 0; i < this.nfft; i++) {
            this.frameBuf[i] = this.pad2[pos + i] * w[i];
          }
          this.rfft.forward(this.frameBuf, this.specRe, this.specIm);
          for (let f = 0; f < F; f++) {
            const idx = f * T + t;
            out[rePlane + idx] = this.specRe[f] * scale;
            out[imPlane + idx] = this.specIm[f] * scale;
          }
        }
      }
      return out;
    }

    // specOut: Float32Array of shape [6, 4, 2048, 336] -> returns Float32Array of shape [6, 2, length]
    inverse(specOut) {
      const F = this.freqBins;
      const T = this.frames;
      const L = this.length;
      const out = new Float32Array(6 * 2 * L);
      const w = this.window;
      const iscale = this.iscale;
      const invEnv = this.invEnv;
      const offset = this.offset;
      const planeStride = F * T;
      for (let stem = 0; stem < 6; stem++) {
        for (let ch = 0; ch < 2; ch++) {
          this.olaBuf.fill(0);
          const rePlane = (stem * 4 + ch * 2) * planeStride;
          const imPlane = (stem * 4 + ch * 2 + 1) * planeStride;
          for (let t = 0; t < T; t++) {
            for (let f = 0; f < F; f++) {
              const idx = f * T + t;
              this.specRe[f] = specOut[rePlane + idx];
              this.specIm[f] = specOut[imPlane + idx];
            }
            this.specRe[F] = 0;
            this.specIm[F] = 0;
            this.rfft.inverse(this.specRe, this.specIm, this.frameBuf);
            const base = (t + 2) * this.hop;
            for (let i = 0; i < this.nfft; i++) {
              this.olaBuf[base + i] += this.frameBuf[i] * iscale * w[i];
            }
          }
          const dstOff = (stem * 2 + ch) * L;
          for (let i = 0; i < L; i++) {
            out[dstOff + i] = this.olaBuf[offset + i] * invEnv[i];
          }
        }
      }
      return out;
    }
  }

  class MdxSpectrogram {
    constructor(nfft = 6144, hop = 1024, total = HD_TOTAL_SAMPLES) {
      this.nfft = nfft;
      this.hop = hop;
      this.total = total;
      this.frames = 256;
      this.freqBins = 3072;
      this.padEdge = nfft >> 1; // 3072
      this.window = new Float32Array(nfft);
      let winSum = 0;
      for (let i = 0; i < nfft; i++) {
        const v = 0.5 * (1 - Math.cos((2 * Math.PI * i) / nfft));
        this.window[i] = v;
        winSum += v;
      }
      this.winSum = winSum;
      const fullLen = total + nfft;
      const env = new Float32Array(fullLen);
      for (let t = 0; t < this.frames; t++) {
        const base = t * hop;
        for (let i = 0; i < nfft; i++) {
          const w = this.window[i];
          env[base + i] += w * w;
        }
      }
      this.invEnv = new Float32Array(fullLen);
      for (let i = 0; i < fullLen; i++) {
        this.invEnv[i] = env[i] > 1e-10 ? 1 / env[i] : 0;
      }
      this.rfft = new RealFFT6144();
      this.padded = new Float32Array(fullLen);
      this.frameBuf = new Float32Array(nfft);
      this.specRe = new Float32Array(this.freqBins + 1);
      this.specIm = new Float32Array(this.freqBins + 1);
      this.olaBuf = new Float32Array(fullLen);
    }

    // stereoLeft, stereoRight: Float32Array of length audioLen <= total
    // returns Float32Array of shape [1, 4, 3072, 256] matching hd_engine.py's signal.stft * win.sum()
    forward(left, right) {
      const F = this.freqBins;
      const T = this.frames;
      const out = new Float32Array(4 * F * T);
      const w = this.window;
      const channels = [left, right];
      for (let ch = 0; ch < 2; ch++) {
        this.padded.fill(0);
        const src = channels[ch];
        const copyLen = Math.min(src.length, this.total);
        this.padded.set(src.subarray(0, copyLen), this.padEdge);
        const rePlane = (ch * 2) * F * T;
        const imPlane = (ch * 2 + 1) * F * T;
        for (let t = 0; t < T; t++) {
          const pos = t * this.hop;
          for (let i = 0; i < this.nfft; i++) {
            this.frameBuf[i] = this.padded[pos + i] * w[i];
          }
          this.rfft.forward(this.frameBuf, this.specRe, this.specIm);
          // scipy.signal.stft divides by win.sum(), then hd_engine multiplies by win.sum() -> raw unscaled windowed RFFT!
          for (let f = 0; f < F; f++) {
            const idx = f * T + t;
            out[rePlane + idx] = this.specRe[f];
            out[imPlane + idx] = this.specIm[f];
          }
        }
      }
      return out;
    }

    // modelOut: Float32Array [1, 4, 3072, 256] -> returns [accLeft, accRight] of length audioLen
    inverse(modelOut, audioLen) {
      const F = this.freqBins;
      const T = this.frames;
      const w = this.window;
      const invEnv = this.invEnv;
      const outChannels = [new Float32Array(audioLen), new Float32Array(audioLen)];
      const planeStride = F * T;
      for (let ch = 0; ch < 2; ch++) {
        this.olaBuf.fill(0);
        const rePlane = (ch * 2) * planeStride;
        const imPlane = (ch * 2 + 1) * planeStride;
        for (let t = 0; t < T; t++) {
          for (let f = 0; f < F; f++) {
            const idx = f * T + t;
            this.specRe[f] = modelOut[rePlane + idx];
            this.specIm[f] = modelOut[imPlane + idx];
          }
          this.specRe[F] = 0;
          this.specIm[F] = 0;
          this.rfft.inverse(this.specRe, this.specIm, this.frameBuf);
          const base = t * this.hop;
          for (let i = 0; i < this.nfft; i++) {
            this.olaBuf[base + i] += this.frameBuf[i] * w[i];
          }
        }
        const dst = outChannels[ch];
        for (let i = 0; i < audioLen; i++) {
          dst[i] = this.olaBuf[this.padEdge + i] * invEnv[this.padEdge + i];
        }
      }
      return outChannels;
    }
  }

  function makeSelfTestSignal(samples = MODEL_SAMPLES) {
    const out = new Float32Array(2 * samples);
    for (let i = 0; i < samples; i++) {
      const t = i / 44100;
      const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);
      out[i] = (0.10 * Math.sin(2 * Math.PI * 110 * t)
        + 0.08 * Math.sin(2 * Math.PI * 440 * t)
        + 0.06 * Math.sin(2 * Math.PI * 1320 * t)) * env;
      out[samples + i] = (0.10 * Math.sin(2 * Math.PI * 110 * t + 0.3)
        + 0.08 * Math.sin(2 * Math.PI * 554.37 * t)
        + 0.06 * Math.sin(2 * Math.PI * 1760 * t)) * env;
    }
    return out;
  }

  // testMix: Float32Array [2 * samples], stems: Float32Array [6 * 2 * samples]
  function verifyStemsOutput(testMix, stems, samples = MODEL_SAMPLES) {
    if (!(stems instanceof Float32Array) || stems.length !== 6 * 2 * samples) {
      return { ok: false, reason: 'unexpected stem buffer length' };
    }
    let inPeak = 0, outPeak = 0, inSq = 0;
    for (let i = 0; i < 2 * samples; i++) {
      const v = Math.abs(testMix[i]);
      if (v > inPeak) inPeak = v;
      inSq += testMix[i] * testMix[i];
    }
    for (let i = 0; i < stems.length; i++) {
      const v = stems[i];
      if (!Number.isFinite(v)) return { ok: false, reason: 'non-finite values in output' };
      const av = Math.abs(v);
      if (av > outPeak) outPeak = av;
    }
    if (inPeak <= 1e-6) return { ok: true, reason: 'ok' };
    const peakRatio = outPeak / inPeak;
    if (peakRatio < 0.10 || peakRatio > 3.0) {
      return { ok: false, reason: `peak ratio out of bounds (${peakRatio.toFixed(2)})` };
    }
    let reconSq = 0;
    const stemStride = 2 * samples;
    for (let i = 0; i < stemStride; i++) {
      let sum = 0;
      for (let s = 0; s < 6; s++) sum += stems[s * stemStride + i];
      const diff = sum - testMix[i];
      reconSq += diff * diff;
    }
    const reconRel = Math.sqrt(reconSq / stemStride) / (Math.sqrt(inSq / stemStride) + 1e-8);
    if (reconRel > 0.40) {
      return { ok: false, reason: `mixture reconstruction error too high (${reconRel.toFixed(3)})` };
    }
    return { ok: true, reason: `ok (peak_ratio=${peakRatio.toFixed(2)}, recon_rel=${reconRel.toFixed(3)})` };
  }

  function crossfadePlanar(prevTail, chunk, channels, chunkLen, fadeSamples) {
    if (!prevTail || fadeSamples <= 0) return chunk;
    const n = Math.min(fadeSamples, chunkLen);
    for (let c = 0; c < channels; c++) {
      const cOff = c * chunkLen;
      const pOff = c * fadeSamples;
      for (let i = 0; i < n; i++) {
        const alpha = 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
        chunk[cOff + i] = prevTail[pOff + i] * (1 - alpha) + chunk[cOff + i] * alpha;
      }
    }
    return chunk;
  }

  return {
    MODEL_SAMPLES,
    HD_WINDOW_SAMPLES,
    HD_TOTAL_SAMPLES,
    STEM_ORDER,
    Radix2FFT,
    RealFFT,
    RealFFT6144,
    DemucsSpectrogram,
    MdxSpectrogram,
    makeSelfTestSignal,
    verifyStemsOutput,
    crossfadePlanar,
  };
});
