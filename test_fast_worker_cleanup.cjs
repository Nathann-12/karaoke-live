const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const workers = [];
const ctx = vm.createContext({
  setTimeout,
  clearTimeout,
  KaraokeDSP: {},
  Worker: class {
    constructor() { workers.push(this); }
    postMessage({ modelUrl }) {
      queueMicrotask(() => {
        if (this.closed) return;
        if (modelUrl.endsWith('bass.onnx')) {
          this.onmessage({ data: { type: 'error', message: 'bad bass model' } });
        } else if (modelUrl.endsWith('drums.onnx')) {
          this.onmessage({ data: { type: 'ready' } });
        }
        // Simulate a third branch that is still loading when the bass branch fails.
      });
    }
    terminate() { this.closed = true; }
  },
});
vm.runInContext(fs.readFileSync('extension/browser-engine.js', 'utf8'), ctx);

(async () => {
  await assert.rejects(ctx.KaraokeBrowserEngine.createFastBrowserAdapter(), /bad bass model/);
  assert.equal(workers.length, 3);
  assert.ok(workers.every(worker => worker.closed), 'failure must stop ready, failed and still-loading workers');
  console.log('Fast startup terminates all workers after a model fails');
})().catch(error => { console.error(error); process.exitCode = 1; });
