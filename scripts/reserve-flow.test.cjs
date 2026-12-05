'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createReserveFlow}=require('./reserve-flow.cjs');
const id='payment-123456',code='EM-'+'a'.repeat(32);
const payment={id,test:true,status:'succeeded',paid:true,amount:{currency:'RUB',value:'250.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:code,point_id:'p1',items:'[]'}};
test('verified payment, deduplication and independent notification failure',async()=>{
 const rows=new Map(),errors=[];let calls=0;
 const flow=createReserveFlow({expectedTest:true,store:{async insertIfAbsent(k,v){if(rows.has(k))return false;rows.set(k,v);return true;}},notify:async()=>{calls++;throw Error('offline');},fetchPayment:async()=>payment,reportError:e=>errors.push(e)});
 assert.equal((await flow.attempt(code,{point:'p1',amount:'250.00'})).recorded,true);
 assert.equal((await flow.confirm(id)).confirmed,true);
 assert.equal((await flow.confirm(id)).duplicate,true);
 assert.equal(calls,2);assert.equal(rows.size,2);assert.ok(errors.length);
});
test('pending payment does not notify',async()=>{
 const flow=createReserveFlow({expectedTest:true,store:{insertIfAbsent(){throw Error('unexpected');}},notify(){throw Error('unexpected');},fetchPayment:async()=>({...payment,status:'pending'})});
 assert.deepEqual(await flow.confirm(id),{confirmed:false});
});
