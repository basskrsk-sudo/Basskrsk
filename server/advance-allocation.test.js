'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {allocate,reverse}=require('./advance-allocation');
test('opt-in only and partial coverage',()=>{
 assert.deepEqual(allocate({balance:3000,commission:75}),{covered:0,payable:75,balance:3000});
 assert.deepEqual(allocate({enabled:true,balance:3000,commission:75}),{covered:75,payable:0,balance:2925});
 assert.deepEqual(allocate({enabled:true,balance:30,commission:75}),{covered:30,payable:45,balance:0});
 assert.deepEqual(allocate({enabled:true,balance:0,commission:75}),{covered:0,payable:75,balance:0});
});
test('refund restores only covered commission',()=>{
 assert.deepEqual(reverse({covered:30,payable:45,refundedCommission:50}),{cashCorrection:45,restoreAdvance:5});
 assert.deepEqual(reverse({covered:30,payable:45,refundedCommission:75}),{cashCorrection:45,restoreAdvance:30});
 assert.throws(()=>reverse({covered:30,payable:45,refundedCommission:76}));
 assert.throws(()=>allocate({enabled:true,balance:-1,commission:75}));
 assert.throws(()=>allocate({enabled:true,balance:1.5,commission:75}));
});
