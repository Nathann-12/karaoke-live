const engineUrl = "ws://127.0.0.1:46237";
const hdEngineUrl = "ws://127.0.0.1:46238";
const sixEngineUrl = "ws://127.0.0.1:46239";
let session;
let lastError;
let viewerPort;

function diagnose(current, event, fields = {}) {
  if (current?.socket?.readyState !== WebSocket.OPEN) return;
  try { current.socket.send(JSON.stringify({ type: "telemetry", event, ...fields })); } catch {}
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "sync-view" || port.sender?.url !== chrome.runtime.getURL("viewer.html")) return;
  viewerPort = port;
  port.postMessage({ type: "config", delay: session?.delayMs || (session?.mode === "six" ? 14000 : 2500) });
  port.onMessage.addListener((message) => {
    if (message.type === "delay" && session?.videoBuffer && Number.isFinite(message.value)) {
      const base = session.delayMs || (session.mode === "six" ? 14000 : 2500);
      session.videoBuffer.milliseconds = Math.max(base - 1000, Math.min(base + 1000, message.value));
    }
  });
  port.onDisconnect.addListener(() => { if (viewerPort === port) viewerPort = undefined; });
});

function withTimeout(promise, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createOutputClock(context) {
  const samples = [];
  let lastTimestamp = -1;
  return {
    read(now = performance.now()) {
      const reported = Math.max(0, ((context.baseLatency || 0) + (context.outputLatency || 0)) * 1000);
      if (context.state !== "running") {
        samples.length = 0;
        lastTimestamp = -1;
        return Math.round(reported);
      }
      const timestamp = context.getOutputTimestamp?.();
      const age = now - timestamp?.performanceTime;
      const queuedMs = (context.currentTime - timestamp?.contextTime) * 1000 - age;
      // The render position moves in blocks. Filter several snapshots and
      // ignore stale timestamps around startup or an output device change.
      if (age >= 0 && age <= 150 && queuedMs >= 0 && queuedMs <= 2000 &&
          timestamp.contextTime > 0 && timestamp.contextTime > lastTimestamp) {
        lastTimestamp = timestamp.contextTime;
        samples.push(queuedMs);
        if (samples.length > 5) samples.shift();
      } else if (!(age >= 0 && age <= 150)) {
        samples.length = 0;
        lastTimestamp = -1;
      }
      if (samples.length < 3) return Math.round(reported);
      const sorted = samples.slice().sort((a, b) => a - b);
      return Math.round(sorted[Math.floor(sorted.length / 2)]);
    },
  };
}

function status() {
  return {
    active: !!session,
    tabId: session?.tabId,
    ready: session?.ready ?? false,
    mix: session?.mix,
    missed: session?.missed ?? 0,
    audio: session?.audio,
    mode: session?.mode,
    delayMs: session?.delayMs,
    audioLatencyMs: session?.audioLatencyMs ?? 0,
    slow: session?.performance?.slow ?? false,
    syncVideo: session?.syncVideo ?? false,
    reduceVideo: session?.videoLoad?.reduced ?? false,
    engineBackend: session?.engineBackend,
    setupMessage: session?.setupMessage,
    cacheActive: session?.cacheActive ?? false,
    cachedSeconds: session?.timelineCache?.stats().seconds ?? 0,
    semitones: session?.semitones ?? 0,
    detectedKey: session?.keyDetector?.getKey() ?? null,
    error: lastError,
  };
}

async function stop(current = session, error) {
  if (!current || session !== current) return status();
  diagnose(current, "stopped", { missed: current.missed, ready: current.ready });
  session = undefined;
  lastError = error;
  if (current.videoTimer) clearInterval(current.videoTimer);
  if (current.syncClockTimer) clearInterval(current.syncClockTimer);
  current.videoBuffer?.clear();
  current.videoElement?.pause();
  if (viewerPort) { try { viewerPort.postMessage({ type: "stopped" }); } catch {} }
  current.stream?.getTracks().forEach((track) => track.stop());
  current.socket?.close();
  await current.browserAdapter?.close().catch(() => {});
  await current.browserSession?.close().catch(() => {});
  current.timelineCache?.clear();
  current.pendingDry?.clear();
  await current.context?.close().catch(() => {});
  if (current.inlineVideo) chrome.runtime.sendMessage({ target: "sync-cleanup", tabId: current.tabId }).catch(() => {});
  return status();
}

function connect(current, url, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    current.socket = socket;
    let timer = setTimeout(onClose, timeoutMs);
    function onClose(event) {
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (current.socket === socket) current.socket = undefined;
      reject(new Error(event?.reason || "Run Start Karaoke.cmd and try again."));
    }
    socket.addEventListener("close", onClose, { once: true });
    function onMessage({ data }) {
      if (data === "loading:six") {
        current.setupMessage = "Preparing the six-stem model…";
        clearTimeout(timer);
        timer = setTimeout(onClose, 120000);
        return;
      }
      if (!["ready", "ready:hd", "ready:six"].includes(data)) return onClose();
      socket.removeEventListener("message", onMessage);
      current.mode = data === "ready:six" ? "six" : data === "ready:hd" ? "hd" : "standard";
      current.delayMs = current.mode === "six" ? 14000 : current.mode === "hd" ? 2500 : 87;
      current.engineBackend = "local";
      clearTimeout(timer);
      socket.removeEventListener("close", onClose);
      if (current.mode !== "six") return resolve(socket);
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        socket.removeEventListener("message", onConfig);
        resolve(socket);
      };
      const configTimer = setTimeout(finish, 90);
      function onConfig({ data: msg }) {
        if (typeof msg !== "string") return;
        if (msg.startsWith("delay:")) {
          const parsed = Number(msg.slice("delay:".length));
          if (Number.isFinite(parsed) && parsed >= 4000 && parsed <= 14000) {
            current.delayMs = Math.round(parsed);
          }
        } else if (msg.startsWith("deadline:")) {
          const parsed = Number(msg.slice("deadline:".length));
          if (Number.isFinite(parsed) && parsed >= 1500 && parsed <= 10000) {
            current.deadlineMs = Math.round(parsed);
          }
          clearTimeout(configTimer);
          finish();
        }
      }
      socket.addEventListener("message", onConfig);
    }
    socket.addEventListener("message", onMessage);
  });
}

