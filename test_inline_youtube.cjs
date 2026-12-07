// Isolated browser: validates the inline overlay on a real public YouTube player.
const { chromium }=require(process.env.KARAOKE_PLAYWRIGHT || 'playwright');
const path=require('node:path');
const fs=require('node:fs');
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.KARAOKE_BROWSER_PATH,args:['--autoplay-policy=no-user-gesture-required']});
  try {
    const page=await browser.newPage({viewport:{width:1280,height:900}});
    await page.addInitScript({content:"chrome.runtime={id:'test',onMessage:{addListener(){}}};\n"+fs.readFileSync(path.join(__dirname,'extension/inline-sync.js'),'utf8')});
    await page.goto('https://www.youtube.com/watch?v=OCAB7t-naJo',{waitUntil:'domcontentloaded',timeout:30000});
    await page.waitForSelector('#movie_player video',{timeout:20000});
    await page.locator('#movie_player video').evaluate(async video=>{video.muted=true;await video.play();});
    await page.evaluate(()=>{
      localStorage.setItem('karaoke_inline_sync_offset_ms_v1', '-450');
      globalThis.__karaokeInlineSync.start(2500, { mode: 'hd' });
    });
    const offsetButton = page.locator('.karaoke-offset-btn');
    if (!(await offsetButton.innerText()).includes('2.51')) throw Error('Previous shared offset must not change the default');
    await page.waitForFunction(()=>document.querySelector('.karaoke-inline-wait')?.hidden,{timeout:15000});
    const state=await page.evaluate(()=>{
      const canvas=document.querySelector('.karaoke-inline-layer canvas');
      const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
      const bounds=canvas.getBoundingClientRect();
      const player=document.querySelector('#movie_player').getBoundingClientRect();
      // A canvas can decode frames correctly while its parent collapses or
      // places it behind YouTube's original video. Check the visible layer.
      canvas.style.pointerEvents='auto';
      const visible=[0.3,0.5,0.7].some(x=>
        document.elementFromPoint(bounds.left+bounds.width*x,bounds.top+bounds.height*0.5)===canvas);
      canvas.style.removeProperty('pointer-events');
      return {width:canvas.width,height:canvas.height, nonzero:pixels.some((value,index)=>index%4!==3&&value>0),
              visible,coversPlayer:bounds.width>=player.width*.95&&bounds.height>=player.height*.95,
              pointer:getComputedStyle(canvas.parentElement).pointerEvents,
              controls:!!document.querySelector('.ytp-chrome-bottom'),
              waiting:getComputedStyle(document.querySelector('.karaoke-inline-wait')).display};
    });
    if(!state.nonzero||!state.visible||!state.coversPlayer||state.pointer!=='none'||!state.controls||state.waiting!=='none') {
      throw Error(JSON.stringify(state));
    }
    await page.evaluate(() => {
      const canvas = document.querySelector('.karaoke-inline-layer canvas');
      const ctx = canvas.getContext('2d');
      const draw = ctx.drawImage.bind(ctx);
      window.syncTestDraws = 0;
      ctx.drawImage = (...args) => { window.syncTestDraws++; draw(...args); };
    });
    // Let the delayed video reach steady playback before simulating a rendition switch.
    await page.waitForFunction(() => window.syncTestDraws >= 12, null, { timeout: 15000 });
    await page.evaluate(() => {
      const video = document.querySelector('#movie_player video');
      window.syncTestDraws = 0;
      Object.defineProperties(video, {
        videoWidth: { configurable: true, get: () => 320 },
        videoHeight: { configurable: true, get: () => 180 },
      });
      window.syncTestSourceFrames = 0;
      const trackSource = () => {
        if (++window.syncTestSourceFrames < 24) video.requestVideoFrameCallback(trackSource);
      };
      video.requestVideoFrameCallback(trackSource);
    });
    await page.waitForFunction(() => window.syncTestDraws >= 4 || window.syncTestSourceFrames >= 24,
      null, { timeout: 15000 });
    if (await page.evaluate(() => window.syncTestDraws < 4)) {
      throw Error('The delayed picture stopped while source frames were still advancing');
    }
    await page.locator('#movie_player video').evaluate(video => {
      delete video.videoWidth;
      delete video.videoHeight;
      video.currentTime += 8;
    });
    await page.waitForFunction(() => !document.querySelector('.karaoke-inline-wait')?.hidden);
    await page.waitForFunction(() => document.querySelector('.karaoke-inline-wait')?.hidden, null, { timeout: 15000 });
    const syncControls = page.getByRole('group', { name: 'ซิงก์ภาพ' });
    await syncControls.getByText('ซิงก์อัตโนมัติ', { exact: true }).waitFor();
    await page.getByTitle('ให้ภาพช้าลง 50 ms (กด Shift ค้าง = 200 ms)').click();
    if (!(await offsetButton.innerText()).includes('(+50ms)')) throw Error('HD offset not applied');
    await syncControls.getByText('ชดเชยเอง', { exact: true }).waitFor();
    await page.evaluate(() => globalThis.__karaokeInlineSync.start(6500, { mode: 'six' }));
    if (!(await offsetButton.innerText()).includes('6.51')) throw Error('HD offset leaked into six-stem mode');
    await page.evaluate(() => globalThis.__karaokeInlineSync.start(2500, { mode: 'hd' }));
    if (!(await offsetButton.innerText()).includes('(+50ms)')) throw Error('HD offset was not remembered');
    await offsetButton.click();
    if (!(await offsetButton.innerText()).includes('2.51')) throw Error('Could not restore automatic sync');
    await page.waitForFunction(() => document.querySelector('.karaoke-inline-wait')?.hidden, null, { timeout: 15000 });
    const startDelay = await page.evaluate(() => {
      const ctx = document.querySelector('.karaoke-inline-layer canvas').getContext('2d');
      const draw = ctx.drawImage.bind(ctx);
      window.adaptiveDraws = 0;
      ctx.drawImage = (...args) => { window.adaptiveDraws++; draw(...args); };
      globalThis.__karaokeInlineSync.updateDelay(2500, 180);
      return document.querySelector('.karaoke-offset-btn').textContent;
    });
    if (!startDelay.includes('2.51')) throw Error('Latency update jumped instantly');
    await syncControls.getByText('กำลังปรับ', { exact: true }).waitFor();
    await page.waitForFunction(() => window.adaptiveDraws >= 4, null, { timeout: 1000 });
    await page.waitForFunction(() => document.querySelector('.karaoke-offset-btn').textContent.includes('2.69'), null, { timeout: 4000 });
    await syncControls.getByText('ซิงก์อัตโนมัติ', { exact: true }).waitFor();
    await page.evaluate(()=>globalThis.__karaokeInlineSync.stop());
    if(await page.locator('.karaoke-inline-layer').count()) throw Error('overlay not removed');
    console.log('Real YouTube player: delayed frames, quality change, seek recovery, controls and cleanup passed',state.width+'x'+state.height);
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
