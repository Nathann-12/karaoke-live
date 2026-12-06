// Bounded in-RAM Timeline Cache for 0 ms instant rewind on already-separated YouTube segments.
// Stores Int16 stereo dry + stem packets keyed by quantized media-time slot (512 samples = 11.61 ms).
// 100% tabCapture-based (zero external downloading).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TimelineCache = api.TimelineCache;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const PACKET_FRAMES = 512;
  const SAMPLE_RATE = 44100;

  function floatToInt16(src, dst) {
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      dst[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
    }
    return dst;
  }

  function int16ToFloat(src, dst) {
    const inv = 1 / 32767;
    for (let i = 0; i < src.length; i++) dst[i] = src[i] * inv;
    return dst;
  }

  class TimelineCache {
    constructor(mode = 'hd', maxSeconds = null) {
      this.mode = mode;
      this.stemCount = mode === 'six' ? 6 : 4;
      this.compactHd = mode === 'hd'; // HD only uses vocal stem (index 2 -> 2 channels)
      const defaultSecs = mode === 'six' ? 180 : 240;
      this.maxSlots = Math.round(((maxSeconds || defaultSecs) * SAMPLE_RATE) / PACKET_FRAMES);
      this.videoId = null;
      this.slots = new Map(); // slotIndex -> { dry: Int16Array(1024), stems: Int16Array(...) }
    }

    setVideo(videoId) {
      if (videoId && this.videoId !== videoId) {
        this.videoId = videoId;
        this.slots.clear();
      }
    }

    clear() {
      this.slots.clear();
    }

    static timeToSlot(sec) {
      return Math.max(0, Math.round((sec * SAMPLE_RATE) / PACKET_FRAMES));
    }

    static slotToTime(slot) {
      return (slot * PACKET_FRAMES) / SAMPLE_RATE;
    }

    // dryFloats: Float32Array(2 * 512), stemFloats: Float32Array(stemCount * 2 * 512)
    record(videoId, slot, dryFloats, stemFloats) {
      if (!videoId || slot < 0 || !Number.isFinite(slot)) return;
      if (this.videoId !== videoId) {
        this.videoId = videoId;
        this.slots.clear();
      }
      const dry = floatToInt16(dryFloats, new Int16Array(2 * PACKET_FRAMES));
      let stems;
      if (this.compactHd) {
        // Store only vocal stem channels 4 & 5 (index 2)
        stems = floatToInt16(stemFloats.subarray(4 * PACKET_FRAMES, 6 * PACKET_FRAMES), new Int16Array(2 * PACKET_FRAMES));
      } else {
        stems = floatToInt16(stemFloats, new Int16Array(this.stemCount * 2 * PACKET_FRAMES));
      }
      if (this.slots.has(slot)) this.slots.delete(slot);
      this.slots.set(slot, { dry, stems });
      while (this.slots.size > this.maxSlots) {
        const oldest = this.slots.keys().next().value;
        this.slots.delete(oldest);
      }
    }

    // Check if there is at least `minLeadSec` of contiguous cached audio starting at `targetTimeSec`
    // (allowing up to 2 missing slots tolerance).
    getCoverage(videoId, targetTimeSec, minLeadSec = 1.5) {
      if (!videoId || videoId !== this.videoId || this.slots.size === 0) {
        return { hit: false, startSlot: 0, endSlot: 0, cachedEndSec: 0 };
      }
      const startSlot = TimelineCache.timeToSlot(targetTimeSec);
      const minSlots = Math.ceil((minLeadSec * SAMPLE_RATE) / PACKET_FRAMES);
      // Require startSlot (or within +-2 slots) to exist
      let cursor = -1;
      for (let d = 0; d <= 2; d++) {
        if (this.slots.has(startSlot + d)) { cursor = startSlot + d; break; }
        if (d > 0 && this.slots.has(startSlot - d)) { cursor = startSlot - d; break; }
      }
      if (cursor === -1) return { hit: false, startSlot, endSlot: startSlot, cachedEndSec: targetTimeSec };

      let endSlot = cursor;
      let gap = 0;
      while (gap <= 2) {
        if (this.slots.has(endSlot + 1)) {
          endSlot++;
          gap = 0;
        } else {
          gap++;
          if (gap <= 2 && this.slots.has(endSlot + 1 + gap)) {
            endSlot += 1 + gap;
            gap = 0;
          } else {
            break;
          }
        }
      }
      const contiguous = endSlot - cursor + 1;
      return {
        hit: contiguous >= minSlots,
        startSlot: cursor,
        endSlot,
        cachedEndSec: TimelineCache.slotToTime(endSlot + 1),
        cachedSeconds: Math.round((this.slots.size * PACKET_FRAMES * 10) / SAMPLE_RATE) / 10,
      };
    }

    // Build transferable ArrayBuffer for LiveMixer cache playback:
    // header: [int32 slot] + Float32 dry (2*512) + Float32 stems (stemCount*2*512)
    packSlotPacket(slot) {
      const entry = this.slots.get(slot);
      if (!entry) return null;
      const stemFloatsLen = this.stemCount * 2 * PACKET_FRAMES;
      const buf = new ArrayBuffer(4 + (2 * PACKET_FRAMES + stemFloatsLen) * 4);
      new DataView(buf).setInt32(0, slot, true);
      const dryOut = new Float32Array(buf, 4, 2 * PACKET_FRAMES);
      int16ToFloat(entry.dry, dryOut);
      const stemsOut = new Float32Array(buf, 4 + 2 * PACKET_FRAMES * 4, stemFloatsLen);
      if (this.compactHd) {
        int16ToFloat(entry.stems, stemsOut.subarray(4 * PACKET_FRAMES, 6 * PACKET_FRAMES));
      } else {
        int16ToFloat(entry.stems, stemsOut);
      }
      return buf;
    }

    stats() {
      return {
        videoId: this.videoId,
        slots: this.slots.size,
        seconds: Math.round((this.slots.size * PACKET_FRAMES * 10) / SAMPLE_RATE) / 10,
      };
    }
  }

  return { TimelineCache, PACKET_FRAMES, SAMPLE_RATE };
});
