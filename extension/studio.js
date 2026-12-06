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

  const cacheSummary = $('#cacheSummary');
  const clearModelsBtn = $('#clearModelsBtn');

  let selectedMode = 'hd';
  let sixInstalled = false;
  let selectedFile = null;
  let abortCtrl = null;
  let activeSession = null;
  let activeSessionMode = null;

  // Player state
  let audioCtx = null;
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

    const installed = [list.hd, list.six].filter((m) => m.installed);
    const totalMb = installed.reduce((acc, m) => acc + (m.sizeBytes || 0), 0) / 1048576;
    cacheSummary.textContent = installed.length
      ? `แคชโมเดลในเบราว์เซอร์: ${installed.length} รายการ (${totalMb.toFixed(1)} MB)`
      : 'ยังไม่มีไฟล์โมเดลในแคช (จะดาวน์โหลดอัตโนมัติเมื่อเริ่มแยกครั้งแรก)';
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
    sixNoticeText.textContent = 'กำลังบันทึกไฟล์โมเดล 6 แทร็กไว้ในเบราว์เซอร์…';
    try {
      await store.importModelFile('six', f);
      if (activeSessionMode === 'six') {
        await activeSession?.close();
        activeSession = null;
        activeSessionMode = null;
      }
      await refreshModels();
      setStatus('พร้อมใช้งานโหมด 6 แทร็กแล้ว', 'ok');
    } catch (err) {
      sixNoticeText.textContent = 'นำเข้าไม่สำเร็จ: ' + err.message;
    }
    importSix.value = '';
  });

  clearModelsBtn.addEventListener('click', async () => {
    await store.deleteModel('hd');
    await store.deleteModel('six');
    await activeSession?.close();
    activeSession = null;
    activeSessionMode = null;
    await refreshModels();
  });

  function selectFile(file) {
    if (!file) return;
    selectedFile = file;
    dropzone.classList.add('has-file');
    fileLabel.textContent = file.name;
    fileHint.textContent = `ขนาด ${(file.size / 1048576).toFixed(2)} MB · คลิกหรือวางไฟล์ใหม่เพื่อเปลี่ยน`;
    separateBtn.disabled = false;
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
    if (!selectedFile) return;
    const mode = selectedMode;
    if (mode === 'six' && !sixInstalled) {
      sixSetupBanner.hidden = false;
      setStatus('กรุณาเลือกไฟล์โมเดล 6 แทร็กด้านบนก่อนเริ่มแยก', 'error');
      return;
    }

    stopPlayback();
    abortCtrl = new AbortController();
    separateBtn.disabled = true;
    cancelBtn.hidden = false;
    progressWrap.hidden = false;
    progressFill.style.width = '3%';
    setStatus('กำลังอ่านไฟล์เพลง…');

    try {
      const { left, right } = await decodeTo44100Stereo(selectedFile);
      const durSec = left.length / 44100;
      if (durSec > 15 * 60) {
        throw new Error('ไฟล์ยาวเกิน 15 นาที แนะนำเลือกเพลงที่สั้นกว่านี้เพื่อให้เบราว์เซอร์ทำงานลื่นไหล');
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
      setStatus('กำลังแยกเสียง…');
      const result = await engine.separateFullSong(
        activeSession,
        left,
        right,
        (p) => {
          progressFill.style.width = `${Math.max(5, p.pct)}%`;
          const eta = p.etaSec > 1 ? ` · เหลือประมาณ ${Math.ceil(p.etaSec)} วินาที` : '';
          setStatus(`กำลังแยกเสียง ${p.pct}%${eta}`);
        },
        abortCtrl.signal
      );
      loadSeparatedResult(selectedFile.name, result);
      progressFill.style.width = '100%';
      setStatus('แยกเสียงเสร็จแล้ว กดเล่นและปรับแทร็กด้านล่างได้เลย', 'ok');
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
    }
    return audioCtx;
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
    if (playing && audioCtx) {
      offsetSec = Math.min(durationSec(), offsetSec + (audioCtx.currentTime - startedAtCtx));
    }
    playing = false;
    stopSources();
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    playPause.textContent = 'เล่น';
  }

  function durationSec() {
    return separated ? separated.length / separated.sampleRate : 0;
  }

  function currentPlaybackSec() {
    if (!playing || !audioCtx) return offsetSec;
    return Math.min(durationSec(), offsetSec + (audioCtx.currentTime - startedAtCtx));
  }

  function startFrom(sec) {
    if (!separated) return;
    const ctx = ensureAudioCtx();
    ctx.resume();
    stopSources();
    const dur = durationSec();
    offsetSec = Math.max(0, Math.min(dur - 0.01, sec));
    startedAtCtx = ctx.currentTime;
    playing = true;
    playPause.textContent = 'หยุด';

    for (let i = 0; i < separated.stems.length; i++) {
      const stem = separated.stems[i];
      const src = ctx.createBufferSource();
      src.buffer = stem.buffer;
      const gain = ctx.createGain();
      gain.gain.value = effectiveGain(stem);
      src.connect(gain);
      gain.connect(ctx.destination);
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

  function loadSeparatedResult(filename, result) {
    stopPlayback();
    const ctx = ensureAudioCtx();
    loopA = null;
    loopB = null;
    offsetSec = 0;
    separated = {
      ...result,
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
      mBtn.title = 'ปิดเสียงแทร็กนี้';
      mBtn.onclick = () => { stem.muted = !stem.muted; mBtn.classList.toggle('active-m', stem.muted); applyGains(); };

      const sBtn = document.createElement('button');
      sBtn.type = 'button';
      sBtn.className = 'btn-ghost ms-btn' + (stem.solo ? ' active-s' : '');
      sBtn.textContent = 'S';
      sBtn.title = 'ฟังเฉพาะแทร็กนี้ (Solo)';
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

  setABtn.addEventListener('click', () => { loopA = currentPlaybackSec(); if (loopB !== null && loopB <= loopA) loopB = null; updateAbInfo(); });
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

  exportWav.addEventListener('click', () => {
    if (!separated) return;
    const n = separated.length;
    const mixL = new Float32Array(n);
    const mixR = new Float32Array(n);
    for (const s of separated.stems) {
      const g = effectiveGain(s);
      if (g <= 0) continue;
      for (let i = 0; i < n; i++) {
        mixL[i] += s.left[i] * g;
        mixR[i] += s.right[i] * g;
      }
    }
    const blob = encodeWavStereo(mixL, mixR, separated.sampleRate);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = (selectedFile?.name?.replace(/\.[^.]+$/, '') || 'karaoke-mix') + '-mix.wav';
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
