const toggle = document.querySelector("#toggle");
const toggleText = document.querySelector("#toggleText");
const statusLine = document.querySelector("#status");
const statusBox = document.querySelector("#statusBox");
const livePill = document.querySelector("#livePill");
const brandMark = document.querySelector("#brandMark");
const setupPanel = document.querySelector("#setupPanel");
const mixer = document.querySelector("#mixer");
const tracks = [...document.querySelectorAll("input[data-stem]")];
const modeButtons = [...document.querySelectorAll(".seg-btn[data-mode]")];
const presetButtons = [...document.querySelectorAll(".chip[data-preset]")];
const muteButtons = [...document.querySelectorAll(".track-name[data-mute]")];
const syncVideo = document.querySelector("#syncVideo");
const openStudio = document.querySelector("#openStudio");

let active = false;
let pending = false;
let selectedMode = "hd";
let activeMode = "hd";
let mix = [1, 1, 0, 1, 1, 1];
const lastNonZero = { 0: 100, 1: 100, 2: 100, 3: 100, 4: 100, 5: 100 };
let tabId;

function send(type, fields) {
  return chrome.runtime.sendMessage({ target: "background", type, tabId, ...fields });
}

function syncModeButtons(mode, disabled) {
  for (const btn of modeButtons) {
    const isSel = btn.dataset.mode === mode;
    btn.setAttribute("aria-checked", String(isSel));
    btn.disabled = disabled;
  }
}

function updateSliderUi(slider) {
  const val = Number(slider.value);
  slider.style.setProperty("--pct", `${val}%`);
  const row = slider.closest(".track-row");
  if (row) {
    const out = row.querySelector("output");
    if (out) out.textContent = `${val}%`;
    row.classList.toggle("is-muted", val === 0);
  }
}

function updatePresetHighlight() {
  const v = Math.round((mix[2] ?? 0) * 100);
  const others = [0, 1, 3, 4, 5].map((i) => Math.round((mix[i] ?? 1) * 100));
  const allOthersFull = others.every((x) => x === 100);
  const allOthersZero = others.every((x) => x === 0);

  let current = "";
  if (activeMode === "hd") {
    if (v === 0) current = "karaoke";
    else if (v === 30) current = "guide";
    else if (v === 100) current = "original";
  } else {
    if (v === 0 && allOthersFull) current = "karaoke";
    else if (v === 100 && allOthersZero) current = "vocals";
    else if (v === 100 && allOthersFull) current = "original";
  }

  for (const chip of presetButtons) {
    chip.classList.toggle("is-selected", chip.dataset.preset === current);
  }
}

function applySlidersFromMix() {
  for (const slider of tracks) {
    const idx = Number(slider.dataset.stem);
    const pct = Math.round((mix[idx] ?? 1) * 100);
    slider.value = String(pct);
    if (pct > 0) lastNonZero[idx] = pct;
    updateSliderUi(slider);
  }
  updatePresetHighlight();
}

let sendingMix = 0;
function pushMixSoon() {
  if (sendingMix) return;
  sendingMix = setTimeout(() => {
    sendingMix = 0;
    const payload = activeMode === "six" ? mix.slice(0, 6) : mix.slice(0, 4);
    send("mix", { mix: payload }).catch(refresh);
  }, 16);
}

