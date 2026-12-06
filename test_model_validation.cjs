const assert = require('node:assert/strict');
global.crypto = require('node:crypto').webcrypto;
const store = require('./extension/model-store.js');
(async()=>{
  const file={size:2*1024*1024,name:'wrong.onnx',arrayBuffer:async()=>new ArrayBuffer(2*1024*1024)};
  await assert.rejects(store.importModelFile('six',file), /โมเดล|SHA-256/);
  console.log('wrong model rejected before saving');
})().catch(e=>{console.error(e);process.exitCode=1});
