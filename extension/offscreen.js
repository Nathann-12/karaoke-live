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
    engineBackend: session?.engineBackend,
    setupMessage: session?.setupMessage,
    cacheActive: session?.cacheActive ?? false,
    cachedSeconds: session?.timelineCache?.stats().seconds ?? 0,
    error: lastError,
  };
}

async function stop(current = session, error) {
  if (!current || session !== current) return status();
  diagnose(current, "stopped", { missed: current.missed, ready: current.ready });
  session = undefined;
  lastError = error;
  if (current.videoTimer) clearInterval(current.videoTimer);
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
      reject(new Error(event?.reason || "เปิด Start Karaoke.cmd แล้วลองอีกครั้ง"));
    }
    socket.addEventListener("close", onClose, { once: true });
    function onMessage({ data }) {
      if (data === "loading:six") {
        current.setupMessage = "กำลังเตรียมโมเดล 6 แทร็ก อาจใช้เวลาสักครู่…";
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
  if (!track) throw new Error("รับภาพจากแท็บไม่ได้ ลองเปิดใหม่อีกครั้ง");
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  current.videoElement = video;
  current.videoBuffer = new FrameDelay(current.delayMs || (current.mode === "six" ? 14000 : 2500));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  await withTimeout(video.play(), 4000, "เปิดภาพจากแท็บไม่สำเร็จ");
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
  const current = {
    tabId,
    ready: false,
    mix: [1, 1, 0, 1],
    missed: 0,
    pendingDry: new Map(),
    lastSentFrame: 0,
    frameAnchor: null,
    cacheActive: false,
    cacheEndSlot: 0,
    setupMessage: "กำลังเชื่อมต่อเอนจินแยกเสียง…",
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
    const stream = await withTimeout(requestedStream, 4000, "Chrome ยังรับเสียงจากแท็บนี้ไม่ได้");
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
    const modeTarget = requestedMode === "six" ? "six" : "hd";

    if (enginePreference !== "browser") {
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
            ? "เปิด Start Six Stems.cmd และรอให้พร้อมก่อน"
            : "เปิด Start Karaoke HD.cmd แล้วลองอีกครั้ง");
        }
      }
    }

    if (!socket) {
      if (typeof KaraokeBrowserEngine === "undefined") {
        throw new Error("ไม่พบเอนจินในเบราว์เซอร์ กรุณาเปิดโปรแกรมเสียงบนเครื่อง");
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
    if (syncVideo && current.mode !== "hd" && current.mode !== "six") {
      throw new Error("ซิงก์ภาพใช้กับโหมด HD หรือ 6 แทร็ก");
    }
    if (typeof TimelineCache !== "undefined" && (current.mode === "hd" || current.mode === "six")) {
      current.timelineCache = new TimelineCache(current.mode);
    }
    current.syncVideo = syncVideo;
    current.inlineVideo = inlineVideo;
    if (socket) {
      socket.addEventListener("close", (event) => stop(current, event.reason === "CPU cannot keep up"
        ? "เครื่องประมวลผล 6 แทร็กไม่ทัน ลองปิดโปรแกรมอื่นหรือใช้โหมด HD"
        : "โปรแกรมเสียงถูกปิด เปิดใหม่แล้วลองอีกครั้ง"), { once: true });
      if (socket.readyState !== WebSocket.OPEN) throw new Error("โปรแกรมเสียงตัดการเชื่อมต่อ");
    }

    const context = new AudioContext({ sampleRate: 44100, latencyHint: "interactive" });
    current.context = context;
    await context.audioWorklet.addModule(chrome.runtime.getURL("live-mixer.js"));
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
    current.node = node;
    const readAudioLatencyMs = () => Math.round(((context.baseLatency || 0) + (context.outputLatency || 0)) * 1000);
    current.audioLatencyMs = readAudioLatencyMs();
    const pushSyncLatency = () => {
      const next = readAudioLatencyMs();
      if (Math.abs(next - (current.audioLatencyMs || 0)) >= 15) {
        current.audioLatencyMs = next;
        if (current.inlineVideo && current.syncVideo) {
          chrome.runtime.sendMessage({ target: "sync-delay", tabId: current.tabId, delayMs: current.delayMs, audioLatencyMs: next }).catch(() => {});
        }
      }
    };

    const deliverStemPacket = (buf) => {
      if (session !== current || !(buf instanceof ArrayBuffer) || buf.byteLength === 0) return;
      if (current.timelineCache && current.frameAnchor && !current.cacheActive) {
        const startFrame = new DataView(buf).getInt32(0, true);
        const dry = current.pendingDry.get(startFrame);
        if (dry) {
          current.pendingDry.delete(startFrame);
          const mediaSample = current.frameAnchor.mediaSample + (startFrame - current.frameAnchor.frame);
          const slot = Math.round(mediaSample / 512);
          current.timelineCache.record(current.frameAnchor.videoId, slot, dry, new Float32Array(buf, 4));
        }
      }
      node.port.postMessage(buf, [buf]);
    };

    let transport = null;
    if (socket) {
      transport = new AudioTransport(socket, () => {
        diagnose(current, "transport_error", { buffered_bytes: socket.bufferedAmount });
        stop(current, "เครื่องประมวลผลเสียงไม่ทัน ลองปิดภาพซิงก์หรือโปรแกรมที่ใช้การ์ดจอ");
      });
      socket.addEventListener("message", ({ data }) => {
        if (typeof data === "string" && data.startsWith("performance:") && current.performance) {
          current.performance.add(Number(data.slice("performance:".length)));
          return;
        }
        if (data instanceof ArrayBuffer) deliverStemPacket(data);
      });
    } else if (browserSession) {
      current.browserAdapter = KaraokeBrowserEngine.createLiveAdapter(browserSession, {
        onStemPacket: deliverStemPacket,
        onPerformance: (ms) => { current.performance?.add(ms); },
        onError: (err) => stop(current, "เอนจิน AI ในเบราว์เซอร์หยุดทำงาน: " + (err?.message || err)),
      });
      current.browserSession = null; // Ownership transfers to the adapter.
    }

    let lastDiagnostic = 0;
    node.port.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) {
        const frame = new DataView(data).getInt32(0, true);
        current.lastSentFrame = frame;
        if (current.timelineCache && !current.cacheActive) {
          current.pendingDry.set(frame, new Float32Array(data, 8).slice());
          if (current.pendingDry.size > 1600) {
            const oldest = current.pendingDry.keys().next().value;
            current.pendingDry.delete(oldest);
          }
        }
        if (transport) transport.send(data);
        else if (current.browserAdapter) current.browserAdapter.send(data);
      } else if (data.type === "playing") {
        current.ready = true;
        pushSyncLatency();
        diagnose(current, "playing", { missed: current.missed });
      } else if (data.type === "missed") {
        current.missed++;
      } else if (data.type === "cache-need") {
        pushCacheSlots(current, data.fromSlot, 70);
      } else if (data.type === "cache-exhausted") {
        current.cacheActive = false;
        current.frameAnchor = null;
        chrome.runtime.sendMessage({ target: "sync-cache-exhausted", tabId: current.tabId }).catch(() => {});
      } else if (data.type === "audio") {
        current.audio = data;
        pushSyncLatency();
        if (socket && performance.now() - lastDiagnostic >= 2000) {
          lastDiagnostic = performance.now();
          diagnose(current, "audio", {
            coverage: data.coverage, signal: data.signal,
            missed: current.missed, buffered_bytes: socket.bufferedAmount, mix: current.mix,
          });
        }
      }
    };
    node.addEventListener("processorerror", () => stop(current, "มิกเซอร์เสียงหยุดทำงาน"));
    context.createMediaStreamSource(stream).connect(node);
    node.connect(context.destination);
    await withTimeout(context.resume(), 2500, "Chrome ยังไม่เปิดเสียงจากแท็บนี้");
    current.audioLatencyMs = readAudioLatencyMs();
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
      session.node?.port.postMessage({ type: "cache-sync", samplePos: Math.round(message.mediaTimeSec * 44100) });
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
      }
      session.node?.port.postMessage({ type: "transport", action: message.action, seeking: !!message.seeking });
    }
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
