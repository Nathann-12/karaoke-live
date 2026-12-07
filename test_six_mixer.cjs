const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
let Mixer;
const posted = [];
const context={ AudioWorkletProcessor: class { constructor() { this.port={postMessage(msg){ posted.push(msg); }}; } },
  registerProcessor(name,klass) { Mixer=klass; }, Float32Array,Int32Array,ArrayBuffer,DataView,Math,Number };
vm.runInNewContext(fs.readFileSync('extension/live-mixer.js','utf8'),context);
const mixer=new Mixer({processorOptions:{mode:'six',mix:[1,1,1,1,1,1]}});
assert.equal(mixer.stemCount,6);
const delay=mixer.delayFrames;
for(const stem of [0,1,2,4,5]) {
  mixer.mix=[1,1,1,1,1,1]; mixer.mix[stem]=0; mixer.gains=mixer.mix.slice(); mixer.frame=delay; mixer.blend=1;
  for(let i=0;i<128;i++) { mixer.dry[0][i]=.8; mixer.dry[1][i]=.8; mixer.timestamps[i]=i; mixer.stems[stem*2][i]=.2; mixer.stems[stem*2+1][i]=.2; }
  const out=[new Float32Array(128),new Float32Array(128)];
  mixer.process([[new Float32Array(128),new Float32Array(128)]],[out]);
  assert.ok(Math.abs(out[0][127]-.6)<.0001,`stem ${stem} mute yielded ${out[0][127]}`);
}

function capturePacketMask(mix) {
  posted.length = 0;
  const m = new Mixer({ processorOptions: { mode: 'six', mix: mix.slice() } });
  const inBlock = [new Float32Array(128), new Float32Array(128)];
  const outBlock = [new Float32Array(128), new Float32Array(128)];
  for (let b = 0; b < 4; b++) m.process([[inBlock[0], inBlock[1]]], [outBlock]);
  const pkt = posted.find((x) => x instanceof ArrayBuffer);
  assert.ok(pkt, `expected packet for mix ${JSON.stringify(mix)}`);
  return new DataView(pkt).getUint32(4, true);
}

assert.equal(capturePacketMask([1, 1, 1, 1, 1, 1]), 0, 'all stems at 100% must emit mask 0');
for (const stem of [0, 1, 2, 3, 4, 5]) {
  const mix = [1, 1, 1, 1, 1, 1];
  mix[stem] = 0.2;
  const mask = capturePacketMask(mix);
  assert.ok(mask >= 1 && mask <= 7, `stem ${stem} lowered emitted invalid mask ${mask}`);
}
const combinedMask = capturePacketMask([1, 1, 0, 1, 1, 0.22]);
assert.ok(combinedMask >= 1 && combinedMask <= 7, `combined guitar/piano mix emitted invalid mask ${combinedMask}`);
console.log('Six-stem mixer applies drums, bass, vocal, guitar and piano mute and emits valid masks: OK');
