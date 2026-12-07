const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const calls=[];
const chrome={
  runtime:{getURL:p=>'chrome-extension://test/'+p, getContexts:async()=>[{}],onMessage:{addListener(){}},
    sendMessage:async msg=>{calls.push(['runtime',msg]); return msg.type==='status'?{active:false}:{active:true,syncVideo:true,mode:'hd'};}},
  offscreen:{createDocument:async()=>{}},
  tabCapture:{getMediaStreamId:async()=> 'stream-id'},
  scripting:{executeScript:async args=>calls.push(['inject',args])},
  tabs:{sendMessage:async (...args)=>{calls.push(['tab',...args]);return {ok:true};}},
  windows:{create:()=>{throw Error('unexpected extra window');}}
};
const context=vm.createContext({chrome});
vm.runInContext(fs.readFileSync('extension/background.js','utf8'),context);
(async()=>{
  const first=vm.runInContext("route({type:'start',tabId:17,mode:'hd',syncVideo:true})",context);
  const second=await vm.runInContext("route({type:'start',tabId:18,mode:'hd',syncVideo:true})",context);
  assert.equal(second.active,false,'concurrent start must not take over the audio session');
  const result=await first;
  assert.equal(result.active,true);
  const audio=calls.find(x=>x[0]==='runtime'&&x[1].type==='start')[1];
  assert.equal(audio.inlineVideo,true);
  assert.equal(calls.find(x=>x[0]==='inject')[1].files[0],'inline-sync.js');
  assert.equal(calls.find(x=>x[0]==='tab')[2].delay,2500);
  assert.equal(calls.find(x=>x[0]==='tab')[2].mode,'hd');
  assert.equal(calls.filter(x=>x[0]==='runtime'&&x[1].type==='start').length,1);
  console.log('Inline route starts without a separate window: OK');
})().catch(error=>{console.error(error);process.exitCode=1;});
