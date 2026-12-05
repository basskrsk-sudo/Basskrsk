'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createStore}=require('./reserve-ydb-store.cjs');
const key='attempt:EM-'+'a'.repeat(32);
test('parameterized insert and duplicate verification',async()=>{
 let calls=0;
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   assert.equal(p.$key,key);
   if(q.includes('INSERT')){if(calls++)throw Object.assign(Error('duplicate'),{code:400120});return {};}
   return {resultSets:[{rows:[{}]}]};
 }})};
 const store=createStore(pool,{utf8:x=>x});
 assert.equal(await store.insertIfAbsent(key,{key}),true);
 assert.equal(await store.insertIfAbsent(key,{key}),false);
});
test('storage outage is not treated as duplicate',async()=>{
 const store=createStore({withSessionRetry:async()=>{throw Error('offline');}},{utf8:x=>x});
 await assert.rejects(store.insertIfAbsent(key,{key}),/offline/);
});

test('SDK v5 PreconditionFailed class exposes status on constructor, not instance',async()=>{
 class PreconditionFailed extends Error {static status=400120;}
 const conflict=new PreconditionFailed('duplicate key');
 assert.equal(conflict.status,undefined);
 assert.equal(conflict.code,undefined);
 let reads=0;
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   assert.equal(p.$key,key);
   if(q.includes('INSERT'))throw conflict;
   reads++;
   return {resultSets:[{rows:[{}]}]};
 }})};
 const store=createStore(pool,{utf8:x=>x});
 assert.equal(await store.insertIfAbsent(key,{key}),false);
 assert.equal(reads,1);
});
test('precondition failure without a matching row must propagate',async()=>{
 class PreconditionFailed extends Error {static status=400120;}
 const conflict=new PreconditionFailed('precondition failed');
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q)=>{
   if(q.includes('INSERT'))throw conflict;
   return {resultSets:[{rows:[]}]};
 }})};
 const store=createStore(pool,{utf8:x=>x});
 await assert.rejects(store.insertIfAbsent(key,{key}),e=>e===conflict);
});
test('another SDK error must not trigger duplicate lookup',async()=>{
 class Unauthorized extends Error {static status=400020;}
 const error=new Unauthorized('unauthorized');
 let reads=0;
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q)=>{
   if(q.includes('INSERT'))throw error;
   reads++;
   return {resultSets:[{rows:[{}]}]};
 }})};
 const store=createStore(pool,{utf8:x=>x});
 await assert.rejects(store.insertIfAbsent(key,{key}),e=>e===error);
 assert.equal(reads,0);
});
