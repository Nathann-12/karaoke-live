const packetFrames = 512;
const packetMask = packetFrames - 1;
const maxRingFrames = 1048576;
const headerBytes = 4;
const inputHeaderBytes = 8;

class LiveMixer extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.frame = 0;
    this.minDepartureFrame = 0;
    this.stemCount = processorOptions.mode === "six" ? 6 : 4;
    const defaultDelay = processorOptions.mode === "six" ? 617400 : processorOptions.mode === "hd" ? 110250 : 3840;
    const requestedDelay = Number(processorOptions.delayFrames);
    this.delayFrames = Number.isFinite(requestedDelay) && requestedDelay >= 3840 && requestedDelay < maxRingFrames - packetFrames
      ? Math.round(requestedDelay)
      : defaultDelay;
    // Right-size power-of-2 ring buffer per mode (Fast: 16K = 0.7 MB vs 46 MB; HD: 256K = 11.5 MB vs 46 MB)
    let ring = 16384;
    while (ring < this.delayFrames + 4096 && ring < maxRingFrames) ring <<= 1;
    this.ringFrames = ring;
    this.ringMask = ring - 1;
    this.pending = this.makePacket();
    this.dry = [new Float32Array(ring), new Float32Array(ring)];
    this.stems = Array.from({ length: this.stemCount * 2 }, () => new Float32Array(ring));
    this.timestamps = new Int32Array(ring).fill(-1);
    this.mix = processorOptions.mix;
    this.gains = this.mix.slice();
    this.blend = 0;
    this.correctionLeft = 0;
    this.correctionRight = 0;
    this.paused = false;
    this.pauseGain = 1;
    this.lastOutLeft = 0;
    this.lastOutRight = 0;
    this.playing = false;
    this.cacheMode = false;
    this.cacheSamplePos = 0; // sample index inside TimelineCache timeline
    this.cacheEndSample = 0;
    this.cacheSlots = new Map(); // slotIndex -> { dry: Float32Array, stems: Float32Array }
    this.cacheRequestedUpTo = 0;
    this.cacheKeyAudio = new Float32Array(packetFrames);
    this.cacheKeyFill = 0;
    this.stats = { frames: 0, processed: 0, inputPower: 0, outputPower: 0, change: 0 };
    this.port.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) this.receive(data);
      else if (data.mix) this.mix = data.mix;
      else if (data.type === "transport") this.handleTransport(data);
      else if (data.type === "cache-enter") this.enterCache(data);
      else if (data.type === "cache-packet") this.receiveCachePacket(data.buffer);
      else if (data.type === "cache-sync") this.syncCache(data.samplePos);
      else if (data.type === "cache-exit") this.exitCache(!!data.holdPaused);
    };
  }

  enterCache({ startSlot, endSlot, paused }) {
    this.cacheKeyFill = 0;
    this.cacheMode = true;
    this.paused = !!paused;
    this.cacheSlots.clear();
    this.cacheSamplePos = startSlot * packetFrames;
    this.cacheEndSample = (endSlot + 1) * packetFrames;
    this.cacheRequestedUpTo = startSlot + 60;
    this.correctionLeft = 0;
    this.correctionRight = 0;
    this.blend = 1;
    this.playing = true;
    this.pauseGain = 0;
  }

  receiveCachePacket(buffer) {
    if (!this.cacheMode || !(buffer instanceof ArrayBuffer)) return;
    const expected = headerBytes + (2 + this.stemCount * 2) * packetFrames * 4;
    if (buffer.byteLength !== expected) return;
    const slot = new DataView(buffer).getInt32(0, true);
    const dry = new Float32Array(buffer, headerBytes, 2 * packetFrames);
    const stems = new Float32Array(buffer, headerBytes + 2 * packetFrames * 4, this.stemCount * 2 * packetFrames);
    this.cacheSlots.set(slot, { dry, stems });
    // Prune slots more than 8 behind playback cursor
    const minKeep = Math.floor(this.cacheSamplePos / packetFrames) - 8;
    for (const key of this.cacheSlots.keys()) {
      if (key < minKeep) this.cacheSlots.delete(key);
    }
  }

  syncCache(targetSamplePos) {
    if (!this.cacheMode || !Number.isFinite(targetSamplePos)) return;
    const drift = Math.abs(targetSamplePos - this.cacheSamplePos);
    // Only snap when drift > 45 ms (2000 samples) to avoid micro-glitches
    if (drift > 2000) {
      this.cacheKeyFill = 0;
      this.cacheSamplePos = Math.max(0, Math.round(targetSamplePos));
      this.pauseGain = Math.min(this.pauseGain, 0.2);
      const curSlot = Math.floor(this.cacheSamplePos / packetFrames);
      if (!this.cacheSlots.has(curSlot) || curSlot + 40 > this.cacheRequestedUpTo || curSlot < this.cacheRequestedUpTo - 120) {
        this.cacheRequestedUpTo = curSlot + 60;
        this.port.postMessage({ type: "cache-need", fromSlot: curSlot });
      }
    }
  }

  exitCache(holdPaused) {
    if (!this.cacheMode) return;
    this.cacheMode = false;
    this.cacheSlots.clear();
    this.flush(holdPaused);
  }

  handleTransport(data) {
    if (data.action === "pause") {
      this.paused = true;
    } else if (data.action === "resume") {
      this.paused = false;
    } else if (data.action === "flush") {
      this.flush(!!data.seeking);
    }
  }

  flush(holdPaused) {
    this.cacheMode = false;
    this.cacheSlots.clear();
    this.paused = holdPaused;
    this.dry[0].fill(0);
    this.dry[1].fill(0);
    this.timestamps.fill(-1);
    this.correctionLeft = 0;
    this.correctionRight = 0;
    this.blend = 0;
    this.playing = false;
    this.stats = { frames: 0, processed: 0, inputPower: 0, outputPower: 0, change: 0 };
    // Jump frame forward by a packet-aligned discontinuity so the backend resets its window immediately.
    const aligned = Math.ceil(this.frame / packetFrames) * packetFrames;
    this.frame = aligned + packetFrames * 256;
    this.minDepartureFrame = this.frame;
    this.pending = this.makePacket();
  }

  makePacket() {
    const bytes = new ArrayBuffer(inputHeaderBytes + 2 * packetFrames * 4);
    const header = new DataView(bytes);
    header.setInt32(0, this.frame, true);
    return { bytes, header, audio: new Float32Array(bytes, inputHeaderBytes) };
  }

  receive(bytes) {
    if (bytes.byteLength !== headerBytes + this.stemCount * 2 * packetFrames * 4) return;
    const start = new DataView(bytes).getInt32(0, true);
    const stems = new Float32Array(bytes, headerBytes);
    const earliest = Math.max(this.minDepartureFrame, this.frame - this.delayFrames);
    const ringMask = this.ringMask;
    const chCount = this.stems.length;
    for (let sample = 0; sample < packetFrames; sample++) {
      const frame = start + sample;
      if (frame < earliest || frame >= this.frame) continue;
      const slot = frame & ringMask;
      for (let channel = 0; channel < chCount; channel++) {
        this.stems[channel][slot] = stems[channel * packetFrames + sample];
      }
      this.timestamps[slot] = frame;
    }
  }

  process([input], [output]) {
    if (!input?.length) return true;
    const [left, right = left] = input;
    if (this.paused) {
      // Fade out smoothly (~10ms) and freeze ring buffer pointers in place for instant resume.
      for (let sample = 0; sample < left.length; sample++) {
        this.pauseGain = Math.max(0, this.pauseGain - 0.0025);
        output[0][sample] = this.lastOutLeft * this.pauseGain;
        output[1][sample] = this.lastOutRight * this.pauseGain;
      }
      return true;
    }

    if (this.cacheMode) {
      for (let sample = 0; sample < left.length; sample++) {
        if (this.cacheSamplePos >= this.cacheEndSample) {
          this.port.postMessage({ type: "cache-exhausted" });
          this.exitCache(false);
          for (let k = sample; k < left.length; k++) { output[0][k] = 0; output[1][k] = 0; }
          return true;
        }
        const slot = Math.floor(this.cacheSamplePos / packetFrames);
        const off = this.cacheSamplePos - slot * packetFrames;
        const entry = this.cacheSlots.get(slot);
        this.pauseGain = Math.min(1, this.pauseGain + 0.0025);
        if (entry) {
          this.cacheKeyAudio[this.cacheKeyFill++] = 0.5 * (entry.dry[off] + entry.dry[packetFrames + off]);
          if (this.cacheKeyFill === packetFrames) {
            const samples = this.cacheKeyAudio;
            this.port.postMessage({ type: "cache-key-audio", samples }, [samples.buffer]);
            this.cacheKeyAudio = new Float32Array(packetFrames);
            this.cacheKeyFill = 0;
          }
          let corrL = 0, corrR = 0;
          for (let stem = 0; stem < this.stemCount; stem++) {
            this.gains[stem] += (this.mix[stem] - this.gains[stem]) * 0.005;
            const change = this.gains[stem] - 1;
            corrL += change * entry.stems[stem * 2 * packetFrames + off];
            corrR += change * entry.stems[(stem * 2 + 1) * packetFrames + off];
          }
          const mixL = Math.max(-1, Math.min(1, entry.dry[off] + corrL));
          const mixR = Math.max(-1, Math.min(1, entry.dry[packetFrames + off] + corrR));
          this.lastOutLeft = mixL;
          this.lastOutRight = mixR;
          output[0][sample] = mixL * this.pauseGain;
          output[1][sample] = mixR * this.pauseGain;
        } else {
          this.lastOutLeft *= 0.96;
          this.lastOutRight *= 0.96;
          output[0][sample] = this.lastOutLeft * this.pauseGain;
          output[1][sample] = this.lastOutRight * this.pauseGain;
        }
        this.cacheSamplePos++;
      }
      const curSlot = Math.floor(this.cacheSamplePos / packetFrames);
      if (curSlot + 40 >= this.cacheRequestedUpTo && this.cacheRequestedUpTo * packetFrames < this.cacheEndSample) {
        const nextFrom = Math.max(curSlot, this.cacheRequestedUpTo);
        this.cacheRequestedUpTo = nextFrom + 60;
        this.port.postMessage({ type: "cache-need", fromSlot: nextFrom });
      }
      return true;
    }

    let missed = false;
    const ringMask = this.ringMask;
    const dry0 = this.dry[0], dry1 = this.dry[1];
    const stems = this.stems;
    const timestamps = this.timestamps;
    const gains = this.gains;
    const mix = this.mix;
    const stemCount = this.stemCount;
    const out0 = output[0], out1 = output[1];
    for (let sample = 0; sample < left.length; sample++) {
      const inputSlot = this.frame & ringMask;
      const inL = left[sample];
      const inR = right[sample];
      dry0[inputSlot] = inL;
      dry1[inputSlot] = inR;
      const packetSlot = this.frame & packetMask;
      this.pending.audio[packetSlot] = inL;
      this.pending.audio[packetFrames + packetSlot] = inR;

      this.pauseGain = Math.min(1, this.pauseGain + 0.0025);
      const departure = this.frame - this.delayFrames;
      if (departure >= this.minDepartureFrame) {
        const slot = departure & ringMask;
        const hasStems = timestamps[slot] === departure;
        if (hasStems && !this.playing) {
          this.playing = true;
          this.port.postMessage({ type: "playing" });
        }
        if (!hasStems && this.playing) missed = true;
        const blend = this.blend + ((hasStems ? 1 : 0) - this.blend) * 0.015;
        this.blend = blend;
        let correctionLeft = 0;
        let correctionRight = 0;
        for (let stem = 0; stem < stemCount; stem++) {
          const target = mix[stem];
          let g = gains[stem];
          if (g !== target) {
            g += (target - g) * 0.005;
            if (Math.abs(target - g) < 1e-6) g = target;
            gains[stem] = g;
          }
          if (hasStems && g !== 1) {
            const change = (g - 1) * blend;
            correctionLeft += change * stems[stem * 2][slot];
            correctionRight += change * stems[stem * 2 + 1][slot];
          }
        }
        this.correctionLeft = hasStems ? correctionLeft : this.correctionLeft * 0.96;
        this.correctionRight = hasStems ? correctionRight : this.correctionRight * 0.96;
        const dL = dry0[slot], dR = dry1[slot];
        const mixLeft = Math.max(-1, Math.min(1, dL + this.correctionLeft));
        const mixRight = Math.max(-1, Math.min(1, dR + this.correctionRight));
        this.lastOutLeft = mixLeft;
        this.lastOutRight = mixRight;
        const oL = mixLeft * this.pauseGain;
        const oR = mixRight * this.pauseGain;
        out0[sample] = oL;
        out1[sample] = oR;
        this.stats.frames++;
        if (hasStems) this.stats.processed++;
        this.stats.inputPower += dL * dL + dR * dR;
        this.stats.outputPower += oL * oL + oR * oR;
        this.stats.change += this.correctionLeft * this.correctionLeft + this.correctionRight * this.correctionRight;
      } else {
        this.lastOutLeft = 0;
        this.lastOutRight = 0;
        out0[sample] = 0;
        out1[sample] = 0;
      }
      this.frame++;
      if (packetSlot + 1 === packetFrames) {
        const [drums, bass, vocals, other] = gains;
        const needsAllStems = other < 0.999 || mix[3] < 1 ||
          (stemCount > 4 && (gains[4] < 0.999 || mix[4] < 1 || gains[5] < 0.999 || mix[5] < 1));
        const mask = needsAllStems ? 7 :
          ((drums < 0.999 || mix[0] < 1) ? 1 : 0) |
          ((bass < 0.999 || mix[1] < 1) ? 2 : 0) |
          ((vocals < 0.999 || mix[2] < 1) ? 4 : 0);
        this.pending.header.setUint32(4, mask, true);
        this.port.postMessage(this.pending.bytes, [this.pending.bytes]);
        this.pending = this.makePacket();
      }
    }
    if (missed) this.port.postMessage({ type: "missed" });
    if (this.stats.frames >= 22050) {
      const { frames, processed, inputPower, outputPower, change } = this.stats;
      this.port.postMessage({
        type: "audio",
        signal: inputPower / (2 * frames) > 1e-7,
        coverage: processed / frames,
        inputPower: inputPower / (2 * frames),
        outputPower: outputPower / (2 * frames),
        change: change / (2 * frames),
      });
      this.stats = { frames: 0, processed: 0, inputPower: 0, outputPower: 0, change: 0 };
    }
    return true;
  }
}

registerProcessor("karaoke-live-mixer", LiveMixer);
