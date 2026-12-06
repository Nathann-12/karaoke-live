const assert=require('node:assert/strict');
const { PerformancePolicy }=require('./extension/performance-policy.js');
const policy=new PerformancePolicy(5851);
policy.add(6500); assert.equal(policy.slow,false);
policy.add(6300); assert.equal(policy.slow,true);
policy.add(3200); assert.equal(policy.slow,false);
policy.add(NaN); assert.equal(policy.slow,false);
console.log('Sustained overload warning and recovery: OK');
