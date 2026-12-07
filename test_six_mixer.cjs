const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
let Mixer;
const context={ AudioWorkletProcessor: class { constructor() { this.port={postMessage(){}}; } },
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
console.log('Six-stem mixer applies drums, bass, vocal, guitar and piano mute: OK');
