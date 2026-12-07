const port = chrome.runtime.connect({ name: "sync-view" });
const picture = document.querySelector("#picture");
const waiting = document.querySelector("#waiting");
const delay = document.querySelector("#delay");
const delayValue = document.querySelector("#delayValue");
port.onMessage.addListener((message) => {
  if (message.type === "config") {
    delay.min = message.delay - 1000; delay.max = message.delay + 1000; delay.value = message.delay;
    delayValue.textContent = (message.delay / 1000).toFixed(2) + " s";
  }
  else if (message.type === "frame") { picture.src = message.data; waiting.hidden = true; }
  else if (message.type === "stopped") { waiting.textContent = "Karaoke stopped."; waiting.hidden = false; }
  else if (message.type === "error") { waiting.textContent = "Could not capture video. Restart Karaoke Live."; waiting.hidden = false; }
});
port.onDisconnect.addListener(() => { waiting.textContent = "Video disconnected."; waiting.hidden = false; });
delay.addEventListener("input", () => {
  delayValue.textContent = (Number(delay.value) / 1000).toFixed(2) + " s";
  try { port.postMessage({ type: "delay", value: Number(delay.value) }); } catch {}
});