function pushCacheSlots(current, fromSlot, count = 80) {
  if (!current?.cacheActive || !current.timelineCache || !current.node) return;
  const end = Math.min(current.cacheEndSlot ?? fromSlot, fromSlot + count - 1);
  for (let s = fromSlot; s <= end; s++) {
    const buf = current.timelineCache.packSlotPacket(s);
    if (buf) current.node.port.postMessage({ type: "cache-packet", buffer: buf }, [buf]);
  }
}

async function startVideo(current, stream) {
  const track = stream.getVideoTracks()[0];
  if (!track) throw new Error("Could not capture video from this tab. Restart Karaoke Live and try again.");
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  current.videoElement = video;
  current.videoBuffer = new FrameDelay(current.delayMs || (current.mode === "six" ? 14000 : 2500));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  await withTimeout(video.play(), 4000, "Could not start tab video capture.");
  let busy = false;
  current.videoTimer = setInterval(async () => {
    if (busy || session !== current || !video.videoWidth) return;
    busy = true;
    try {
      const capturedAt = performance.now();
      const scale = Math.min(1, 640 / video.videoWidth, 360 / video.videoHeight);
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const frame = await createImageBitmap(video, { resizeWidth: width, resizeHeight: height, resizeQuality: "low" });
      if (session !== current) { frame.close(); return; }
      current.videoBuffer.push(capturedAt, frame);
      const ready = current.videoBuffer.take(performance.now());
      if (!ready) return;
      try {
        if (viewerPort) {
          if (canvas.width !== ready.width || canvas.height !== ready.height) {
            canvas.width = ready.width; canvas.height = ready.height;
          }
          ctx.drawImage(ready, 0, 0);
          viewerPort.postMessage({ type: "frame", data: canvas.toDataURL("image/webp", 0.75) });
        }
      } finally { ready.close(); }
    } catch (error) {
      console.error("Video sync stopped", error);
      clearInterval(current.videoTimer);
      current.videoBuffer.clear();
      if (viewerPort) { try { viewerPort.postMessage({ type: "error" }); } catch {} }
    } finally { busy = false; }
  }, 125);
}

