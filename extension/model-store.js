// IndexedDB model cache, verified HTTPS downloader, and local .onnx importer for in-browser AI separation.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.KaraokeModelStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const DB_NAME = 'karaoke-ai-models-v1';
  const STORE = 'models';

  const CATALOG = {
    hd: {
      id: 'hd',
      name: 'UVR-MDX-NET-Inst_HQ_3.onnx',
      label: 'คาราโอเกะ HD (2 แทร็ก)',
      sizeMB: 64,
      url: 'https://huggingface.co/lissette/uvr/resolve/main/MDX-Net/UVR-MDX-NET-Inst_HQ_3.onnx',
      sha256: '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc',
      credit: 'Ultimate Vocal Remover (Anjok07, aufr33) · MDX-Net (KUIELab / Woosung Choi)',
    },
    six: {
      id: 'six',
      name: 'htdemucs_6s_core.onnx',
      label: 'แยกเครื่องดนตรี 6 แทร็ก (HT-Demucs Core)',
      sizeMB: 111,
      url: null, // User imports local .runtime/demucs/htdemucs_6s_core.onnx once, or configures a hosted URL.
      sha256: '94554f47ec046069278be7c5ac4bcdbd1b46ff07b709c835ce4e66d51096a6ca',
      credit: 'Meta Research HT-Demucs 6s (MIT License)',
    },
  };

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function withStore(mode, fn) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE);
        const result = fn(store);
        let value;
        if (result && typeof result.onsuccess !== 'undefined') {
          result.onsuccess = () => { value = result.result; };
        }
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(tx.error || result?.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      });
    } finally {
      db.close();
    }
  }

  async function sha256Hex(uint8) {
    const digest = await crypto.subtle.digest('SHA-256', uint8);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
    return hex;
  }

  async function getModel(id) {
    const rec = await withStore('readonly', (s) => s.get(id));
    if (!rec || !rec.bytes || (CATALOG[id]?.sha256 && rec.sha256 !== CATALOG[id].sha256)) return null;
    const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes);
    return { id: rec.id, bytes, size: bytes.byteLength, sha256: rec.sha256, savedAt: rec.savedAt, source: rec.source };
  }

  async function listModels() {
    const all = (await withStore('readonly', (s) => s.getAll())) || [];
    const map = {};
    for (const key of Object.keys(CATALOG)) {
      const found = all.find((r) => r.id === key);
      map[key] = {
        ...CATALOG[key],
        installed: !!(found && found.bytes && (!CATALOG[key].sha256 || found.sha256 === CATALOG[key].sha256)),
        sizeBytes: found?.bytes?.byteLength || 0,
        savedAt: found?.savedAt || null,
        source: found?.source || null,
      };
    }
    return map;
  }

  async function saveModel(id, bytes, meta = {}) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const hash = meta.sha256 || (await sha256Hex(u8));
    await withStore('readwrite', (s) => s.put({
      id,
      bytes: u8,
      sha256: hash,
      savedAt: Date.now(),
      source: meta.source || 'import',
    }));
    return { id, size: u8.byteLength, sha256: hash };
  }

  async function deleteModel(id) {
    await withStore('readwrite', (s) => s.delete(id));
  }

  async function downloadModel(id, onProgress, customUrl) {
    const spec = CATALOG[id];
    const url = customUrl || spec?.url;
    if (!url) throw new Error('ยังไม่มีลิงก์ดาวน์โหลดสำหรับโมเดลนี้ กรุณานำเข้าไฟล์ .onnx ในหน้าสตูดิโอ');
    const resp = await fetch(url, { mode: 'cors', redirect: 'follow' });
    if (!resp.ok) throw new Error(`ดาวน์โหลดโมเดลไม่สำเร็จ (HTTP ${resp.status})`);
    const total = Number(resp.headers.get('content-length')) || 0;
    const reader = resp.body?.getReader();
    let bytes;
    if (reader) {
      const chunks = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        onProgress?.({ stage: 'download', received, total, pct: total ? Math.round((received * 100) / total) : 0 });
      }
      bytes = new Uint8Array(received);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
    } else {
      bytes = new Uint8Array(await resp.arrayBuffer());
      onProgress?.({ stage: 'download', received: bytes.byteLength, total: bytes.byteLength, pct: 100 });
    }
    onProgress?.({ stage: 'verify', pct: 100 });
    const hash = await sha256Hex(bytes);
    if (spec?.sha256 && !customUrl && hash !== spec.sha256) {
      throw new Error('ตรวจสอบ SHA-256 ของโมเดลไม่ผ่าน ไฟล์อาจเสียหาย');
    }
    await saveModel(id, bytes, { sha256: hash, source: 'download' });
    return { id, bytes, size: bytes.byteLength, sha256: hash };
  }

  async function importModelFile(id, file) {
    if (!file || file.size < 1024 * 1024) throw new Error('ไฟล์โมเดลมีขนาดเล็กผิดปกติ');
    const spec = CATALOG[id];
    if (!spec?.sha256) throw new Error('ไม่รู้จักโมเดลที่เลือก');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    if (hash !== spec.sha256) throw new Error('ตรวจสอบโมเดลไม่ผ่าน ไฟล์ไม่ตรงรุ่นหรือดาวน์โหลดไม่ครบ กรุณาดาวน์โหลดใหม่');
    return saveModel(id, bytes, { sha256: hash, source: file.name || 'file' });
  }

  return {
    CATALOG,
    getModel,
    listModels,
    saveModel,
    deleteModel,
    downloadModel,
    importModelFile,
    sha256Hex,
  };
});
