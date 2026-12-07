const toggle = document.querySelector("#toggle");
const toggleText = document.querySelector("#toggleText");
const statusLine = document.querySelector("#status");
const statusBox = document.querySelector("#statusBox");
const livePill = document.querySelector("#livePill");
const brandMark = document.querySelector("#brandMark");
const setupPanel = document.querySelector("#setupPanel");
const syncRow = document.querySelector("#syncRow");
const fastNote = document.querySelector("#fastNote");
const mixer = document.querySelector("#mixer");
const tracks = [...document.querySelectorAll("input[data-stem]")];
const modeButtons = [...document.querySelectorAll(".seg-btn[data-mode]")];
const presetButtons = [...document.querySelectorAll(".chip[data-preset]")];
const muteButtons = [...document.querySelectorAll(".track-name[data-mute]")];
const syncVideo = document.querySelector("#syncVideo");
const openStudio = document.querySelector("#openStudio");
const keyBadge = document.querySelector("#keyBadge");
const transposeDown = document.querySelector("#transposeDown");
const transposeVal = document.querySelector("#transposeVal");
const transposeUp = document.querySelector("#transposeUp");

let active = false;
let pending = false;
let selectedMode = "hd"; // "fast" | "hd" | "six"
let activeMode = "hd";
let semitones = 0;
let detectedKey = null;
let mix = [1, 1, 0, 1, 1, 1];
const lastNonZero = { 0: 100, 1: 100, 2: 100, 3: 100, 4: 100, 5: 100 };
let tabId;

function renderKeyAndTranspose() {
  const label = semitones > 0 ? `+${semitones}` : String(semitones);
  transposeVal.textContent = label;
  transposeVal.classList.toggle("is-shifted", semitones !== 0);
  transposeDown.disabled = semitones <= -6;
  transposeUp.disabled = semitones >= 6;

  if (!detectedKey) {
    keyBadge.textContent = "Detecting key…";
    keyBadge.title = "Allow a few seconds of music for key detection.";
    keyBadge.classList.add("is-waiting");
    return;
  }
  keyBadge.classList.remove("is-waiting");
  const det = globalThis.KaraokeKeyDetector;
  const tuneNote = Math.abs(detectedKey.tuningCents || 0) >= 10
    ? ` · Tuning ${detectedKey.tuningCents > 0 ? "+" : ""}${detectedKey.tuningCents}¢`
    : "";
  const relNote = detectedKey.relativeLabel ? ` · Relative key ${detectedKey.relativeLabel}` : "";
  keyBadge.title = `Confidence: ${detectedKey.confidence || 0}%${relNote}${tuneNote}`;

  if (semitones === 0 || !det) {
    keyBadge.textContent = detectedKey.relativeTie && detectedKey.relativeLabel
      ? `${detectedKey.label} / ${detectedKey.relativeLabel}`
      : detectedKey.label;
  } else {
    const shifted = det.transposeKey(detectedKey.tonic, detectedKey.mode, semitones);
    if (detectedKey.relativeTie && detectedKey.relativeLabel) {
      const shiftedRel = det.relativeKeyOf(shifted.tonic, shifted.mode);
      keyBadge.textContent = `${shifted.label} / ${shiftedRel.label}`;
    } else {
      keyBadge.textContent = `${detectedKey.label} → ${shifted.label}`;
    }
  }
}

let transposePending = 0;
function setTranspose(next) {
  const clamped = Math.max(-6, Math.min(6, Math.round(next)));
  if (clamped === semitones) return;
  semitones = clamped;
  renderKeyAndTranspose();
  transposePending++;
  send("transpose", { semitones })
    .catch(refresh)
    .finally(() => { transposePending = Math.max(0, transposePending - 1); });
}

function send(type, fields) {
  return chrome.runtime.sendMessage({ target: "background", type, tabId, ...fields });
}

function normalizeMode(raw) {
  if (raw === "six") return "six";
  if (raw === "standard" || raw === "fast") return "fast";
  return "hd";
}

