const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
class Socket {
  static OPEN=1;
  constructor(){ this.handlers={}; this.readyState=1; setTimeout(()=>this.emit('message',{data:'loading:six'}),1); setTimeout(()=>this.emit('message',{data:'ready:six'}),20); }
  addEventListener(k,fn){(this.handlers[k] ||= []).push(fn)}
  removeEventListener(k,fn){this.handlers[k]=(this.handlers[k]||[]).filter(x=>x!==fn)}
  emit(k,event){for(const fn of [...(this.handlers[k]||[])])fn(event)}
  close(){this.closed=true}
}
const ctx={console,setTimeout,clearTimeout,WebSocket:Socket,chrome:{runtime:{getURL:x=>x,onConnect:{addListener(){}},onMessage:{addListener(){}}}}};
vm.createContext(ctx);vm.runInContext(fs.readFileSync('extension/offscreen.js','utf8'),ctx);
(async()=>{const current={};ctx.current=current; await vm.runInContext("connect(current, 'ws://test', 10)",ctx);assert.equal(current.mode,'six'); console.log('six-stem warmup progress keeps connection alive')})().catch(e=>{console.error(e);process.exitCode=1});
