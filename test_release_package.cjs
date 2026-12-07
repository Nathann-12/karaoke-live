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
  const bundledSix = fs.existsSync(path.join(ext, 'models/six/bundle.json'));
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
    await page.setViewportSize({ width: 360, height: 720 });
    await page.goto(`chrome-extension://${id}/popup.html`);
    if (!(await page.getByRole('button', { name: 'Start Karaoke' }).count())) throw Error('Popup start button missing');
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error('Popup text overflows');
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.goto(`chrome-extension://${id}/studio.html`);
    if (!(await page.getByRole('heading', { name: 'Studio', exact: true }).count())) throw Error('Studio missing');
    await page.locator('.seg-btn[data-mode="six"]').click();
    if (bundledSix) {
      await page.getByText('The six-stem model is included and ready to use.').waitFor({ state: 'attached' });
      if (await page.locator('#sixSetupBanner').isVisible()) throw Error('Studio asked to import the bundled model');
    } else {
      const coreModel = path.resolve('.runtime/demucs/htdemucs_6s_core.onnx');
      await page.locator('#importSix').setInputFiles(coreModel);
      await page.getByText('Six-stem mode is ready.').waitFor({ timeout: 60000 });
    }
    const model = await page.evaluate(async () => { const m=await window.KaraokeModelStore.getModel('six');return {size:m.size,sha256:m.sha256,source:m.source}; });
    if(model.sha256 !== '94554f47ec046069278be7c5ac4bcdbd1b46ff07b709c835ce4e66d51096a6ca') throw Error('Wrong six-stem model hash');
    if (bundledSix && model.source !== 'bundled') throw Error('Fresh install did not use the included model');
    const failedImport = await page.evaluate(async () => {
      const bad = new File([new Uint8Array(2 * 1024 * 1024)], 'wrong.onnx');
      try { await window.KaraokeModelStore.importModelFile('six', bad); return false; }
      catch (error) { return /verification failed/i.test(error.message); }
    });
    if (!failedImport) throw Error('Invalid six-stem model was not rejected');
    const preserved = await page.evaluate(async () => (await window.KaraokeModelStore.getModel('six')).sha256);
    if(preserved !== model.sha256) throw Error('Invalid import overwrote the working model');
    if (bundledSix && process.env.KARAOKE_SMOKE_INFERENCE === '1') {
      const rate = 44100;
      const frames = rate * 2;
      const wav = Buffer.alloc(44 + frames * 2);
      wav.write('RIFF');
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(rate, 24);
      wav.writeUInt32LE(rate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36);
      wav.writeUInt32LE(frames * 2, 40);
      for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 220 * i / rate)), 44 + i * 2);
      await page.locator('#audioFile').setInputFiles({ name: 'release-smoke.wav', mimeType: 'audio/wav', buffer: wav });
      await page.getByRole('button', { name: 'Separate', exact: true }).click();
      await page.waitForFunction(() => !document.querySelector('#separateBtn').disabled, null, { timeout: 120000 });
      const status = await page.locator('#sepStatus').innerText();
      if (!status.startsWith('Separation complete.')) throw Error(status);
      if (await page.locator('#stemList .stem-row').count() !== 6) throw Error('Expected six stems in the mixer');
      console.log('Bundled six-stem model separated audio through the Studio UI without an import');
    }
    const hd = await page.evaluate(async () => { const m=await window.KaraokeModelStore.downloadModel('hd');return {size:m.size,sha256:m.sha256}; });
    if(hd.sha256 !== '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc') throw Error('HD download checksum mismatch');
    console.log(`Release ZIP: English popup and Studio, six-stem ${bundledSix ? 'bundle' : 'import'}, and HD download passed (ID: ${id})`);
  } finally { await context.close(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