async function start(streamId, tabId, syncVideo, requestedMode, inlineVideo, enginePreference = "auto") {
  if (session) return status();
  const initialMode = requestedMode === "six" ? "six" : requestedMode === "fast" ? "standard" : "hd";
  const current = {
    tabId,
    ready: false,
    mode: initialMode,
    mix: initialMode === "six" ? [1, 1, 0, 1, 1, 1] : [1, 1, 0, 1],
    syncVideo: initialMode === "standard" ? false : !!syncVideo,
    missed: 0,
    pendingDry: new Map(),
    lastSentFrame: 0,
    frameAnchor: null,
    cacheActive: false,
    cacheEndSlot: 0,
    semitones: 0,
    keyDetector: typeof KaraokeKeyDetector !== "undefined" ? new KaraokeKeyDetector.LiveKeyDetector(44100) : null,
    lastVideoId: null,
    setupMessage: "Connecting to the separation engine…",
  };
  session = current;
  lastError = undefined;
  try {
    // Consume Chrome's short-lived capture token before model download and warmup.
    const captureVideo = syncVideo && !inlineVideo;
    const requestedStream = navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
      video: captureVideo ? { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId, maxFrameRate: 10 } } : false,
    });
    requestedStream.then((stream) => {
      if (session !== current) stream.getTracks().forEach((track) => track.stop());
    }, () => {});
    const stream = await withTimeout(requestedStream, 4000, "Chrome could not capture audio from this tab.");
    if (session !== current) {
      stream.getTracks().forEach((track) => track.stop());
      return status();
    }
    current.stream = stream;
    stream.getAudioTracks().forEach((track) => {
      track.addEventListener("ended", () => stop(current), { once: true });
    });
    let socket = null;
    let browserSession = null;
    let fastAdapter = null;
    const modeTarget = requestedMode === "six" ? "six" : requestedMode === "fast" ? "standard" : "hd";

    if (modeTarget === "standard") {
      if (enginePreference !== "local" && typeof KaraokeBrowserEngine !== "undefined" && KaraokeBrowserEngine.createFastBrowserAdapter) {
        fastAdapter = await KaraokeBrowserEngine.createFastBrowserAdapter({
          onStatus: (msg) => { if (session === current) current.setupMessage = msg; },
        });
        if (session !== current) {
          await fastAdapter.close();
          return status();
        }
        current.browserAdapter = fastAdapter;
        current.mode = "standard";
        current.delayMs = fastAdapter.delayMs;
        current.engineBackend = "browser:wasm";
      } else {
        try {
          socket = await connect(current, engineUrl, 2000);
        } catch {
          throw new Error("Fast mode is unavailable.");
        }
      }
    } else if (enginePreference !== "browser") {
      const localTimeout = enginePreference === "local" ? 2500 : 500;
      try {
        socket = modeTarget === "six"
          ? await connect(current, sixEngineUrl, localTimeout)
          : await connect(current, hdEngineUrl, localTimeout).catch(() =>
              enginePreference === "local" ? connect(current, engineUrl, 1200) : Promise.reject(new Error("local-hd-offline"))
            );
      } catch (localErr) {
        if (enginePreference === "local") {
          throw new Error(modeTarget === "six"
            ? "Run Start Six Stems.cmd and wait until it is ready."
            : "Run Start Karaoke HD.cmd and try again.");
        }
      }
    }

    if (!socket && !fastAdapter) {
      if (typeof KaraokeBrowserEngine === "undefined") {
        throw new Error("Browser separation is unavailable. Try the optional local audio engine.");
      }
      browserSession = await KaraokeBrowserEngine.createBrowserSession(modeTarget, {
        liveOnly: true,
        onStatus: (msg) => { if (session === current) current.setupMessage = msg; },
      });
      if (session !== current) {
        await browserSession.close();
        return status();
      }
      current.browserSession = browserSession;
      current.mode = modeTarget;
      current.delayMs = browserSession.delayMs;
      current.deadlineMs = browserSession.deadlineMs;
      current.engineBackend = "browser:" + browserSession.backend;
    }

    current.setupMessage = undefined;
    if (current.mode === "six") current.mix = [1, 1, 0, 1, 1, 1];
    if (current.mode === "six") current.performance = new PerformancePolicy(current.deadlineMs || 5851);
    const effectiveSyncVideo = current.mode === "standard" ? false : syncVideo;
    if (typeof TimelineCache !== "undefined" && (current.mode === "hd" || current.mode === "six")) {
      current.timelineCache = new TimelineCache(current.mode);
    }
    current.syncVideo = effectiveSyncVideo;
    if (effectiveSyncVideo) current.videoLoad = new VideoLoadPolicy();
    current.inlineVideo = inlineVideo;
    if (socket) {
      socket.addEventListener("close", (event) => {
        const message = event.reason === "CPU cannot keep up"
          ? "Six-stem separation cannot keep up. Close other apps or switch to HD."
          : event.reason === "GPU cannot keep up"
            ? "HD separation cannot keep up. Try Fast mode."
            : event.code === 1011
              ? "The separation model stopped. Restart or switch modes."
              : "The local audio engine stopped. Restart it and try again.";
        stop(current, message);
      }, { once: true });
      if (socket.readyState !== WebSocket.OPEN) throw new Error("The local audio engine disconnected.");
    }

    const context = new AudioContext({ sampleRate: 44100, latencyHint: "interactive" });
    current.context = context;
    await context.audioWorklet.addModule(chrome.runtime.getURL("live-mixer.js"));
    await context.audioWorklet.addModule(chrome.runtime.getURL("dsp.js"));
    await context.audioWorklet.addModule(chrome.runtime.getURL("pitch-shifter.js"));
    await context.audioWorklet.addModule(chrome.runtime.getURL("pitch-worklet.js"));
    if (session !== current) {
      return status();
    }

    const delayFrames = Math.round((current.delayMs || (current.mode === "six" ? 14000 : current.mode === "hd" ? 2500 : 87)) * context.sampleRate / 1000);
    const node = new AudioWorkletNode(context, "karaoke-live-mixer", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      processorOptions: { mix: current.mix, mode: current.mode, delayFrames },
    });
    const pitchNode = new AudioWorkletNode(context, "karaoke-pitch-shifter", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      processorOptions: { semitones: current.semitones || 0 },
    });
    current.node = node;
    current.pitchNode = pitchNode;
    const outputClock = createOutputClock(context);
    let outputLatencyMs = outputClock.read();
    current.audioLatencyMs = outputLatencyMs;
    const pushSyncLatency = (sampleOutput = false) => {
      if (session !== current) return;
      if (sampleOutput) outputLatencyMs = outputClock.read();
      const pitchLatencyMs = current.semitones
        ? Math.round(KaraokePitchShifter.PITCH_SHIFT_LATENCY_FRAMES * 1000 / context.sampleRate)
        : 0;
      const next = outputLatencyMs + pitchLatencyMs;
      if (Math.abs(next - (current.audioLatencyMs || 0)) >= 15) {
        current.audioLatencyMs = next;
        if (current.inlineVideo && current.syncVideo) {
          chrome.runtime.sendMessage({ target: "sync-delay", tabId: current.tabId, delayMs: current.delayMs, audioLatencyMs: next }).catch(() => {});
        }
      }
    };
    current.pushSyncLatency = pushSyncLatency;

    const harmonicScratch = new Float32Array(2 * 512);
    const alignedDryScratch = new Float32Array(2 * 512);
    const getAlignedInput = (startFrame) => {
      if (current.mode !== "standard") {
        const input = current.pendingDry.get(startFrame);
        if (input) current.pendingDry.delete(startFrame);
        return input;
      }
      // The emitted audio crosses two input packets. Its separation mask
      // belongs to the packet starting 128 samples after the output start.
      const prevInput = current.pendingDry.get(startFrame - 384);
      const curInput = current.pendingDry.get(startFrame + 128);
      if (prevInput) current.pendingDry.delete(startFrame - 384);
      if (!prevInput || !curInput) return null;
      // Assemble exact [prevDry(384..511), curDry(0..383)] for L and R
      const prevDry = prevInput.audio;
      const curDry = curInput.audio;
      alignedDryScratch.set(prevDry.subarray(384, 512), 0);
      alignedDryScratch.set(curDry.subarray(0, 384), 128);
      alignedDryScratch.set(prevDry.subarray(512 + 384, 1024), 512);
      alignedDryScratch.set(curDry.subarray(512, 512 + 384), 512 + 128);
      return { audio: alignedDryScratch, mask: curInput.mask };
    };

    const feedCleanKeyAudio = (stems, dry, mask) => {
      if (!current.keyDetector || current.cacheActive) return;
      const stride = 2 * 512;
      if (current.mode === "six" && stems.length >= 6 * stride) {
        if (mask === 0 && dry) {
          if (current.keyStemActive) current.keyDetector.pushStereoPlanar(dry, 512);
          return;
        }
        // Pure harmony = bass(1) + other(3) + guitar(4) + piano(5); zero drums(0), zero vocals(2)!
        const bass = stems.subarray(stride, 2 * stride);
        const other = stems.subarray(3 * stride, 4 * stride);
        const guitar = stems.subarray(4 * stride, 5 * stride);
        const piano = stems.subarray(5 * stride, 6 * stride);
        for (let i = 0; i < stride; i++) {
          harmonicScratch[i] = bass[i] + other[i] + guitar[i] + piano[i];
        }
        if (!current.keyStemActive) {
          current.keyStemActive = true;
          if (!current.keyDetector.getKey()) current.keyDetector.reset();
        }
        current.keyDetector.pushStereoPlanar(harmonicScratch, 512, bass);
        return;
      }
      if (current.mode === "standard" && stems.length >= 4 * stride) {
        if (!dry) return;
        const bass = stems.subarray(stride, 2 * stride);
        const vocals = stems.subarray(2 * stride, 3 * stride);
        const other = stems.subarray(3 * stride, 4 * stride);
        if (!current.keyStemActive) {
          current.keyStemActive = true;
          if (!current.keyDetector.getKey()) current.keyDetector.reset();
        }
        if (mask === 7) {
          // The residual (Other) is available only with all three models enabled.
          for (let i = 0; i < stride; i++) harmonicScratch[i] = bass[i] + other[i];
          current.keyDetector.pushStereoPlanar(harmonicScratch, 512, bass);
        } else if (mask & 4) {
          // Keep the full harmony when only some stems were computed.
          for (let i = 0; i < stride; i++) harmonicScratch[i] = dry[i] - vocals[i];
          current.keyDetector.pushStereoPlanar(harmonicScratch, 512);
        } else {
          current.keyDetector.pushStereoPlanar(dry, 512);
        }
        return;
      }
      if (current.mode === "hd" && stems.length >= 4 * stride && dry) {
        if (mask === 0) {
          if (current.keyStemActive) current.keyDetector.pushStereoPlanar(dry, 512);
          return;
        }
        // HD mode: subtract vocals(2) from dry -> clean vocal-free instrumental!
        const vocals = stems.subarray(2 * stride, 3 * stride);
        for (let i = 0; i < stride; i++) harmonicScratch[i] = dry[i] - vocals[i];
        if (!current.keyStemActive) {
          current.keyStemActive = true;
          if (!current.keyDetector.getKey()) current.keyDetector.reset();
        }
        current.keyDetector.pushStereoPlanar(harmonicScratch, 512);
      }
    };

    const deliverStemPacket = (buf, emittedMask) => {
      if (session !== current || !(buf instanceof ArrayBuffer) || buf.byteLength === 0) return;
      const startFrame = new DataView(buf).getInt32(0, true);
      const stems = new Float32Array(buf, 4);
      const input = getAlignedInput(startFrame);
      const dry = input?.audio;
      feedCleanKeyAudio(stems, dry, emittedMask ?? input?.mask);
      if (current.timelineCache && current.frameAnchor && !current.cacheActive && dry && emittedMask !== 0) {
        const mediaSample = current.frameAnchor.mediaSample + (startFrame - current.frameAnchor.frame);
        const slot = Math.round(mediaSample / 512);
        current.timelineCache.record(current.frameAnchor.videoId, slot, dry, stems);
      }
      node.port.postMessage(buf, [buf]);
    };

    let transport = null;
    if (socket) {
      transport = new AudioTransport(socket, () => {
        diagnose(current, "transport_error", { buffered_bytes: socket.bufferedAmount });
        stop(current, "Audio processing cannot keep up. Turn off video sync or close GPU-heavy apps.");
      });
      socket.addEventListener("message", ({ data }) => {
        if (typeof data === "string" && data.startsWith("performance:") && current.performance) {
          current.performance.add(Number(data.slice("performance:".length)));
          return;
        }
        if (data instanceof ArrayBuffer) deliverStemPacket(data);
      });
    } else if (fastAdapter) {
      fastAdapter.setCallbacks({
        onStemPacket: deliverStemPacket,
        onError: (err) => stop(current, "Fast mode stopped: " + (err?.message || err)),
      });
      current.browserAdapter = fastAdapter;
    } else if (browserSession) {
      current.browserAdapter = KaraokeBrowserEngine.createLiveAdapter(browserSession, {
        onStemPacket: deliverStemPacket,
        onPerformance: (ms) => { current.performance?.add(ms); },
        onError: (err) => stop(current, "Browser separation stopped: " + (err?.message || err)),
      });
      current.browserSession = null; // Ownership transfers to the adapter.
    }

    let lastDiagnostic = 0;
    node.port.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) {
        const header = new DataView(data);
        const frame = header.getInt32(0, true);
        const audio = new Float32Array(data, 8);
        current.lastSentFrame = frame;
        if (current.keyDetector && !current.cacheActive && !current.keyStemActive) {
          current.keyDetector.pushStereoPlanar(audio, 512);
        }
        if ((current.timelineCache || current.keyDetector) && !current.cacheActive) {
          current.pendingDry.set(frame, {
            audio,
            mask: header.getUint32(4, true),
          });
          if (current.pendingDry.size > 1600) {
            const oldest = current.pendingDry.keys().next().value;
            current.pendingDry.delete(oldest);
          }
        }
        if (transport) transport.send(data);
        else if (current.browserAdapter) current.browserAdapter.send(data);
      } else if (data.type === "playing") {
        current.ready = true;
        diagnose(current, "playing", { missed: current.missed });
      } else if (data.type === "missed") {
        current.missed++;
      } else if (data.type === "cache-key-audio") {
        if (current.cacheActive) current.keyDetector?.pushMono(data.samples);
      } else if (data.type === "cache-need") {
        pushCacheSlots(current, data.fromSlot, 70);
      } else if (data.type === "cache-exhausted") {
        current.cacheActive = false;
        current.frameAnchor = null;
        chrome.runtime.sendMessage({ target: "sync-cache-exhausted", tabId: current.tabId }).catch(() => {});
      } else if (data.type === "audio") {
        current.audio = data;
        const reduceVideo = current.ready && data.signal && !current.cacheActive
          ? current.videoLoad?.add(data.coverage)
          : undefined;
        if (current.inlineVideo && typeof reduceVideo === "boolean") {
          chrome.runtime.sendMessage({ target: "sync-load", tabId: current.tabId, reduceVideo }).catch(() => {});
        }
        if (socket && performance.now() - lastDiagnostic >= 2000) {
          lastDiagnostic = performance.now();
          diagnose(current, "audio", {
            coverage: data.coverage, signal: data.signal,
            missed: current.missed, buffered_bytes: socket.bufferedAmount, mix: current.mix,
          });
        }
      }
    };
    node.addEventListener("processorerror", () => stop(current, "The audio mixer stopped."));
    context.createMediaStreamSource(stream).connect(node);
    node.connect(pitchNode);
    pitchNode.connect(context.destination);
    await withTimeout(context.resume(), 2500, "Chrome could not start audio playback for this tab.");
    if (session !== current) return status();
    pushSyncLatency(true);
    if (current.mode !== "standard") current.syncClockTimer = setInterval(() => pushSyncLatency(true), 250);
    diagnose(current, "started", { sample_rate: context.sampleRate, sync_video: syncVideo, mix: current.mix, delay_ms: current.delayMs });
    if (captureVideo) await startVideo(current, stream);
    return status();
  } catch (error) {
    return stop(current, error.message);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== "audio" || sender.id !== chrome.runtime.id) return;
  if (message.type === "video-metrics" && session && sender.tab?.id === session.tabId) {
    const fields = { video_fps: message.video_fps, video_queue: message.video_queue, delay_ms: message.delay_ms };
    diagnose(session, ["video", "video_error", "video_stopped"].includes(message.event) ? message.event : "video", fields);
    respond({ ok: true });
    return;
  }
  if (message.type === "media-clock" && session && sender.tab?.id === session.tabId) {
    if (message.videoId && session.lastVideoId && session.lastVideoId !== message.videoId) {
      session.keyStemActive = false;
      session.keyDetector?.reset();
    }
    if (message.videoId) session.lastVideoId = message.videoId;
    if (session.timelineCache && !session.cacheActive && message.playbackRate === 1 && message.videoId && Number.isFinite(message.mediaTimeSec)) {
      session.timelineCache.setVideo(message.videoId);
      const targetSample = Math.max(0, Math.round((message.mediaTimeSec - 0.02) * 44100));
      const curFrame = session.lastSentFrame || 0;
      const prev = session.frameAnchor;
      const expected = prev && prev.videoId === message.videoId
        ? prev.mediaSample + (curFrame - prev.frame)
        : -1e9;
      if (!prev || prev.videoId !== message.videoId || Math.abs(expected - targetSample) > 6000) {
        session.frameAnchor = { videoId: message.videoId, frame: curFrame, mediaSample: targetSample };
      }
    }
    respond({ ok: true });
    return;
  }
  if (message.type === "seek-check" && session && sender.tab?.id === session.tabId) {
    const cov = session.timelineCache?.getCoverage(message.videoId, message.targetTimeSec, 1.5);
    if (cov?.hit) {
      session.cacheActive = true;
      session.cacheEndSlot = cov.endSlot;
      session.node?.port.postMessage({
        type: "cache-enter",
        startSlot: cov.startSlot,
        endSlot: cov.endSlot,
        paused: !!message.paused,
      });
      pushCacheSlots(session, cov.startSlot, 80);
      respond({ cached: true, cachedEndSec: cov.cachedEndSec, cachedSeconds: cov.cachedSeconds });
    } else {
      if (session.cacheActive) {
        session.cacheActive = false;
        session.node?.port.postMessage({ type: "cache-exit", holdPaused: true });
      }
      session.frameAnchor = null;
      respond({ cached: false, cachedSeconds: session.timelineCache?.stats().seconds || 0 });
    }
    return;
  }
  if (message.type === "cache-sync" && session && sender.tab?.id === session.tabId) {
    if (session.cacheActive && Number.isFinite(message.mediaTimeSec)) {
      // Cached playback uses the native picture. Select the audio sample that
      // will match the picture at speaker output time, including pitch latency.
      const age = Number.isFinite(message.measuredAtMs)
        ? Math.max(0, Math.min(125, performance.timeOrigin + performance.now() - message.measuredAtMs))
        : 0;
      const leadSec = (age + (session.audioLatencyMs || 0)) / 1000;
      session.node?.port.postMessage({ type: "cache-sync", samplePos: Math.round((message.mediaTimeSec + leadSec) * 44100) });
    }
    respond({ ok: true });
    return;
  }
  if (message.type === "transport" && session && sender.tab?.id === session.tabId) {
    if (["pause", "resume", "flush"].includes(message.action)) {
      if (message.action === "flush") {
        session.cacheActive = false;
        session.frameAnchor = null;
        session.pendingDry?.clear();
        // Keep song-level key evidence when seeking inside the same YouTube video or returning from cache; only clear FFT ring buffer!
        // (Switching to a different videoId resets keyDetector cleanly in media-clock.)
        if (session.lastVideoId && (message.seeking || message.keepKey)) {
          session.keyDetector?.clearRing();
        } else {
          session.keyStemActive = false;
          session.keyDetector?.reset();
        }
        session.pitchNode?.port.postMessage({ type: "reset" });
      }
      session.node?.port.postMessage({ type: "transport", action: message.action, seeking: !!message.seeking });
    }
    respond({ ok: true });
    return;
  }
  if (message.type === "sync-disabled" && session && sender.tab?.id === session.tabId) {
    session.syncVideo = false;
    respond({ ok: true });
    return;
  }
  if (message.type === "start") {
    start(message.streamId, message.tabId, !!message.syncVideo, message.mode, !!message.inlineVideo, message.engine || "auto").then(respond);
    return true;
  }
  if (message.type === "stop") {
    if (message.tabId != null && session?.tabId !== message.tabId) {
      respond(status());
      return;
    }
    stop().then(respond);
    return true;
  }
  if (message.type === "transpose" && session && session.tabId === message.tabId && Number.isFinite(message.semitones)) {
    const st = Math.max(-6, Math.min(6, Math.round(message.semitones)));
    session.semitones = st;
    session.pitchNode?.port.postMessage({ type: "transpose", semitones: st });
    session.pushSyncLatency?.();
  }
  if (message.type === "mix" && session && session.tabId === message.tabId && Array.isArray(message.mix) && message.mix.length === (session.mode === "six" ? 6 : 4) &&
      message.mix.every((gain) => Number.isFinite(gain) && gain >= 0 && gain <= 1)) {
    session.mix = message.mix;
    if (performance.now() - (session.lastMixDiagnostic || 0) >= 1000) {
      session.lastMixDiagnostic = performance.now();
      diagnose(session, "mix", { mix: session.mix });
    }
    session.node?.port.postMessage({ mix: session.mix });
  }
  respond(status());
});
