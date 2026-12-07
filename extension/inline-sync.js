// Executed in the user's selected YouTube tab. Frames stay in this page's memory.
(() => {
  if (globalThis.__karaokeInlineSync) return;

  const STORAGE_KEY = 'karaoke_inline_sync_offset_ms_v2';
  // Net capture-to-display offset: tabCapture (~45ms) minus canvas DWM scanout (~35ms) ≈ +10ms (puts eyes/ears in ITU 0..+45ms sweet spot).
  const DEFAULT_CAPTURE_LATENCY_MS = 10;
  const PRESENT_LEAD_MS = 16;
  const OFFSET_MIN_MS = -3000;
  const OFFSET_MAX_MS = 3000;
  const STEP_MS = 50;
  const LARGE_STEP_MS = 200;
  const TARGET_FRAME_INTERVAL_MS = 25; // keeps 24/25/30 fps full-rate without VSync jitter drops, halves 60 fps to 30 fps
  const REDUCED_FRAME_INTERVAL_MS = 60;
  const DECODE_LOOKAHEAD_MS = 280;
  const RETAIN_EXTRA_MS = 3500;
  const STALE_JUMP_MS = 1800;

  let state;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function offsetKey(mode) {
    return STORAGE_KEY + (mode === 'six' ? ':six' : ':hd');
  }

  function loadSavedOffset(mode) {
    try {
      const raw = globalThis.localStorage?.getItem(offsetKey(mode));
      if (raw == null) return 0;
      const n = Number(raw);
      return Number.isFinite(n) ? clamp(Math.round(n / STEP_MS) * STEP_MS, OFFSET_MIN_MS, OFFSET_MAX_MS) : 0;
    } catch {
      return 0;
    }
  }

  function saveOffset(mode, ms) {
    try {
      globalThis.localStorage?.setItem(offsetKey(mode), String(Math.round(ms)));
    } catch {}
  }

  function computeEffectiveDelay(baseDelayMs, audioLatencyMs, captureLatencyMs, userOffsetMs) {
    return Math.max(200, Math.round(baseDelayMs + (audioLatencyMs || 0) + (captureLatencyMs || 0) + (userOffsetMs || 0)));
  }

  function slewAudioLatency(appliedMs, targetMs, elapsedMs) {
    // Keep frame selection moving forwards while correcting the audio delay.
    const step = clamp(elapsedMs, 0, 250) * 0.12;
    return appliedMs + clamp(targetMs - appliedMs, -step, step);
  }

  function findKeyframeIndex(queue, targetTsMs) {
    let best = -1;
    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      if (item.tsMs > targetTsMs) break;
      if (item.keyFrame) best = i;
    }
    if (best !== -1) return best;
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].keyFrame) return i;
    }
    return 0;
  }

  function lookupCaption(captionQueue, tsMs) {
    let text = '';
    for (let i = 0; i < captionQueue.length; i++) {
      if (captionQueue[i].tsMs <= tsMs + 250) text = captionQueue[i].words;
      else break;
    }
    return text;
  }

  function pruneCaptionQueue(captionQueue, cutoffTsMs) {
    while (captionQueue.length > 1 && captionQueue[1].tsMs < cutoffTsMs) {
      captionQueue.shift();
    }
  }

  function pruneEncodedQueue(queue, feedIdx, cutoffTsMs) {
    let drop = 0;
    while (drop < feedIdx && drop < queue.length && queue[drop].tsMs < cutoffTsMs) {
      drop++;
    }
    if (drop > 0) {
      queue.splice(0, drop);
      feedIdx -= drop;
    }
    return feedIdx;
  }

  function metrics(event, extra = {}) {
    try { chrome.runtime.sendMessage?.({ target: 'audio', type: 'video-metrics', event, ...extra })?.catch(() => {}); } catch {}
  }

  function sendTransport(action, seeking = false, keepKey = false) {
    try { chrome.runtime.sendMessage?.({ target: 'audio', type: 'transport', action, seeking, keepKey })?.catch(() => {}); } catch {}
  }

  function isAdPlaying() {
    const p = document.querySelector('#movie_player');
    return !!(p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')));
  }

  function getVideoId() {
    try {
      const u = new URL(location.href);
      return u.searchParams.get('v') || u.pathname || 'page';
    } catch {
      return 'page';
    }
  }

  function sendMediaClock(video) {
    if (!video || !Number.isFinite(video.currentTime) || isAdPlaying()) return;
    try {
      chrome.runtime.sendMessage?.({
        target: 'audio',
        type: 'media-clock',
        videoId: getVideoId(),
        mediaTimeSec: video.currentTime,
        playbackRate: video.playbackRate || 1,
      })?.catch(() => {});
    } catch {}
  }

  function sendCacheSync(video) {
    if (!video || !Number.isFinite(video.currentTime) || isAdPlaying()) return;
    try {
      chrome.runtime.sendMessage?.({
        target: 'audio',
        type: 'cache-sync',
        mediaTimeSec: video.currentTime,
        measuredAtMs: performance.timeOrigin + performance.now(),
      })?.catch(() => {});
    } catch {}
  }

  async function checkSeekCache(video) {
    if (!video || !Number.isFinite(video.currentTime) || video.playbackRate !== 1 || isAdPlaying()) return { cached: false };
    try {
      const res = await chrome.runtime.sendMessage?.({
        target: 'audio',
        type: 'seek-check',
        videoId: getVideoId(),
        targetTimeSec: video.currentTime,
        paused: !!video.paused,
      });
      return res && res.cached ? res : { cached: false };
    } catch {
      return { cached: false };
    }
  }

  function readYouTubeCaption(player, cache) {
    let container = cache?.captionContainer;
    if (!container || !container.isConnected) {
      container = player.querySelector('.ytp-caption-window-container');
      if (cache) cache.captionContainer = container;
    }
    if (!container || !container.childElementCount) return '';
    const segs = container.querySelectorAll('.ytp-caption-segment');
    if (!segs.length) return '';
    let out = '';
    for (let i = 0; i < segs.length; i++) {
      if (i > 0) out += ' ';
      out += segs[i].textContent || '';
    }
    return out.trim();
  }

  function fitEvenDimensions(vw, vh, maxW, maxH) {
    const scale = Math.min(1, maxW / vw, maxH / vh);
    const w = Math.max(2, Math.round(vw * scale) & ~1);
    const h = Math.max(2, Math.round(vh * scale) & ~1);
    return [w, h];
  }

  async function probeWebCodecsConfig(width, height) {
    if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined' || typeof VideoFrame === 'undefined') {
      return null;
    }
    // Prefer hardware H.264 (Quick Sync / NVENC / VCN) so video sync stays off the CPU and 3D GPU queues.
    const candidates = [
      { codec: 'avc1.42001f', bitrate: 1_600_000, avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' },
      { codec: 'vp8', bitrate: 1_600_000 },
      { codec: 'avc1.42001f', bitrate: 1_600_000, avc: { format: 'annexb' } },
      { codec: 'vp09.00.10.08', bitrate: 1_400_000 },
    ];
    for (const c of candidates) {
      const cfg = {
        codec: c.codec,
        width,
        height,
        bitrate: c.bitrate,
        framerate: 30,
        latencyMode: 'realtime',
        ...(c.avc ? { avc: c.avc } : {}),
        ...(c.hardwareAcceleration ? { hardwareAcceleration: c.hardwareAcceleration } : {}),
      };
      const decCfg = {
        codec: c.codec,
        optimizeForLatency: true,
        ...(c.hardwareAcceleration ? { hardwareAcceleration: c.hardwareAcceleration } : {}),
      };
      try {
        const [encSup, decSup] = await Promise.all([
          VideoEncoder.isConfigSupported(cfg),
          VideoDecoder.isConfigSupported(decCfg),
        ]);
        if (encSup?.supported && decSup?.supported) return cfg;
      } catch {}
    }
    return null;
  }

  function stop(resumeAudio = true) {
    if (!state) return;
    const old = state;
    state = undefined;
    old.stopped = true;
    if (old.rafId) cancelAnimationFrame(old.rafId);
    if (old.rvfcId != null && typeof old.video?.cancelVideoFrameCallback === 'function') {
      try { old.video.cancelVideoFrameCallback(old.rvfcId); } catch {}
    }
    if (old.fallbackTimer) clearInterval(old.fallbackTimer);
    if (old.clockTimer) clearInterval(old.clockTimer);
    if (old.seekResumeTimer) clearTimeout(old.seekResumeTimer);
    for (const [target, ev, fn] of old.listeners) {
      target.removeEventListener(ev, fn);
    }
    if (resumeAudio) sendTransport('resume');
    try { old.engine?.close(); } catch {}
    old.player?.classList.remove('karaoke-inline-active', 'karaoke-cache-native');
    old.layer?.remove();
    old.style?.remove();
    if (!old.transportOnly) metrics('video_stopped');
  }

  function createWebCodecsEngine(current, width, height, codecConfig) {
    const encodedQueue = [];
    const decodedQueue = [];
    const captionQueue = [];
    const captureCanvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    const captureCtx = captureCanvas.getContext('2d', { alpha: false });

    let feedIdx = 0;
    let decoderHasKey = false;
    let encodedCount = 0;
    let lastCaptureMs = -1e9;
    let forceKeyFrame = true;
    let epoch = 0;
    let closed = false;
    let failed = false;

    const decoderConfig = {
      codec: codecConfig.codec,
      optimizeForLatency: true,
      ...(codecConfig.hardwareAcceleration ? { hardwareAcceleration: codecConfig.hardwareAcceleration } : {}),
    };

    const decoder = new VideoDecoder({
      output: (frame) => {
        if (closed) { frame.close(); return; }
        decodedQueue.push({ tsMs: frame.timestamp / 1000, frame, epoch });
      },
      error: (err) => {
        if (closed) return;
        failed = true;
        current.onEngineError('WebCodecs decoder error: ' + err.message);
      },
    });
    decoder.configure(decoderConfig);

    const encoder = new VideoEncoder({
      output: (chunk) => {
        if (closed) return;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        encodedQueue.push({
          tsMs: chunk.timestamp / 1000,
          keyFrame: chunk.type === 'key',
          type: chunk.type,
          data,
        });
      },
      error: (err) => {
        if (closed) return;
        failed = true;
        current.onEngineError('WebCodecs encoder error: ' + err.message);
      },
    });
    encoder.configure(codecConfig);

    function flushDecoded() {
      while (decodedQueue.length) decodedQueue.shift().frame.close();
    }

    function seekDecoderTo(targetTsMs) {
      if (closed || failed || !encodedQueue.length) return;
      flushDecoded();
      try {
        decoder.reset();
        decoder.configure(decoderConfig);
      } catch (err) {
        failed = true;
        current.onEngineError('WebCodecs decoder reset failed: ' + (err?.message || err));
        return;
      }
      feedIdx = findKeyframeIndex(encodedQueue, targetTsMs);
      decoderHasKey = false;
    }
    let consecutiveDecodeErrors = 0;

    return {
      mode: 'webcodecs',
      codec: codecConfig.codec,
      hardwareAcceleration: codecConfig.hardwareAcceleration || 'no-preference',
      width,
      height,
      capture(video, tsMs, words) {
        if (closed || failed || !video.videoWidth || !video.videoHeight) return;
        const gap = tsMs - lastCaptureMs;
        if (gap < TARGET_FRAME_INTERVAL_MS) return;
        if (encoder.state !== 'configured' || encoder.encodeQueueSize >= 8) return;
        if (gap > 500) forceKeyFrame = true;
        lastCaptureMs = tsMs;

        captureCtx.drawImage(video, 0, 0, width, height);
        const vf = new VideoFrame(captureCanvas, { timestamp: Math.round(tsMs * 1000) });
        const keyFrame = forceKeyFrame || (encodedCount % 15 === 0);
        forceKeyFrame = false;
        try {
          encoder.encode(vf, { keyFrame });
          encodedCount++;
          if (!captionQueue.length || captionQueue[captionQueue.length - 1].words !== words) {
            captionQueue.push({ tsMs, words });
          }
        } catch (err) {
          failed = true;
          current.onEngineError('WebCodecs encode throw: ' + err.message);
        } finally {
          vf.close();
        }
      },
      requestKeyFrame() {
        forceKeyFrame = true;
      },
      reset() {
        if (closed) return;
        epoch++;
        flushDecoded();
        encodedQueue.length = 0;
        captionQueue.length = 0;
        feedIdx = 0;
        decoderHasKey = false;
        encodedCount = 0;
        lastCaptureMs = -1e9;
        forceKeyFrame = true;
        try {
          if (encoder.state !== 'closed') {
            encoder.reset();
            encoder.configure(codecConfig);
          }
        } catch {}
        try {
          if (decoder.state !== 'closed') {
            decoder.reset();
            decoder.configure(decoderConfig);
          }
        } catch {}
      },
      onDelayChanged(now, effectiveDelayMs) {
        seekDecoderTo(now - effectiveDelayMs);
      },
      present(now, effectiveDelayMs, canvas, ctx) {
        if (closed || failed) return null;
        const targetTsMs = now - effectiveDelayMs;

        // If tab was hidden or stalled far behind, jump cleanly to the latest keyframe instead of fast-forwarding.
        if (feedIdx < encodedQueue.length && encodedQueue[feedIdx].tsMs < targetTsMs - STALE_JUMP_MS) {
          seekDecoderTo(targetTsMs);
        }

        const decodeHorizon = targetTsMs + DECODE_LOOKAHEAD_MS;
        while (feedIdx < encodedQueue.length && encodedQueue[feedIdx].tsMs <= decodeHorizon) {
          const item = encodedQueue[feedIdx];
          if (!decoderHasKey) {
            if (!item.keyFrame) { feedIdx++; continue; }
            decoderHasKey = true;
          }
          if (decoder.state !== 'configured' || decoder.decodeQueueSize >= 12) break;
          try {
            decoder.decode(new EncodedVideoChunk({
              type: item.type,
              timestamp: Math.round(item.tsMs * 1000),
              data: item.data,
            }));
            consecutiveDecodeErrors = 0;
          } catch (err) {
            consecutiveDecodeErrors++;
            if (consecutiveDecodeErrors >= 3) {
              failed = true;
              current.onEngineError('WebCodecs decode throw: ' + (err?.message || err));
              break;
            }
            seekDecoderTo(targetTsMs);
            break;
          }
          feedIdx++;
        }

        // Retain enough history behind live display to support instant +delay adjustments without losing frames.
        const maxRetain = current.baseDelay + current.audioLatencyMs + current.captureLatencyMs + OFFSET_MAX_MS + RETAIN_EXTRA_MS;
        feedIdx = pruneEncodedQueue(encodedQueue, feedIdx, now - maxRetain);
        pruneCaptionQueue(captionQueue, now - maxRetain);

        let chosen = null;
        while (decodedQueue.length && decodedQueue[0].tsMs <= targetTsMs + PRESENT_LEAD_MS) {
          if (chosen) chosen.frame.close();
          chosen = decodedQueue.shift();
        }
        if (!chosen) return null;

        try {
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }
          ctx.drawImage(chosen.frame, 0, 0, width, height);
          return {
            tsMs: chosen.tsMs,
            words: lookupCaption(captionQueue, chosen.tsMs),
            queueLen: encodedQueue.length,
          };
        } finally {
          chosen.frame.close();
        }
      },
      queueLength() {
        return encodedQueue.length;
      },
      close() {
        if (closed) return;
        closed = true;
        flushDecoded();
        encodedQueue.length = 0;
        captionQueue.length = 0;
        try { encoder.close(); } catch {}
        try { decoder.close(); } catch {}
      },
    };
  }

  function createBitmapFallbackEngine(current, width, height) {
    const queue = [];
    let lastCaptureMs = -1e9;
    let busy = false;
    let closed = false;
    let generation = 0;

    return {
      mode: 'bitmap',
      width,
      height,
      capture(video, tsMs, words) {
        if (closed || busy || !video.videoWidth || tsMs - lastCaptureMs < 64) return;
        busy = true;
        lastCaptureMs = tsMs;
        const capturedGeneration = generation;
        createImageBitmap(video, { resizeWidth: width, resizeHeight: height, resizeQuality: 'low' })
          .then((bitmap) => {
            if (closed || capturedGeneration !== generation) { bitmap.close(); return; }
            queue.push({ tsMs, bitmap, words });
            const maxItems = Math.ceil((current.effectiveDelay() + 2000) / 60);
            while (queue.length > maxItems) queue.shift().bitmap.close();
          })
          .catch((err) => {
            if (!closed && capturedGeneration === generation) current.onEngineError('Bitmap capture error: ' + err.message);
          })
          .finally(() => { busy = false; });
      },
      requestKeyFrame() {},
      reset() {
        generation++;
        while (queue.length) queue.shift().bitmap.close();
        lastCaptureMs = -1e9;
      },
      onDelayChanged() {},
      present(now, effectiveDelayMs, canvas, ctx) {
        if (closed) return null;
        const targetTsMs = now - effectiveDelayMs;
        let chosen = null;
        while (queue.length && queue[0].tsMs <= targetTsMs + PRESENT_LEAD_MS) {
          if (chosen) chosen.bitmap.close();
          chosen = queue.shift();
        }
        if (!chosen) return null;
        try {
          if (canvas.width !== chosen.bitmap.width || canvas.height !== chosen.bitmap.height) {
            canvas.width = chosen.bitmap.width;
            canvas.height = chosen.bitmap.height;
          }
          ctx.drawImage(chosen.bitmap, 0, 0);
          return { tsMs: chosen.tsMs, words: chosen.words, queueLen: queue.length };
        } finally {
          chosen.bitmap.close();
        }
      },
      queueLength() {
        return queue.length;
      },
      close() {
        if (closed) return;
        closed = true;
        while (queue.length) queue.shift().bitmap.close();
      },
    };
  }

  function start(delay, options = {}) {
    const player = document.querySelector('#movie_player');
    const video = player?.querySelector('video');
    if (!player || !video) throw new Error('YouTube video player not found.');
    stop(false);

    const style = document.createElement('style');
    style.textContent = `
      .karaoke-inline-active .ytp-caption-window-container { visibility:hidden !important; }
      .karaoke-inline-active.karaoke-cache-native .ytp-caption-window-container { visibility:visible !important; }
      .karaoke-inline-layer { position:absolute; inset:0; z-index:49; pointer-events:none; background:#000; }
      .karaoke-inline-layer.karaoke-cache-hit { background:transparent; }
      .karaoke-inline-layer.karaoke-cache-hit canvas,
      .karaoke-inline-layer.karaoke-cache-hit .karaoke-inline-caption,
      .karaoke-inline-layer.karaoke-cache-hit .karaoke-inline-wait { display:none !important; }
      .karaoke-inline-layer canvas { width:100%; height:100%; object-fit:contain; display:block; }
      .karaoke-inline-layer [hidden] { display:none !important; }
      .karaoke-inline-caption { position:absolute; bottom:10%; left:5%; right:5%; text-align:center; color:white;
        font:600 clamp(16px,2.5vw,34px)/1.3 Arial,sans-serif; text-shadow:0 2px 4px #000; }
      .karaoke-inline-caption span { background:rgba(0,0,0,.78); padding:2px 6px; white-space:pre-wrap; }
      .karaoke-inline-wait { position:absolute; inset:0; display:grid; place-items:center; color:white;
        font:600 16px/1.5 "Leelawadee UI",Tahoma,Arial,sans-serif; background:rgba(0,0,0,.65); text-align:center; padding:16px; }
      .karaoke-inline-controls { position:absolute; top:12px; right:12px; pointer-events:auto; display:flex;
        gap:3px; align-items:center; background:#241c20; color:#fff5ee; border-radius:12px; padding:4px;
        box-shadow:0 5px 16px rgba(0,0,0,.46); font:12px/1.25 "Leelawadee UI","Segoe UI",Tahoma,Arial,sans-serif; }
      .karaoke-sync-status { display:inline-flex; align-items:center; gap:6px; margin:0 5px; white-space:nowrap; font-weight:650; }
      .karaoke-sync-status::before { content:""; flex:none; width:6px; height:6px; border-radius:50%; background:#b4e6af; }
      .karaoke-inline-controls[data-sync-state="waiting"] .karaoke-sync-status::before,
      .karaoke-inline-controls[data-sync-state="adjusting"] .karaoke-sync-status::before,
      .karaoke-inline-controls[data-sync-state="manual"] .karaoke-sync-status::before { background:#ffbe95; }
      .karaoke-inline-controls[data-sync-state="paused"] .karaoke-sync-status::before { background:#c6aeb8; }
      .karaoke-sync-adjust { display:flex; align-items:center; gap:2px; background:#33272d; border-radius:8px; }
      .karaoke-inline-controls button { background:transparent; color:#fff5ee; border:0; border-radius:7px;
        min-inline-size:30px; min-block-size:30px; padding:3px 5px; cursor:pointer; font:inherit; font-weight:650; }
      .karaoke-inline-controls button:hover { background:#4b383e; color:#ffbe95; }
      .karaoke-inline-controls button:focus-visible { outline:2px solid #ffbe95; outline-offset:1px; }
      .karaoke-inline-controls .karaoke-offset-btn { color:#ffbe95; font-variant-numeric:tabular-nums; white-space:nowrap; }
      @media (pointer:coarse) {
        .karaoke-inline-controls button { min-inline-size:40px; min-block-size:40px; }
      }
      @media (max-width:420px) {
        .karaoke-inline-controls { top:6px; right:6px; gap:2px; }
        .karaoke-sync-status { margin:0 3px; }
      }
    `;
    document.head.append(style);

    const layer = document.createElement('div');
    layer.className = 'karaoke-inline-layer';
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d', { alpha: false });
    const caption = document.createElement('div');
    caption.className = 'karaoke-inline-caption';
    const captionText = document.createElement('span');
    captionText.hidden = true;
    caption.append(captionText);
    const waiting = document.createElement('div');
    waiting.className = 'karaoke-inline-wait';
    waiting.textContent = 'Syncing video with audio…';

    const controls = document.createElement('div');
    controls.className = 'karaoke-inline-controls';
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', 'Video sync');
    const syncStatus = document.createElement('span');
    syncStatus.className = 'karaoke-sync-status';
    syncStatus.setAttribute('role', 'status');
    syncStatus.setAttribute('aria-atomic', 'true');
    const adjust = document.createElement('div');
    adjust.className = 'karaoke-sync-adjust';
    const earlier = document.createElement('button');
    earlier.textContent = '−';
    earlier.title = 'Show video 50 ms earlier (Shift: 200 ms)';
    const label = document.createElement('button');
    label.className = 'karaoke-offset-btn';
    label.title = 'Reset video sync offset';
    const later = document.createElement('button');
    later.textContent = '+';
    later.title = 'Show video 50 ms later (Shift: 200 ms)';
    const close = document.createElement('button');
    close.textContent = '×';
    close.title = 'Turn off video sync';
    for (const button of [earlier, label, later, close]) {
      button.type = 'button';
      button.setAttribute('aria-label', button.title);
    }
    adjust.append(earlier, label, later);
    controls.append(syncStatus, adjust, close);
    layer.append(canvas, caption, waiting, controls);
    // YouTube's video container can collapse or form its own stacking context.
    // Use the visible player as the containing block, below its native controls.
    player.append(layer);
    player.classList.add('karaoke-inline-active');

    const audioLatencyMs = Number.isFinite(options.audioLatencyMs) ? Math.max(0, Math.round(options.audioLatencyMs)) : 0;
    const captureLatencyMs = Number.isFinite(options.captureLatencyMs) ? Math.round(options.captureLatencyMs) : DEFAULT_CAPTURE_LATENCY_MS;
    const mode = options.mode === 'six' ? 'six' : 'hd';
    const userOffsetMs = loadSavedOffset(mode);

    const current = {
      player,
      video,
      layer,
      style,
      baseDelay: delay,
      audioLatencyMs,
      targetAudioLatencyMs: audioLatencyMs,
      reduceVideo: options.reduceVideo === true,
      lastCaptureAt: -Infinity,
      latencyUpdatedAt: performance.now(),
      captureLatencyMs,
      userOffsetMs,
      engine: null,
      initializing: false,
      stopped: false,
      rafId: 0,
      rvfcId: null,
      fallbackTimer: null,
      clockTimer: null,
      seekResumeTimer: null,
      listeners: [],
      rendered: 0,
      lastCaption: '',
      captionContainer: null,
      metricsAt: performance.now(),
      pausedAt: null,
      pausedTotalMs: 0,
      seeking: false,
      playingSeenDuringSeek: false,
      seekSeq: 0,
      cacheMode: false,
      cacheEndSec: 0,
      transportOnly: false,
      syncNow(rawNow = performance.now()) {
        if (this.pausedAt !== null) return this.pausedAt - this.pausedTotalMs;
        return rawNow - this.pausedTotalMs;
      },
      freezeClock(rawNow = performance.now()) {
        if (this.pausedAt === null) this.pausedAt = rawNow;
      },
      resumeClock(rawNow = performance.now()) {
        if (this.pausedAt !== null) {
          this.pausedTotalMs += Math.max(0, rawNow - this.pausedAt);
          this.pausedAt = null;
        }
      },
      effectiveDelay() {
        return computeEffectiveDelay(this.baseDelay, this.audioLatencyMs, this.captureLatencyMs, this.userOffsetMs);
      },
      onEngineError(msg) {
        if (this.stopped || state !== this) return;
        // If WebCodecs fails at runtime, fall back cleanly to decoupled ImageBitmap instead of killing video sync.
        if (this.engine?.mode === 'webcodecs') {
          const w = this.engine.width || 640;
          const h = this.engine.height || 360;
          try { this.engine.close(); } catch {}
          this.engine = createBitmapFallbackEngine(this, w, h);
          return;
        }
        metrics('video_error');
        try { chrome.runtime.sendMessage?.({ target: 'audio', type: 'sync-disabled' })?.catch(() => {}); } catch {}
        startTransportOnly();
        const notice = document.createElement('div');
        notice.textContent = 'Video sync is unavailable for this video. Audio is still active.';
        Object.assign(notice.style, {
          position: 'absolute', top: '12px', left: '12px', zIndex: '100',
          padding: '8px', color: 'white', background: '#9b3030', borderRadius: '6px',
        });
        player.append(notice);
        setTimeout(() => notice.remove(), 6000);
      },
    };
    state = current;

    const statusLabels = { waiting: 'Buffering', paused: 'Paused', adjusting: 'Adjusting', manual: 'Manual offset', auto: 'Auto sync', cache: 'Cached playback' };
    const updateStatus = () => {
      const next = video.paused ? 'paused' : current.cacheMode ? 'cache' : !waiting.hidden ? 'waiting'
        : Math.abs(current.audioLatencyMs - current.targetAudioLatencyMs) >= 5 ? 'adjusting'
          : current.userOffsetMs ? 'manual' : 'auto';
      if (controls.dataset.syncState !== next) {
        controls.dataset.syncState = next;
        syncStatus.textContent = statusLabels[next];
      }
    };
    const updateLabel = () => {
      if (current.cacheMode) return;
      const totalSec = (current.effectiveDelay() / 1000).toFixed(2);
      const offSign = current.userOffsetMs > 0 ? '+' : '';
      const offText = current.userOffsetMs === 0 ? '' : ` (${offSign}${current.userOffsetMs}ms)`;
      const text = `Video ${totalSec} s${offText}`;
      if (label.textContent !== text) label.textContent = text;
    };
    current.updateLabel = updateLabel;

    const adjustOffset = (delta) => {
      current.userOffsetMs = clamp(current.userOffsetMs + delta, OFFSET_MIN_MS, OFFSET_MAX_MS);
      saveOffset(mode, current.userOffsetMs);
      updateLabel();
      updateStatus();
      current.engine?.onDelayChanged(current.syncNow(), current.effectiveDelay());
      current.schedulePresent?.();
    };

    earlier.onclick = (e) => adjustOffset(-(e.shiftKey ? LARGE_STEP_MS : STEP_MS));
    later.onclick = (e) => adjustOffset(e.shiftKey ? LARGE_STEP_MS : STEP_MS);
    label.onclick = () => adjustOffset(-current.userOffsetMs);
    close.onclick = () => {
      try { chrome.runtime.sendMessage?.({ target: 'audio', type: 'sync-disabled' })?.catch(() => {}); } catch {}
      stop(false);
      startTransportOnly();
    };
    updateLabel();
    updateStatus();

    const addListener = (target, ev, fn) => {
      target.addEventListener(ev, fn);
      current.listeners.push([target, ev, fn]);
    };

    const enterCacheVisual = (endSec) => {
      current.cacheMode = true;
      current.cacheEndSec = endSec || 0;
      layer.classList.add('karaoke-cache-hit');
      player.classList.add('karaoke-cache-native');
      adjust.hidden = true;
      waiting.hidden = true;
      updateStatus();
      current.freezeClock();
      current.engine?.reset();
    };
    const exitCacheVisual = (showWaitText) => {
      if (!current.cacheMode) return;
      current.cacheMode = false;
      current.cacheEndSec = 0;
      layer.classList.remove('karaoke-cache-hit');
      player.classList.remove('karaoke-cache-native');
      adjust.hidden = false;
      updateLabel();
      current.engine?.reset();
      if (showWaitText) {
        waiting.textContent = showWaitText;
        waiting.hidden = false;
      }
      if (!video.paused) {
        current.resumeClock();
        sendMediaClock(video);
      }
      updateStatus();
      current.schedulePresent?.();
    };
    current.onCacheExhausted = () => {
      if (current.stopped || state !== current) return;
      exitCacheVisual('Switching to live separation…');
    };

    const onPauseOrWait = () => {
      if (current.stopped || state !== current) return;
      current.freezeClock();
      updateStatus();
      sendTransport('pause');
    };
    const onPlaying = () => {
      if (current.stopped || state !== current || video.paused) return;
      if (current.seeking) {
        current.playingSeenDuringSeek = true;
        return;
      }
      if (current.cacheMode) {
        updateStatus();
        sendCacheSync(video);
        sendTransport('resume');
        return;
      }
      current.resumeClock();
      current.engine?.requestKeyFrame();
      updateStatus();
      current.schedulePresent?.();
      sendTransport('resume');
      sendMediaClock(video);
    };
    const onSeeking = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) { clearTimeout(current.seekResumeTimer); current.seekResumeTimer = null; }
      current.seekSeq++;
      current.seeking = true;
      current.playingSeenDuringSeek = false;
      exitCacheVisual(null);
      current.freezeClock();
      current.engine?.reset();
      current.lastCaption = '';
      captionText.hidden = true;
      waiting.textContent = 'Syncing to the new position…';
      waiting.hidden = false;
      updateStatus();
      sendTransport('flush', true);
    };
    const onSeeked = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) clearTimeout(current.seekResumeTimer);
      const seq = ++current.seekSeq;
      checkSeekCache(video).then((res) => {
        if (current.stopped || state !== current || seq !== current.seekSeq) return;
        if (res.cached) {
          current.seeking = false;
          current.playingSeenDuringSeek = false;
          enterCacheVisual(res.cachedEndSec);
          if (!video.paused) {
            sendCacheSync(video);
            sendTransport('resume');
          }
          return;
        }
        // Cache miss: wait briefly (~100ms) for tabCapture's pre-seek audio tail to drain before live capture resumes.
        current.seekResumeTimer = setTimeout(() => {
          current.seekResumeTimer = null;
          if (current.stopped || state !== current || seq !== current.seekSeq) return;
          const canResume = !video.paused && (video.readyState >= 3 || current.playingSeenDuringSeek);
          current.seeking = false;
          current.playingSeenDuringSeek = false;
          current.engine?.reset();
          if (canResume) {
            current.resumeClock();
            updateStatus();
            current.schedulePresent?.();
            sendTransport('resume');
            sendMediaClock(video);
          } else if (video.paused) {
            waiting.textContent = 'Press Play to resume syncing';
            updateStatus();
          }
        }, 100);
      });
    };
    const onEmptied = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) { clearTimeout(current.seekResumeTimer); current.seekResumeTimer = null; }
      current.seekSeq++;
      current.seeking = false;
      current.playingSeenDuringSeek = false;
      exitCacheVisual(null);
      current.freezeClock();
      try { current.engine?.close(); } catch {}
      current.engine = null;
      current.lastCaption = '';
      captionText.hidden = true;
      waiting.textContent = 'Waiting for the new video…';
      waiting.hidden = false;
      updateStatus();
      sendTransport('flush', true);
    };

    const onRateChange = () => {
      if (current.stopped || state !== current) return;
      if (current.cacheMode && video.playbackRate !== 1) {
        sendTransport('flush', false, true);
        exitCacheVisual('Switching to live separation…');
      }
    };

    let clockTick = 0;
    current.clockTimer = setInterval(() => {
      if (current.stopped || state !== current) return;
      clockTick++;
      if (current.cacheMode) {
        if (video.playbackRate !== 1) {
          sendTransport('flush', false, true);
          exitCacheVisual('Switching to live separation…');
        } else if (!video.paused) {
          sendCacheSync(video);
          if (current.cacheEndSec > 0 && video.currentTime >= current.cacheEndSec - 0.12) {
            sendTransport('flush', false, true);
            exitCacheVisual('Switching to live separation…');
          }
        }
      } else if (!video.paused && !current.seeking && clockTick % 6 === 0) {
        sendMediaClock(video);
      }
    }, 250);

    addListener(video, 'pause', onPauseOrWait);
    addListener(video, 'waiting', onPauseOrWait);
    addListener(video, 'playing', onPlaying);
    addListener(video, 'seeking', onSeeking);
    addListener(video, 'seeked', onSeeked);
    addListener(video, 'emptied', onEmptied);
    addListener(video, 'ratechange', onRateChange);
    addListener(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        current.engine?.requestKeyFrame();
        current.schedulePresent?.();
      }
    });
    addListener(window, 'pagehide', () => {
      sendTransport('flush', true);
    });
    function rebindPlayer() {
      if (current.stopped || state !== current) return;
      const nextPlayer = document.querySelector('#movie_player');
      const nextVideo = nextPlayer?.querySelector('video');
      if (!nextVideo) return;
      if (nextPlayer !== player || nextVideo !== video) {
        sendTransport('flush', true);
        start(current.baseDelay, { mode, audioLatencyMs: current.targetAudioLatencyMs, captureLatencyMs: current.captureLatencyMs, reduceVideo: current.reduceVideo });
      } else if (layer.parentElement !== nextPlayer) {
        nextPlayer.append(layer);
      }
    }
    addListener(window, 'yt-navigate-finish', rebindPlayer);
    if (video.paused || video.seeking || video.readyState < 3) {
      current.freezeClock();
      sendTransport('pause');
    } else {
      sendTransport('resume');
      sendMediaClock(video);
    }

    async function ensureEngine() {
      if (current.stopped || state !== current || current.initializing || current.engine ||
          !video.videoWidth || !video.videoHeight) return;
      const [w, h] = fitEvenDimensions(video.videoWidth, video.videoHeight, 854, 480);
      current.initializing = true;
      try {
        const codecCfg = await probeWebCodecsConfig(w, h);
        if (current.stopped || state !== current) return;
        const prev = current.engine;
        current.engine = codecCfg
          ? createWebCodecsEngine(current, w, h, codecCfg)
          : createBitmapFallbackEngine(current, w, h);
        try { prev?.close(); } catch {}
      } catch {
        if (current.stopped || state !== current) return;
        const prev = current.engine;
        current.engine = createBitmapFallbackEngine(current, w, h);
        try { prev?.close(); } catch {}
      } finally {
        current.initializing = false;
      }
    }

    function captureStep(now, metadata) {
      if (current.stopped || state !== current) return;
      // The capture engines scale into fixed output dimensions. Reopening the
      // encoder on adaptive quality changes would discard the buffered pictures.
      if (!current.engine) {
        ensureEngine();
      } else if (!document.hidden && !current.seeking && !current.cacheMode && current.pausedAt === null) {
        const expected = metadata?.expectedDisplayTime;
        const displayTime = Number.isFinite(expected) && Math.abs(expected - now) <= 50 ? expected : now;
        const tsMs = current.syncNow(displayTime);
        if (!current.reduceVideo || tsMs - current.lastCaptureAt >= REDUCED_FRAME_INTERVAL_MS) {
          current.lastCaptureAt = tsMs;
          try {
            current.engine.capture(video, tsMs, readYouTubeCaption(player, current));
          } catch (error) {
            current.onEngineError('Frame capture error: ' + error.message);
          }
        }
      }
      if (!current.stopped && state === current && typeof video.requestVideoFrameCallback === 'function') {
        current.rvfcId = video.requestVideoFrameCallback(captureStep);
      }
    }

    if (typeof video.requestVideoFrameCallback === 'function') {
      current.rvfcId = video.requestVideoFrameCallback(captureStep);
      // Kickstart engine initialization immediately even before first callback arrives.
      ensureEngine();
    } else {
      ensureEngine();
      current.fallbackTimer = setInterval(() => captureStep(performance.now(), null), 33);
    }

    function needsPresentLoop() {
      if (current.stopped || state !== current) return false;
      if (document.hidden || current.cacheMode) return false;
      return !video.paused || Math.abs(current.audioLatencyMs - current.targetAudioLatencyMs) >= 1;
    }

    function schedulePresent() {
      if (current.rafId || !needsPresentLoop()) return;
      current.latencyUpdatedAt = performance.now();
      current.rafId = requestAnimationFrame(presentLoop);
    }
    current.schedulePresent = schedulePresent;

    function presentLoop(now) {
      current.rafId = 0;
      if (current.stopped || state !== current) return;
      try {
        if (!layer.isConnected || !video.isConnected) {
          rebindPlayer();
          if (state !== current) return;
        }
        const appliedLatency = slewAudioLatency(current.audioLatencyMs, current.targetAudioLatencyMs, now - current.latencyUpdatedAt);
        current.latencyUpdatedAt = now;
        if (appliedLatency !== current.audioLatencyMs) {
          current.audioLatencyMs = appliedLatency;
          updateLabel();
        }
        const effDelay = current.effectiveDelay();
        if (current.engine && !current.seeking && !current.cacheMode && current.pausedAt === null) {
          const drawn = current.engine.present(current.syncNow(now), effDelay, canvas, ctx);
          if (drawn) {
            if (drawn.words !== current.lastCaption) {
              current.lastCaption = drawn.words;
              captionText.textContent = drawn.words;
              captionText.hidden = !drawn.words;
            }
            if (!waiting.hidden) waiting.hidden = true;
            current.rendered++;
          }
        }
        updateStatus();
        const elapsed = now - current.metricsAt;
        if (elapsed >= 3000) {
          metrics('video', {
            video_fps: Math.round((current.rendered * 10000) / elapsed) / 10,
            video_queue: current.engine ? current.engine.queueLength() : 0,
            delay_ms: effDelay,
          });
          current.rendered = 0;
          current.metricsAt = now;
        }
      } catch (err) {
        current.onEngineError('presentLoop error: ' + err.message);
      }
      if (!current.rafId && needsPresentLoop()) {
        current.rafId = requestAnimationFrame(presentLoop);
      }
    }
    schedulePresent();
  }

  function startTransportOnly() {
    stop(false);
    const video = document.querySelector('#movie_player video') || document.querySelector('video, audio');
    if (!video) {
      sendTransport('resume');
      return;
    }
    const current = {
      video,
      transportOnly: true,
      stopped: false,
      seeking: false,
      playingSeenDuringSeek: false,
      seekSeq: 0,
      cacheMode: false,
      cacheEndSec: 0,
      clockTimer: null,
      seekResumeTimer: null,
      listeners: [],
      onCacheExhausted() {
        this.cacheMode = false;
        this.cacheEndSec = 0;
        if (!video.paused) sendMediaClock(video);
      },
    };
    state = current;

    const addListener = (target, ev, fn) => {
      target.addEventListener(ev, fn);
      current.listeners.push([target, ev, fn]);
    };
    const onPauseOrWait = () => {
      if (current.stopped || state !== current) return;
      sendTransport('pause');
    };
    const onPlaying = () => {
      if (current.stopped || state !== current || video.paused) return;
      if (current.seeking) {
        current.playingSeenDuringSeek = true;
        return;
      }
      if (current.cacheMode) sendCacheSync(video);
      sendTransport('resume');
      if (!current.cacheMode) sendMediaClock(video);
    };
    const onSeeking = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) { clearTimeout(current.seekResumeTimer); current.seekResumeTimer = null; }
      current.seekSeq++;
      current.seeking = true;
      current.playingSeenDuringSeek = false;
      current.cacheMode = false;
      current.cacheEndSec = 0;
      sendTransport('flush', true);
    };
    const onSeeked = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) clearTimeout(current.seekResumeTimer);
      const seq = ++current.seekSeq;
      checkSeekCache(video).then((res) => {
        if (current.stopped || state !== current || seq !== current.seekSeq) return;
        if (res.cached) {
          current.seeking = false;
          current.playingSeenDuringSeek = false;
          current.cacheMode = true;
          current.cacheEndSec = res.cachedEndSec || 0;
          if (!video.paused) sendTransport('resume');
          return;
        }
        current.seekResumeTimer = setTimeout(() => {
          current.seekResumeTimer = null;
          if (current.stopped || state !== current || seq !== current.seekSeq) return;
          const canResume = !video.paused && (video.readyState >= 3 || current.playingSeenDuringSeek);
          current.seeking = false;
          current.playingSeenDuringSeek = false;
          if (canResume) {
            sendTransport('resume');
            sendMediaClock(video);
          }
        }, 100);
      });
    };
    const onEmptied = () => {
      if (current.stopped || state !== current) return;
      if (current.seekResumeTimer) { clearTimeout(current.seekResumeTimer); current.seekResumeTimer = null; }
      current.seekSeq++;
      current.seeking = false;
      current.playingSeenDuringSeek = false;
      current.cacheMode = false;
      current.cacheEndSec = 0;
      sendTransport('flush', true);
    };

    const onRateChange = () => {
      if (current.stopped || state !== current) return;
      if (current.cacheMode && video.playbackRate !== 1) {
        current.cacheMode = false;
        current.cacheEndSec = 0;
        sendTransport('flush', false, true);
        sendMediaClock(video);
      }
    };

    let tick = 0;
    current.clockTimer = setInterval(() => {
      if (current.stopped || state !== current) return;
      tick++;
      if (current.cacheMode) {
        if (video.playbackRate !== 1) {
          current.cacheMode = false;
          current.cacheEndSec = 0;
          sendTransport('flush', false, true);
          sendMediaClock(video);
        } else if (!video.paused) {
          sendCacheSync(video);
          if (current.cacheEndSec > 0 && video.currentTime >= current.cacheEndSec - 0.12) {
            current.cacheMode = false;
            current.cacheEndSec = 0;
            sendTransport('flush', false, true);
            sendMediaClock(video);
          }
        }
      } else if (!video.paused && !current.seeking && tick % 6 === 0) {
        sendMediaClock(video);
      }
    }, 250);

    addListener(video, 'pause', onPauseOrWait);
    addListener(video, 'waiting', onPauseOrWait);
    addListener(video, 'playing', onPlaying);
    addListener(video, 'seeking', onSeeking);
    addListener(video, 'seeked', onSeeked);
    addListener(video, 'emptied', onEmptied);
    addListener(video, 'ratechange', onRateChange);
    addListener(window, 'pagehide', () => {
      sendTransport('flush', true);
    });
    addListener(window, 'yt-navigate-finish', () => {
      if (current.stopped || state !== current) return;
      const nextVideo = document.querySelector('#movie_player video') || document.querySelector('video, audio');
      if (nextVideo && nextVideo !== video) {
        sendTransport('flush', true);
        startTransportOnly();
      }
    });
    sendTransport(video.paused ? 'pause' : 'resume');
    if (!video.paused) sendMediaClock(video);
  }

  function updateDelay(delayMs, audioLatencyMs) {
    if (!state || state.transportOnly) return;
    if (Number.isFinite(delayMs) && delayMs >= 200 && Math.abs(delayMs - state.baseDelay) >= 1) {
      state.baseDelay = Math.round(delayMs);
      state.updateLabel();
      state.engine?.onDelayChanged(state.syncNow(), state.effectiveDelay());
    }
    if (Number.isFinite(audioLatencyMs) && audioLatencyMs >= 0 && audioLatencyMs <= 2100) {
      state.targetAudioLatencyMs = Math.round(audioLatencyMs);
      state.schedulePresent?.();
    }
  }

  globalThis.__karaokeInlineSync = {
    start,
    startTransportOnly,
    stop,
    updateDelay,
    _math: { computeEffectiveDelay, slewAudioLatency, findKeyframeIndex, lookupCaption, pruneEncodedQueue, fitEvenDimensions },
  };

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message.target !== 'inline-sync') return;
    try {
      if (message.type === 'start') {
        start(message.delay, { mode: message.mode, audioLatencyMs: message.audioLatencyMs, reduceVideo: message.reduceVideo });
      } else if (message.type === 'start-transport') {
        startTransportOnly();
      } else if (message.type === 'update-delay') {
        updateDelay(message.delay, message.audioLatencyMs);
      } else if (message.type === 'update-load') {
        if (state && !state.transportOnly) state.reduceVideo = message.reduceVideo === true;
      } else if (message.type === 'cache-exhausted') {
        state?.onCacheExhausted?.();
      } else if (message.type === 'stop') {
        stop();
      }
      respond({ ok: true });
    } catch (error) {
      respond({ ok: false, error: error.message });
    }
  });
})();
