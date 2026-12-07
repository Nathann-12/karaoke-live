const assert=require('node:assert/strict');
const { PerformancePolicy, VideoLoadPolicy }=require('./extension/performance-policy.js');
const policy=new PerformancePolicy(5851);
policy.add(6500); assert.equal(policy.slow,false);
policy.add(6300); assert.equal(policy.slow,true);
policy.add(3200); assert.equal(policy.slow,false);
policy.add(NaN); assert.equal(policy.slow,false);
console.log('Sustained overload warning and recovery: OK');

const video = new VideoLoadPolicy();
assert.equal(video.add(0.6), undefined);
assert.equal(video.add(1), undefined, 'ignore an isolated miss');
assert.equal(video.add(0.8), undefined);
assert.equal(video.add(0.8), true, 'reduce video capture under sustained audio pressure');
for (let i = 0; i < 7; i++) assert.equal(video.add(1), undefined);
assert.equal(video.add(0.95), undefined, 'partial recovery must not restore full video rate');
for (let i = 0; i < 7; i++) assert.equal(video.add(1), undefined);
assert.equal(video.add(1), false, 'restore full video rate after sustained recovery');
console.log('Video rate adapts without oscillating when audio coverage fluctuates');
