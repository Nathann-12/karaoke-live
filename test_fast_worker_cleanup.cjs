const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const dsp = require('./extension/dsp.js');

function fixture(fail) {
  const workers = [];
  const ctx = vm.createContext({
    setTimeout, clearTimeout, performance, ArrayBuffer, Float32Array, DataView,
    KaraokeDSP: dsp,
    Worker: class {
      constructor() { workers.push(this); }
      postMessage(message) {
        if (message.type === 'init') {
          this.name = message.modelUrl.split('/').pop();
          if (this.name === 'vocals.onnx') this.finish();
        } else if (message.type === 'run') {
          this.runs = (this.runs || 0) + 1;
          queueMicrotask(() => this.onmessage({ data: {
            type: 'done', id: message.id, out: new Float32Array(1024).buffer,
          } }));
        }
      }
      finish() {
        queueMicrotask(() => this.onmessage({ data: this.name === fail
          ? { type: 'error', message: 'model failed' } : { type: 'ready' } }));
      }
      terminate() { this.closed = true; }
    },
  });
  vm.runInContext(fs.readFileSync('extension/browser-engine.js', 'utf8'), ctx);
  return { engine: ctx.KaraokeBrowserEngine, workers };
}

function input(frame, mask) {
  const buffer = new ArrayBuffer(8 + 1024 * 4);
  const header = new DataView(buffer);
  header.setInt32(0, frame, true);
  header.setUint32(4, mask, true);
  return buffer;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  {
    const { engine, workers } = fixture('vocals.onnx');
    await assert.rejects(engine.createFastBrowserAdapter(), /model failed/);
    assert.equal(workers.length, 1);
    assert.ok(workers[0].closed);
  }
  {
    const { engine, workers } = fixture();
    const emitted = [];
    const adapter = await engine.createFastBrowserAdapter({ onStemPacket: (_buffer, mask) => emitted.push(mask) });
    assert.deepEqual(workers.map(worker => worker.name), ['vocals.onnx']);
    adapter.send(input(0, 4)); await tick();
    adapter.send(input(512, 7)); await tick();
    assert.deepEqual(workers.map(worker => worker.name), ['vocals.onnx', 'drums.onnx']);
    adapter.send(input(1024, 7)); await tick();
    assert.equal(workers[0].runs, 3, 'vocal inference must keep running while the new stem loads');
    assert.deepEqual(emitted, [0, 4, 4], 'partial results must carry their actual mask');
    workers[1].finish(); await tick();
    adapter.send(input(1536, 7)); await tick();
    assert.equal(workers[2].name, 'bass.onnx');
    workers[2].finish(); await tick();
    adapter.send(input(2048, 7)); await tick();
    adapter.send(input(2560, 4)); await tick();
    assert.deepEqual(emitted.slice(-3), [4, 5, 7], 'mask follows the delayed output, not the requested mix');
    const drumRuns = workers[1].runs;
    adapter.send(input(3072, 4)); await tick();
    assert.equal(workers[1].runs, drumRuns, 'unused stems must not do inference');
    await adapter.close();
    assert.ok(workers.every(worker => worker.closed));
  }
  {
    const { engine, workers } = fixture();
    const adapter = await engine.createFastBrowserAdapter();
    adapter.send(input(0, 7)); await tick();
    await adapter.close();
    await tick();
    assert.deepEqual(workers.map(worker => worker.closed), [true, true], 'close also cancels warming workers');
  }
  {
    // Verify idle optional branches (drums/bass) are terminated to reclaim RAM, while vocals stays warm, and respawn cleanly on demand.
    let fakeNow = 1000;
    const workers = [];
    const ctx = vm.createContext({
      setTimeout, clearTimeout,
      performance: { now: () => fakeNow },
      ArrayBuffer, Float32Array, DataView,
      KaraokeDSP: dsp,
      Worker: class {
        constructor() { workers.push(this); }
        postMessage(message) {
          if (message.type === 'init') {
            this.name = message.modelUrl.split('/').pop();
            queueMicrotask(() => this.onmessage({ data: { type: 'ready' } }));
          } else if (message.type === 'run') {
            this.runs = (this.runs || 0) + 1;
            queueMicrotask(() => this.onmessage({ data: {
              type: 'done', id: message.id, out: new Float32Array(1024).buffer,
            } }));
          }
        }
        terminate() { this.closed = true; }
      },
    });
    vm.runInContext(fs.readFileSync('extension/browser-engine.js', 'utf8'), ctx);
    const adapter = await ctx.KaraokeBrowserEngine.createFastBrowserAdapter({ idleBranchMs: 5000 });
    adapter.send(input(0, 7)); await tick(); // loads drums
    adapter.send(input(512, 7)); await tick(); // loads bass
    adapter.send(input(1024, 7)); await tick(); // runs all 3
    assert.equal(workers.length, 3);
    // Return to karaoke-only (mask=4) and advance clock past idleBranchMs
    fakeNow += 6000;
    adapter.send(input(1536, 4)); await tick();
    assert.equal(workers[0].closed, undefined, 'vocals worker must remain warm');
    assert.equal(workers[1].closed, true, 'idle drums worker must be closed to reclaim RAM');
    assert.equal(workers[2].closed, true, 'idle bass worker must be closed to reclaim RAM');
    // Request 4-stem again -> drums respawns cleanly
    fakeNow += 500;
    adapter.send(input(2048, 7)); await tick();
    assert.equal(workers.length, 4);
    assert.equal(workers[3].name, 'drums.onnx');
    await adapter.close();
  }
  console.log('Fast starts one worker, adds stems without blocking vocals, reclaims idle RAM, and closes every worker');
})().catch(error => { console.error(error); process.exitCode = 1; });
