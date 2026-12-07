// Smoke-test the exact release ZIP in a separate browser profile, without user tabs.
const { chromium } = require(process.env.KARAOKE_PLAYWRIGHT || 'playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
(async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-release-smoke-'));
  const ext = path.join(sandbox, 'extension');
  fs.mkdirSync(ext);
  const zip = path.resolve(process.argv[2] || 'dist/karaoke-live.zip');
  execFileSync('python', ['-c', 'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zip, ext]);
  const context = await chromium.launchPersistentContext(path.join(sandbox, 'profile'), {
    headless: true,
    executablePath: process.env.KARAOKE_BROWSER_PATH,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  try {
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const id = new URL(worker.url()).host;
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/popup.html`);
    if (!(await page.getByText('เริ่มคาราโอเกะ').count())) throw Error('Popup start button missing');
    await page.goto(`chrome-extension://${id}/studio.html`);
    if (!(await page.getByText('แยกเสียงจากไฟล์เพลง').count())) throw Error('Studio missing');
    await page.locator('.seg-btn[data-mode="six"]').click();
    const coreModel = path.resolve('.runtime/demucs/htdemucs_6s_core.onnx');
    await page.locator('#importSix').setInputFiles(coreModel);
    await page.waitForFunction(() => document.querySelector('#sepStatus').textContent.includes('พร้อมใช้งานโหมด 6 แทร็กแล้ว'), null, { timeout: 60000 });
    const model = await page.evaluate(async () => { const m=await window.KaraokeModelStore.getModel('six');return {size:m.size,sha256:m.sha256}; });
    if(model.sha256 !== '94554f47ec046069278be7c5ac4bcdbd1b46ff07b709c835ce4e66d51096a6ca') throw Error('Wrong six-stem model hash');
    await page.locator('#importSix').setInputFiles({name:'wrong.onnx',mimeType:'application/octet-stream',buffer:Buffer.alloc(2*1024*1024)});
    await page.waitForFunction(() => document.querySelector('#sixNoticeText').textContent.includes('นำเข้าไม่สำเร็จ'), null, { timeout: 30000 });
    const preserved = await page.evaluate(async () => (await window.KaraokeModelStore.getModel('six')).sha256);
    if(preserved !== model.sha256) throw Error('Invalid import overwrote the working model');
    const hd = await page.evaluate(async () => { const m=await window.KaraokeModelStore.downloadModel('hd');return {size:m.size,sha256:m.sha256}; });
    if(hd.sha256 !== '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc') throw Error('HD download checksum mismatch');
    console.log(`Release ZIP loads in isolated Edge; popup, studio, six-stem import and HD model download work (ID: ${id})`);
  } finally { await context.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
