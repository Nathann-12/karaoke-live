const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
async function run(failCapture, failAfterModel = false) {
  let captured = false, closed = 0, stopped = 0;
  const ctx = { console, setTimeout, clearTimeout, performance,
    WebSocket: class { static OPEN = 1 },
    chrome: { runtime: { id:'test', getURL:x=>x, onConnect:{addListener(){}}, onMessage:{addListener(){}}, sendMessage:()=>Promise.resolve() } },
    navigator: { mediaDevices: { getUserMedia: async () => {
      captured = true;
      if (failCapture) throw Error('capture failed');
      return { getTracks:()=>[{stop(){stopped++}}], getAudioTracks:()=>[{addEventListener(){}}] };
    } } },
    KaraokeBrowserEngine: { createBrowserSession: async () => {
      assert.ok(captured, 'capture token must be consumed before loading the model');
      if (!failAfterModel) throw Error('model failed');
      return {delayMs:2500, deadlineMs:1000, backend:'test', close: async()=>{closed++}};
    } },
    AudioContext: class { constructor() { throw Error('audio setup failed'); } },
  };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync('extension/offscreen.js','utf8'),ctx);
  const result = await vm.runInContext("start('token',12,false,'hd',false,'browser')",ctx);
  assert.equal(result.active,false);
  if (failAfterModel) { assert.match(result.error,/audio setup failed/); assert.equal(stopped,1); assert.equal(closed,1,'prepared model must be closed on failure'); }
  else if (!failCapture) { assert.match(result.error,/model failed/); assert.equal(stopped,1,'captured track must be stopped on failure'); }
  else { assert.match(result.error,/capture failed/); assert.equal(closed,0); }
}
(async()=>{await run(false); await run(true); await run(false,true); console.log('startup capture order and cleanup passed')})().catch(e=>{console.error(e);process.exitCode=1});