function syncModeButtons(mode, disabled) {
  for (const btn of modeButtons) {
    const isSel = btn.dataset.mode === mode;
    btn.setAttribute("aria-checked", String(isSel));
    btn.disabled = disabled;
  }
  const isFast = mode === "fast";
  if (syncRow) syncRow.hidden = isFast;
  if (fastNote) fastNote.hidden = !isFast;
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
  const otherIdx = activeMode === "six" ? [0, 1, 3, 4, 5] : [0, 1, 3];
  const others = otherIdx.map((i) => Math.round((mix[i] ?? 1) * 100));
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
  const prevMode = activeMode;
  active = !!result.active;
  const modeNow = active ? normalizeMode(result.mode) : selectedMode;
  activeMode = modeNow;
  if (active) selectedMode = modeNow;

  if (active && (!wasActive || pending || modeNow !== prevMode) && Array.isArray(result.mix)) {
    for (let i = 0; i < 6; i++) {
      mix[i] = result.mix[i] ?? (i === 2 ? 0 : 1);
    }
    applySlidersFromMix();
  }

  syncModeButtons(selectedMode, active || pending);
  syncVideo.disabled = active || pending;
  if (active && activeMode !== "fast") syncVideo.checked = !!result.syncVideo;

  const isSix = activeMode === "six";
  const isMulti = activeMode === "six" || activeMode === "fast";
  for (const row of document.querySelectorAll(".multi-stem")) row.hidden = !isMulti;
  for (const row of document.querySelectorAll(".six-stem")) row.hidden = !isSix;
  for (const chip of document.querySelectorAll(".hd-only")) chip.hidden = isMulti;
  for (const chip of document.querySelectorAll(".six-only")) chip.hidden = !isMulti;

  setupPanel.hidden = active;
  mixer.hidden = !active;
  if (active) {
    if (Number.isFinite(result.semitones) && transposePending === 0) semitones = result.semitones;
    detectedKey = result.detectedKey || null;
    renderKeyAndTranspose();
    updatePresetHighlight();
  } else {
    semitones = 0;
    detectedKey = null;
  }

  toggle.dataset.active = String(active);
  toggleText.textContent = active
    ? "Stop Karaoke"
    : result.elsewhere
      ? "Use this tab"
      : "Start Karaoke";

  const audio = result.audio;
  const isLive = !!result.ready && (result.cacheActive || (audio?.signal && audio.coverage >= 0.9));
  const isError = !!result.error;

  statusBox.dataset.live = String(isLive);
  statusBox.dataset.error = String(isError);
  livePill.hidden = !isLive;
  brandMark.classList.toggle("is-live", isLive);

  const message = result.error || (
    result.elsewhere ? "Karaoke Live is active in another tab." :
    result.setupMessage ? result.setupMessage :
    result.cacheActive ? "Playing from cache. Rewind is available." :
    result.ready && !audio?.signal ? "Waiting for audio from this tab…" :
    result.ready && audio.coverage < 0.9 ? "High system load. Some audio may play unseparated." :
    result.ready && result.slow ? "Six-stem separation is falling behind. Try HD or Fast." :
    result.ready ? (
      activeMode === "six" ? "Live six-stem separation is running." :
      activeMode === "fast" ? "Fast mode is running. Mix four stems below." :
      "HD is running. Adjust vocals below."
    ) :
    active ? "Starting audio…" : "Play a song on YouTube, then select Start."
  );
  if (statusLine.textContent !== message) statusLine.textContent = message;
}

async function refresh() {
  if (pending) return;
  try {
    if (tabId == null) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id;
    }
    const result = await send("status");
    if (!pending) render(result);
  } catch (error) {
    if (!pending) render({ active: false, error: error.message });
  }
}

for (const btn of modeButtons) {
  btn.addEventListener("click", () => {
    if (active || pending) return;
    selectedMode = normalizeMode(btn.dataset.mode);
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
    statusLine.textContent = "Starting audio…";
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("Open the tab playing music first.");
    tabId = tab.id;
    render(await send("start", {
      syncVideo: selectedMode === "fast" ? false : syncVideo.checked,
      mode: selectedMode,
      engine: "auto",
    }));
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

transposeDown?.addEventListener("click", () => setTranspose(semitones - 1));
transposeUp?.addEventListener("click", () => setTranspose(semitones + 1));
transposeVal?.addEventListener("click", () => setTranspose(0));

openStudio?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("studio.html") });
});

syncModeButtons(selectedMode, false);
refresh();
setInterval(refresh, 700);
