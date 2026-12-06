const port = chrome.runtime.connect({ name: "sync-view" });
const picture = document.querySelector("#picture");
const waiting = document.querySelector("#waiting");
const delay = document.querySelector("#delay");
const delayValue = document.querySelector("#delayValue");
port.onMessage.addListener((message) => {
  if (message.type === "config") {
    delay.min = message.delay - 1000; delay.max = message.delay + 1000; delay.value = message.delay;
    delayValue.textContent = (message.delay / 1000).toFixed(2) + " วินาที";
  }
  else if (message.type === "frame") { picture.src = message.data; waiting.hidden = true; }
  else if (message.type === "stopped") { waiting.textContent = "หยุดโหมดคาราโอเกะแล้ว"; waiting.hidden = false; }
  else if (message.type === "error") { waiting.textContent = "รับภาพไม่ได้ ลองปิดและเปิดโหมดคาราโอเกะอีกครั้ง"; waiting.hidden = false; }
});
port.onDisconnect.addListener(() => { waiting.textContent = "ภาพขาดการเชื่อมต่อ"; waiting.hidden = false; });
delay.addEventListener("input", () => {
  delayValue.textContent = (Number(delay.value) / 1000).toFixed(2) + " วินาที";
  try { port.postMessage({ type: "delay", value: Number(delay.value) }); } catch {}
});
