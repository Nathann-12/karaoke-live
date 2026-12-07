// 0 ms Local Audio File AI Stem Studio (WebGPU / WASM in browser, zero Python, 100% private).
(() => {
  const store = globalThis.KaraokeModelStore;
  const engine = globalThis.KaraokeBrowserEngine;

  const $ = (sel) => document.querySelector(sel);
  const modeButtons = [...document.querySelectorAll('.seg-btn[data-mode]')];
  const sixSetupBanner = $('#sixSetupBanner');
  const sixNoticeText = $('#sixNoticeText');
  const importSix = $('#importSix');

  const dropzone = $('#dropzone');
  const audioFileInput = $('#audioFile');
  const fileLabel = $('#fileLabel');
  const fileHint = $('#fileHint');
  const separateBtn = $('#separateBtn');
  const cancelBtn = $('#cancelBtn');
  const sepStatus = $('#sepStatus');
  const progressWrap = $('#progressWrap');
  const progressFill = $('#progressFill');

  const playerCard = $('#playerCard');
  const songTitle = $('#songTitle');
  const playPause = $('#playPause');
  const seekBar = $('#seekBar');
  const timeNow = $('#timeNow');
  const timeDur = $('#timeDur');
  const setABtn = $('#setA');
  const setBBtn = $('#setB');
  const clearABBtn = $('#clearAB');
  const abInfo = $('#abInfo');
  const presetKaraoke = $('#presetKaraoke');
  const presetVocals = $('#presetVocals');
  const presetAll = $('#presetAll');
  const exportWav = $('#exportWav');
  const stemList = $('#stemList');
  const studioKeyBadge = $('#studioKeyBadge');
  const studioTransposeDown = $('#studioTransposeDown');
  const studioTransposeVal = $('#studioTransposeVal');
  const studioTransposeUp = $('#studioTransposeUp');

  const cacheSummary = $('#cacheSummary');
  const clearModelsBtn = $('#clearModelsBtn');

  let selectedMode = 'hd';
  let sixInstalled = false;
  let selectedFile = null;
  let abortCtrl = null;
  let changingModels = false;
  let activeSession = null;
  let activeSessionMode = null;

  // Player state
  let audioCtx = null;
  let pitchWorkletReady = false;
  let pitchNode = null;
  let pitchNodePromise = null;
  let playbackRequest = 0;
  let semitones = 0;
  let detectedKey = null;
  let separated = null;
  let playing = false;
  let startedAtCtx = 0;
  let offsetSec = 0;
  let sources = [];
  let gainNodes = [];
  let loopA = null;
  let loopB = null;
  let rafId = 0;

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function setStatus(text, kind = '') {
    sepStatus.textContent = text;
    sepStatus.classList.toggle('is-error', kind === 'error');
    sepStatus.classList.toggle('is-ok', kind === 'ok');
  }

  function updateRangeFill(slider) {
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 100);
    const val = Number(slider.value || 0);
    const pct = max > min ? ((val - min) * 100) / (max - min) : 0;
    slider.style.setProperty('--pct', `${pct}%`);
  }

  function syncModeUi() {
    for (const btn of modeButtons) {
      btn.setAttribute('aria-checked', String(btn.dataset.mode === selectedMode));
    }
    sixSetupBanner.hidden = !(selectedMode === 'six' && !sixInstalled);
  }

  async function refreshModels() {
    const list = await store.listModels();
    sixInstalled = !!list.six.installed;
    syncModeUi();

    const installed = [list.hd, list.six].filter((m) => m.cached);
    const totalMb = installed.reduce((acc, m) => acc + (m.sizeBytes || 0), 0) / 1048576;
    cacheSummary.textContent = installed.length
      ? `Cached models: ${installed.length} models (${totalMb.toFixed(1)} MB)`
      : list.six.bundled
        ? 'The six-stem model is included and ready to use.'
        : 'No cached models yet.';
    clearModelsBtn.hidden = installed.length === 0;
  }

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      if (abortCtrl) return;
      selectedMode = btn.dataset.mode === 'six' ? 'six' : 'hd';
      syncModeUi();
    });
  }

  importSix.addEventListener('change', async () => {
    const f = importSix.files?.[0];
    if (!f) return;
    importSix.value = '';
    if (abortCtrl || changingModels) return;
    changingModels = true;
    sixNoticeText.textContent = 'Saving the six-stem model…';
    try {
      await store.importModelFile('six', f);
      if (activeSessionMode === 'six') {
        await activeSession?.close();
        activeSession = null;
        activeSessionMode = null;
      }
      await refreshModels();
      setStatus('Six-stem mode is ready.', 'ok');
    } catch (err) {
      sixNoticeText.textContent = 'Import failed: ' + err.message;
    } finally {
      changingModels = false;
    }
  });

  clearModelsBtn.addEventListener('click', async () => {
    if (abortCtrl || changingModels) return;
    changingModels = true;
    try {
      await store.deleteModel('hd');
      await store.deleteModel('six');
      await activeSession?.close();
      activeSession = null;
      activeSessionMode = null;
      await refreshModels();
    } catch (err) {
      setStatus('Could not clear the model cache: ' + err.message, 'error');
    } finally {
      changingModels = false;
    }
  });

  function selectFile(file) {
    if (!file) return;
    selectedFile = file;
    dropzone.classList.add('has-file');
    fileLabel.textContent = file.name;
    fileHint.textContent = `${(file.size / 1048576).toFixed(2)} MB · Click or drop another file to replace it`;
    separateBtn.disabled = !!abortCtrl;
  }

  dropzone.addEventListener('click', () => audioFileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      audioFileInput.click();
    }
  });
  audioFileInput.addEventListener('change', () => selectFile(audioFileInput.files?.[0]));
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag');
    selectFile(e.dataTransfer?.files?.[0]);
  });

  async function decodeTo44100Stereo(file) {
    const raw = await file.arrayBuffer();
    const tmpCtx = new AudioContext();
    let decoded;
    try {
      decoded = await tmpCtx.decodeAudioData(raw);
    } finally {
      await tmpCtx.close().catch(() => {});
    }
    if (!Number.isFinite(decoded.duration) || decoded.length === 0) {
      throw new Error('Audio file contains no playable audio.');
    }
    if (decoded.duration > 15 * 60) {
      throw new Error('This file exceeds 15 minutes. Choose a shorter clip.');
    }
    if (decoded.sampleRate === 44100 && decoded.numberOfChannels >= 2) {
      return {
        left: decoded.getChannelData(0).slice(),
        right: decoded.getChannelData(1).slice(),
      };
    }
    const targetFrames = Math.ceil(decoded.duration * 44100);
    const offline = new OfflineAudioContext(2, targetFrames, 44100);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return {
      left: rendered.getChannelData(0).slice(),
      right: rendered.getChannelData(1).slice(),
    };
  }

  separateBtn.addEventListener('click', async () => {
    if (!selectedFile || abortCtrl || changingModels) return;
    const file = selectedFile;
    const mode = selectedMode;
    if (mode === 'six' && !sixInstalled) {
      sixSetupBanner.hidden = false;
      setStatus('Choose the six-stem model before starting separation.', 'error');
      return;
    }

    stopPlayback();
    abortCtrl = new AbortController();
    separateBtn.disabled = true;
    cancelBtn.hidden = false;
    progressWrap.hidden = false;
    progressFill.style.width = '3%';
    setStatus('Reading audio file…');

    try {
      const { left, right } = await decodeTo44100Stereo(file);
      if (abortCtrl.signal.aborted) throw new Error('Separation canceled.');
      const durSec = left.length / 44100;
      if (durSec > 15 * 60) {
        throw new Error('This file exceeds 15 minutes. Choose a shorter clip.');
      }
      if (!activeSession || activeSessionMode !== mode) {
        await activeSession?.close();
        activeSession = null;
        activeSessionMode = null;
        activeSession = await engine.createBrowserSession(mode, {
          liveOnly: false,
          onStatus: (msg) => setStatus(msg),
        });
        activeSessionMode = mode;
        await refreshModels();
      }
      setStatus('Separating audio…');
      const result = await engine.separateFullSong(
        activeSession,
        left,
        right,
        (p) => {
          progressFill.style.width = `${Math.max(5, p.pct)}%`;
          const eta = p.etaSec > 1 ? ` · About ${Math.ceil(p.etaSec)} s left` : '';
          setStatus(`Separating audio: ${p.pct}%${eta}`);
        },
        abortCtrl.signal
      );
      if (abortCtrl.signal.aborted) throw new Error('Separation canceled.');
      loadSeparatedResult(file.name, result, left, right);
      progressFill.style.width = '100%';
      setStatus('Separation complete. Play the result and adjust the stems below.', 'ok');
    } catch (err) {
      setStatus(err.message, 'error');
    } finally {
      separateBtn.disabled = !selectedFile;
      cancelBtn.hidden = true;
      abortCtrl = null;
    }
  });

  cancelBtn.addEventListener('click', () => abortCtrl?.abort());

  // --- 0 ms Synchronized Multi-Stem Player ---
  function ensureAudioCtx() {
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' });
      pitchWorkletReady = false;
      pitchNode = null;
      pitchNodePromise = null;
    }
    return audioCtx;
  }

  function ensurePitchNode(ctx) {
    if (pitchNode) return Promise.resolve(pitchNode);
    if (pitchNodePromise) return pitchNodePromise;
    pitchNodePromise = (async () => {
      if (!pitchWorkletReady) {
        const getUrl = (p) => (typeof chrome !== 'undefined' && chrome.runtime?.getURL) ? chrome.runtime.getURL(p) : './' + p;
        await ctx.audioWorklet.addModule(getUrl('dsp.js'));
        await ctx.audioWorklet.addModule(getUrl('pitch-shifter.js'));
        await ctx.audioWorklet.addModule(getUrl('pitch-worklet.js'));
        pitchWorkletReady = true;
      }
      if (!pitchNode) {
        pitchNode = new AudioWorkletNode(ctx, 'karaoke-pitch-shifter', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          processorOptions: { semitones },
        });
        pitchNode.connect(ctx.destination);
      }
      return pitchNode;
    })().catch((err) => {
      pitchNodePromise = null;
      throw err;
    });
    return pitchNodePromise;
  }

  function renderStudioKey() {
    studioTransposeVal.textContent = semitones > 0 ? `+${semitones}` : String(semitones);
    studioTransposeVal.classList.toggle('is-shifted', semitones !== 0);
    studioTransposeDown.disabled = semitones <= -6;
    studioTransposeUp.disabled = semitones >= 6;
    if (!detectedKey) {
      studioKeyBadge.textContent = 'Unknown key';
      studioKeyBadge.title = '';
      return;
    }
    const det = globalThis.KaraokeKeyDetector;
    const tuneNote = Math.abs(detectedKey.tuningCents || 0) >= 10
      ? ` · Tuning ${detectedKey.tuningCents > 0 ? '+' : ''}${detectedKey.tuningCents}¢`
      : '';
    const relNote = detectedKey.relativeLabel ? ` · Relative key ${detectedKey.relativeLabel}` : '';
    studioKeyBadge.title = `Confidence: ${detectedKey.confidence || 0}%${relNote}${tuneNote}`;

    if (semitones === 0 || !det) {
      studioKeyBadge.textContent = detectedKey.label;
    } else {
      const shifted = det.transposeKey(detectedKey.tonic, detectedKey.mode, semitones);
      studioKeyBadge.textContent = `${detectedKey.label} → ${shifted.label}`;
    }
  }

  function setStudioTranspose(next) {
    const clamped = Math.max(-6, Math.min(6, Math.round(next)));
    if (clamped === semitones) return;
    semitones = clamped;
    pitchNode?.port.postMessage({ type: 'transpose', semitones });
    renderStudioKey();
  }

  function effectiveGain(stem) {
    const anySolo = separated.stems.some((s) => s.solo);
    if (stem.muted) return 0;
    if (anySolo && !stem.solo) return 0;
    return stem.gainVal;
  }

  function applyGains() {
    if (!separated || !gainNodes.length) return;
    const now = audioCtx ? audioCtx.currentTime : 0;
    separated.stems.forEach((s, i) => {
      const g = gainNodes[i];
      if (g) g.gain.setTargetAtTime(effectiveGain(s), now, 0.01);
    });
  }

  function stopSources() {
    for (const s of sources) {
      try { s.onended = null; s.stop(); s.disconnect(); } catch {}
    }
    for (const g of gainNodes) {
      try { g.disconnect(); } catch {}
    }
    sources = [];
    gainNodes = [];
  }

  function stopPlayback() {
    playbackRequest++;
    if (playing && audioCtx) {
      offsetSec = Math.min(durationSec(), offsetSec + (audioCtx.currentTime - startedAtCtx));
    }
    playing = false;
    stopSources();
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    playPause.textContent = 'Play';
  }

  function durationSec() {
    return separated ? separated.length / separated.sampleRate : 0;
  }

  function currentPlaybackSec() {
    if (!playing || !audioCtx) return offsetSec;
    return Math.min(durationSec(), offsetSec + (audioCtx.currentTime - startedAtCtx));
  }

  async function startFrom(sec) {
    if (!separated) return;
    const request = ++playbackRequest;
    const ctx = ensureAudioCtx();
    let dest;
    try {
      await ctx.resume();
      dest = await ensurePitchNode(ctx);
    } catch (error) {
      if (request === playbackRequest) {
        stopPlayback();
        setStatus('Could not start transposition: ' + error.message, 'error');
      }
      return;
    }
    if (request !== playbackRequest) return;
    stopSources();
    dest.port.postMessage({ type: 'reset' });
    const dur = durationSec();
    offsetSec = Math.max(0, Math.min(dur - 0.01, sec));
    startedAtCtx = ctx.currentTime;
    playing = true;
    playPause.textContent = 'Pause';

    for (let i = 0; i < separated.stems.length; i++) {
      const stem = separated.stems[i];
      const src = ctx.createBufferSource();
      src.buffer = stem.buffer;
      const gain = ctx.createGain();
      gain.gain.value = effectiveGain(stem);
      src.connect(gain);
      gain.connect(dest);
      src.start(0, offsetSec);
      sources.push(src);
      gainNodes.push(gain);
    }
    sources[0].onended = () => {
      if (playing && currentPlaybackSec() >= dur - 0.05) {
        stopPlayback();
        offsetSec = 0;
        updateTimeUi();
      }
    };
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    tickUi();
  }

  function updateTimeUi() {
    const dur = durationSec();
    const cur = currentPlaybackSec();
    timeNow.textContent = fmtTime(cur);
    timeDur.textContent = fmtTime(dur);
    seekBar.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
    updateRangeFill(seekBar);
  }

  function tickUi() {
    if (!playing) return;
    const cur = currentPlaybackSec();
    if (loopA !== null && loopB !== null && loopB > loopA + 0.2 && cur >= loopB) {
      startFrom(loopA);
      return;
    }
    updateTimeUi();
    rafId = requestAnimationFrame(tickUi);
  }

  function fmtTimePrecise(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = (sec % 60).toFixed(1).padStart(4, '0');
    return `${m}:${s}`;
  }

  function updateAbInfo() {
    if (loopA === null && loopB === null) { abInfo.textContent = ''; return; }
    abInfo.textContent = `A = ${loopA !== null ? fmtTimePrecise(loopA) : '—'} · B = ${loopB !== null ? fmtTimePrecise(loopB) : '—'}`;
  }

  function loadSeparatedResult(filename, result, rawLeft, rawRight) {
    stopPlayback();
    const ctx = ensureAudioCtx();
    loopA = null;
    loopB = null;
    offsetSec = 0;
    semitones = 0;
    pitchNode?.port.postMessage({ type: 'transpose', semitones: 0 });
    detectedKey = null;
    if (globalThis.KaraokeKeyDetector) {
      const sr = result.sampleRate || 44100;
      const byId = Object.fromEntries(result.stems.map((s) => [s.id, s]));
      if (result.mode === 'six' && byId.bass && byId.other && byId.guitar && byId.piano) {
        // Pure drum-free & vocal-free harmonic mix + clean bass stem for maximum accuracy!
        const n = result.length;
        const hL = new Float32Array(n);
        const hR = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          hL[i] = byId.bass.left[i] + byId.other.left[i] + byId.guitar.left[i] + byId.piano.left[i];
          hR[i] = byId.bass.right[i] + byId.other.right[i] + byId.guitar.right[i] + byId.piano.right[i];
        }
        detectedKey = globalThis.KaraokeKeyDetector.detectFromBuffer(hL, hR, sr, byId.bass.left, byId.bass.right);
      } else if (byId.instrumental) {
        // Vocal-free instrumental for HD mode
        detectedKey = globalThis.KaraokeKeyDetector.detectFromBuffer(byId.instrumental.left, byId.instrumental.right, sr);
      } else if (rawLeft) {
        detectedKey = globalThis.KaraokeKeyDetector.detectFromBuffer(rawLeft, rawRight, sr);
      }
    }
    separated = {
      ...result,
      filename,
      stems: result.stems.map((s) => {
        const buffer = ctx.createBuffer(2, result.length, result.sampleRate);
        buffer.copyToChannel(s.left, 0);
        buffer.copyToChannel(s.right, 1);
        return {
          ...s,
          buffer,
          gainVal: s.id === 'vocals' ? 0 : 1,
          muted: false,
          solo: false,
        };
      }),
    };
    songTitle.textContent = filename.replace(/\.[^.]+$/, '');
    playerCard.hidden = false;
    renderStudioKey();
    renderStems();
    updateAbInfo();
    updateTimeUi();
    playerCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function renderStems() {
    stemList.textContent = '';
    separated.stems.forEach((stem) => {
      const row = document.createElement('div');
      row.className = 'stem-row';

      const name = document.createElement('span');
      name.className = 'stem-name';
      name.textContent = stem.label;

      const mBtn = document.createElement('button');
      mBtn.type = 'button';
      mBtn.className = 'btn-ghost ms-btn' + (stem.muted ? ' active-m' : '');
      mBtn.textContent = 'M';
      mBtn.title = 'Mute this stem';
      mBtn.onclick = () => { stem.muted = !stem.muted; mBtn.classList.toggle('active-m', stem.muted); applyGains(); };

      const sBtn = document.createElement('button');
      sBtn.type = 'button';
      sBtn.className = 'btn-ghost ms-btn' + (stem.solo ? ' active-s' : '');
      sBtn.textContent = 'S';
      sBtn.title = 'Solo this stem';
      sBtn.onclick = () => { stem.solo = !stem.solo; sBtn.classList.toggle('active-s', stem.solo); applyGains(); };

      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.value = String(Math.round(stem.gainVal * 100));
      updateRangeFill(slider);

      const out = document.createElement('span');
      out.className = 'stem-val';
      out.textContent = `${slider.value}%`;

      slider.addEventListener('input', () => {
        stem.gainVal = Number(slider.value) / 100;
        out.textContent = `${slider.value}%`;
        updateRangeFill(slider);
        applyGains();
      });

      row.append(name, mBtn, sBtn, slider, out);
      stemList.append(row);
    });
  }

  playPause.addEventListener('click', () => {
    if (!separated) return;
    if (playing) stopPlayback();
    else startFrom(offsetSec);
  });

  seekBar.addEventListener('input', () => {
    if (!separated) return;
    const target = (Number(seekBar.value) / 1000) * durationSec();
    if (playing) startFrom(target);
    else { offsetSec = target; updateTimeUi(); }
  });

  setABtn.addEventListener('click', () => { loopA = currentPlaybackSec(); if (loopB !== null && loopB <= loopA + 0.2) loopB = null; updateAbInfo(); });
  setBBtn.addEventListener('click', () => { const t = currentPlaybackSec(); if (loopA === null) loopA = 0; if (t > loopA + 0.2) { loopB = t; updateAbInfo(); } });
  clearABBtn.addEventListener('click', () => { loopA = null; loopB = null; updateAbInfo(); });

  presetKaraoke.addEventListener('click', () => {
    if (!separated) return;
    for (const s of separated.stems) { s.muted = false; s.solo = false; s.gainVal = s.id === 'vocals' ? 0 : 1; }
    renderStems();
    applyGains();
  });

  presetVocals.addEventListener('click', () => {
    if (!separated) return;
    for (const s of separated.stems) { s.muted = false; s.solo = false; s.gainVal = s.id === 'vocals' ? 1 : 0; }
    renderStems();
    applyGains();
  });

  presetAll.addEventListener('click', () => {
    if (!separated) return;
    for (const s of separated.stems) { s.muted = false; s.solo = false; s.gainVal = 1; }
    renderStems();
    applyGains();
  });

  function encodeWavStereo(left, right, sampleRate) {
    const n = left.length;
    const buf = new ArrayBuffer(44 + n * 4);
    const v = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    v.setUint32(4, 36 + n * 4, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 2, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 4, true);
    v.setUint16(32, 4, true);
    v.setUint16(34, 16, true);
    writeStr(36, 'data');
    v.setUint32(40, n * 4, true);
    let p = 44;
    for (let i = 0; i < n; i++) {
      const l = Math.max(-1, Math.min(1, left[i]));
      const r = Math.max(-1, Math.min(1, right[i]));
      v.setInt16(p, l < 0 ? l * 0x8000 : l * 0x7fff, true);
      v.setInt16(p + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
      p += 4;
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  studioTransposeDown?.addEventListener('click', () => setStudioTranspose(semitones - 1));
  studioTransposeUp?.addEventListener('click', () => setStudioTranspose(semitones + 1));
  studioTransposeVal?.addEventListener('click', () => setStudioTranspose(0));

  exportWav.addEventListener('click', () => {
    if (!separated) return;
    const n = separated.length;
    let mixL = new Float32Array(n);
    let mixR = new Float32Array(n);
    for (const s of separated.stems) {
      const g = effectiveGain(s);
      if (g <= 0) continue;
      for (let i = 0; i < n; i++) {
        mixL[i] += s.left[i] * g;
        mixR[i] += s.right[i] * g;
      }
    }
    if (semitones !== 0 && globalThis.KaraokePitchShifter) {
      const shifted = globalThis.KaraokePitchShifter.processBuffer(mixL, mixR, semitones);
      mixL = shifted.left;
      mixR = shifted.right;
    }
    const blob = encodeWavStereo(mixL, mixR, separated.sampleRate);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const keyTag = semitones !== 0 ? `-${semitones > 0 ? 'plus' : 'minus'}${Math.abs(semitones)}st` : '';
    a.download = (separated.filename.replace(/\.[^.]+$/, '') || 'karaoke-mix') + `${keyTag}-mix.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && separated && !['INPUT', 'BUTTON'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      playPause.click();
    }
  });

  updateRangeFill(seekBar);
  refreshModels();
})();
