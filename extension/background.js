const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let creating;
let starting = false;
let startingTabId = null;
let startAborted = false;

async function hasAudioPage() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl],
  });
  return contexts.length > 0;
}

async function ensureAudioPage() {
  if (creating) return creating;
  creating = (async () => {
    if (!(await hasAudioPage())) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["USER_MEDIA"],
        justification: "Process audio from the tab selected for karaoke.",
      });
    }
  })();
  try {
    await creating;
  } finally {
    creating = undefined;
  }
}

async function startCapture(message) {
  await ensureAudioPage();
  const current = await chrome.runtime.sendMessage({ target: "audio", type: "status" });
  if (current.active && current.tabId === message.tabId) return current;
  if (current.active) await chrome.runtime.sendMessage({ target: "audio", type: "stop" });
  startingTabId = message.tabId;
  startAborted = false;
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: message.tabId });
  const started = await chrome.runtime.sendMessage({ target: "audio", type: "start", streamId, tabId: message.tabId, syncVideo: !!message.syncVideo, mode: message.mode, inlineVideo: true, engine: message.engine || "auto" });
  if (startAborted) {
    if (started?.active) await chrome.runtime.sendMessage({ target: "audio", type: "stop", tabId: message.tabId }).catch(() => {});
    return { active: false };
  }
  if (started.active && started.syncVideo) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: message.tabId }, files: ["inline-sync.js"] });
      if (startAborted) {
        chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "stop" }).catch(() => {});
        return { active: false };
      }
      const delay = started.delayMs || (started.mode === "six" ? 14000 : 2500);
      const result = await chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "start", mode: started.mode, delay, audioLatencyMs: started.audioLatencyMs || 0, reduceVideo: started.reduceVideo });
      if (!result?.ok) throw new Error(result?.error || "Could not start video sync on YouTube.");
      if (startAborted) {
        chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "stop" }).catch(() => {});
        return { active: false };
      }
    } catch (error) {
      await chrome.runtime.sendMessage({ target: "audio", type: "stop" });
      throw error;
    }
  } else if (started.active) {
    // Best-effort transport sync so Pause/Seek still freeze/flush audio even without video overlay.
    try {
      await chrome.scripting.executeScript({ target: { tabId: message.tabId }, files: ["inline-sync.js"] });
      if (startAborted) {
        chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "stop" }).catch(() => {});
        return { active: false };
      }
      await chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "start-transport" });
      if (startAborted) {
        chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "stop" }).catch(() => {});
        return { active: false };
      }
    } catch {}
  }
  return started;
}

async function route(message) {
  if (message.type === "start") {
    if (starting) return { active: false, error: "Karaoke is starting in another window." };
    starting = true;
    try {
      return await startCapture(message);
    } finally {
      starting = false;
      startingTabId = null;
      startAborted = false;
    }
  }
  if (message.type === "stop" && starting && (message.tabId == null || message.tabId === startingTabId)) {
    startAborted = true;
  }
  if (!(await hasAudioPage())) return { active: false };
  const result = await chrome.runtime.sendMessage({ ...message, target: "audio" });
  if (result.active && result.tabId !== message.tabId) {
    return { active: false, elsewhere: true };
  }
  return result;
}

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "complete" || starting) return;
  (async () => {
    if (!(await hasAudioPage())) return;
    const current = await chrome.runtime.sendMessage({ target: "audio", type: "status" });
    if (!current?.active || current.tabId !== tabId) return;
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["inline-sync.js"] });
      if (current.syncVideo) {
        const delay = current.delayMs || (current.mode === "six" ? 14000 : 2500);
        await chrome.tabs.sendMessage(tabId, { target: "inline-sync", type: "start", mode: current.mode, delay, audioLatencyMs: current.audioLatencyMs || 0, reduceVideo: current.reduceVideo });
      } else {
        await chrome.tabs.sendMessage(tabId, { target: "inline-sync", type: "start-transport" });
      }
    } catch {}
  })();
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target === "sync-cleanup" && sender.id === chrome.runtime.id && sender.url === offscreenUrl) {
    if (starting && message.tabId === startingTabId) startAborted = true;
    chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "stop" }).catch(() => {});
    return;
  }
  if (message.target === "sync-delay" && sender.id === chrome.runtime.id && sender.url === offscreenUrl) {
    chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "update-delay", delay: message.delayMs, audioLatencyMs: message.audioLatencyMs }).catch(() => {});
    return;
  }
  if (message.target === "sync-load" && sender.id === chrome.runtime.id && sender.url === offscreenUrl) {
    chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "update-load", reduceVideo: message.reduceVideo }).catch(() => {});
    return;
  }
  if (message.target === "sync-cache-exhausted" && sender.id === chrome.runtime.id && sender.url === offscreenUrl) {
    chrome.tabs.sendMessage(message.tabId, { target: "inline-sync", type: "cache-exhausted" }).catch(() => {});
    return;
  }
  if (message.target !== "background" || sender.url !== chrome.runtime.getURL("popup.html")) return;
  route(message).then(respond, (error) => respond({ active: false, error: error.message }));
  return true;
});