function render(result) {
  const wasActive = active;
  active = !!result.active;
  const modeNow = active ? (result.mode === "six" ? "six" : "hd") : selectedMode;
  activeMode = modeNow;
  if (active) selectedMode = modeNow;

  if (active && (!wasActive || pending) && Array.isArray(result.mix)) {
    for (let i = 0; i < 6; i++) {
      mix[i] = result.mix[i] ?? (i === 2 ? 0 : 1);
    }
    applySlidersFromMix();
  }

  syncModeButtons(selectedMode, active || pending);
  syncVideo.disabled = active || pending;
  if (active) syncVideo.checked = !!result.syncVideo;

  const isSix = activeMode === "six";
  for (const row of document.querySelectorAll(".six-stem")) row.hidden = !isSix;
  for (const chip of document.querySelectorAll(".hd-only")) chip.hidden = isSix;
  for (const chip of document.querySelectorAll(".six-only")) chip.hidden = !isSix;

  setupPanel.hidden = active;
  mixer.hidden = !active;
  if (active) updatePresetHighlight();

  toggle.dataset.active = String(active);
  toggleText.textContent = active
    ? "หยุดคาราโอเกะ"
    : result.elsewhere
      ? "สลับมาใช้ในแท็บนี้"
      : "เริ่มคาราโอเกะ";

  const audio = result.audio;
  const isLive = !!result.ready && (result.cacheActive || (audio?.signal && audio.coverage >= 0.9));
  const isError = !!result.error;

  statusBox.dataset.live = String(isLive);
  statusBox.dataset.error = String(isError);
  livePill.hidden = !isLive;
  brandMark.classList.toggle("is-live", isLive);

  const message = result.error || (
    result.elsewhere ? "กำลังเปิดคาราโอเกะอยู่ในอีกแท็บหนึ่ง" :
    result.setupMessage ? result.setupMessage :
    result.cacheActive ? "เล่นจากแคชทันใจ · กรอย้อนหลังได้ทันที" :
    result.ready && !audio?.signal ? "รอเสียงเพลงจากแท็บนี้…" :
    result.ready && audio.coverage < 0.9 ? "เครื่องกำลังโหลดหนัก บางช่วงจะเล่นเสียงเดิมชั่วคราว" :
    result.ready && result.slow ? "เครื่องแยก 6 แทร็กเริ่มไม่ทัน ลองสลับใช้โหมดร้องคาราโอเกะ HD" :
    result.ready ? (activeMode === "six"
      ? "กำลังแยก 6 แทร็กสด · ปรับเสียงด้านล่างได้เลย"
      : "กำลังตัดเสียงร้องสด · ปรับเสียงร้องด้านล่างได้เลย") :
    active ? "กำลังเริ่มระบบเสียง…" : "เปิดเพลงบน YouTube แล้วกดเริ่ม"
  );
  if (statusLine.textContent !== message) statusLine.textContent = message;
}

async function refresh() {
  try {
    if (tabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id;
    }
    const result = await send("status");
    if (!pending) render(result);
    else if (result.setupMessage) statusLine.textContent = result.setupMessage;
  } catch (error) {
    if (!pending) render({ active: false, error: error.message });
  }
}

for (const btn of modeButtons) {
  btn.addEventListener("click", () => {
    if (active || pending) return;
    selectedMode = btn.dataset.mode === "six" ? "six" : "hd";
    syncModeButtons(selectedMode, false);
  });
}

toggle.addEventListener("click", async () => {
  pending = true;
  toggle.disabled = true;
  syncModeButtons(selectedMode, true);
  try {
    if (active) {
      render(await send("stop"));
      return;
    }
    statusBox.dataset.error = "false";
    statusBox.dataset.live = "false";
    statusLine.textContent = "กำลังเริ่มระบบเสียง…";
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("เปิดแท็บที่เล่นเพลงก่อน");
    tabId = tab.id;
    render(await send("start", { syncVideo: syncVideo.checked, mode: selectedMode, engine: "auto" }));
  } catch (error) {
    render({ active: false, error: error.message });
  } finally {
    pending = false;
    toggle.disabled = false;
    syncModeButtons(selectedMode, active);
  }
});

for (const slider of tracks) {
  updateSliderUi(slider);
  slider.addEventListener("input", () => {
    const idx = Number(slider.dataset.stem);
    const val = Number(slider.value);
    if (val > 0) lastNonZero[idx] = val;
    mix[idx] = val / 100;
    updateSliderUi(slider);
    updatePresetHighlight();
    pushMixSoon();
  });
}

for (const btn of muteButtons) {
  btn.addEventListener("click", () => {
    const idx = Number(btn.dataset.mute);
    const slider = tracks.find((s) => Number(s.dataset.stem) === idx);
    if (!slider) return;
    const cur = Number(slider.value);
    const next = cur > 0 ? 0 : (lastNonZero[idx] || 100);
    slider.value = String(next);
    mix[idx] = next / 100;
    updateSliderUi(slider);
    updatePresetHighlight();
    pushMixSoon();
  });
}

for (const chip of presetButtons) {
  chip.addEventListener("click", () => {
    const preset = chip.dataset.preset;
    if (preset === "karaoke") {
      mix = [1, 1, 0, 1, 1, 1];
    } else if (preset === "guide") {
      mix = [1, 1, 0.3, 1, 1, 1];
    } else if (preset === "vocals") {
      mix = [0, 0, 1, 0, 0, 0];
    } else if (preset === "original") {
      mix = [1, 1, 1, 1, 1, 1];
    }
    applySlidersFromMix();
    pushMixSoon();
  });
}

openStudio?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("studio.html") });
});

refresh();
setInterval(refresh, 700);
