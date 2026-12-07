// Browser media test with a generated video stream; no user tabs or audio devices.
const { chromium } = require(process.env.KARAOKE_PLAYWRIGHT || 'playwright');
const path = require('path');
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.KARAOKE_BROWSER_PATH, args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><title>Sync sandbox</title>');
    await page.evaluate(() => {
      window.chrome = { runtime: { onConnect: { addListener() {} }, onMessage: { addListener() {} }, getURL(x) { return x; } } };
    });
    await page.addScriptTag({ path: path.join(__dirname, 'extension/sync-buffer.js') });
    await page.addScriptTag({ path: path.join(__dirname, 'extension/offscreen.js') });
    const result = await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
      const ctx = canvas.getContext('2d'); ctx.fillStyle='red'; ctx.fillRect(0,0,160,90);
      const stream = canvas.captureStream(10);
      const current = {}; session = current;
      let frames = 0; let first = 0; const t0 = performance.now();
      viewerPort = { postMessage(x) { if(x.type === 'frame' && x.data.startsWith('data:image/webp')) { frames++; first ||= performance.now()-t0; } } };
      await startVideo(current, stream);
      const draw = setInterval(() => { ctx.fillStyle = `hsl(${performance.now()%360},100%,50%)`; ctx.fillRect(0,0,160,90); }, 80);
      await new Promise(resolve => setTimeout(resolve, 4500));
      clearInterval(draw); clearInterval(current.videoTimer); current.videoBuffer.clear(); current.videoElement.pause(); stream.getTracks().forEach(t=>t.stop()); session=undefined;
      return { frames, first };
    });
    if (result.frames < 5 || result.first < 2400 || result.first > 4000) throw Error(JSON.stringify(result));
    console.log(`Synthetic video: ${result.frames} frames, first frame after ${Math.round(result.first)} ms`);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
