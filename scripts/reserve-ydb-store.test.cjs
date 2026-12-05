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
