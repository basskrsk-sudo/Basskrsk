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

test('test journal uses only prefixed keys and explicitly marked payloads',async()=>{
 const rows=new Map();
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   if(q.includes('INSERT')){
     if(rows.has(p.$key))throw Object.assign(Error('duplicate'),{code:400120});
     rows.set(p.$key,JSON.parse(p.$payload));
     return {};
   }
   return {resultSets:[{rows:rows.has(p.$key)?[{}]:[]}]};
 }})};
 const live=createStore(pool,{utf8:x=>x}),testStore=createStore(pool,{utf8:x=>x},{testNamespace:true});
 assert.equal(await testStore.insertIfAbsent(key,{key}),true);
 assert.equal(await testStore.insertIfAbsent(key,{key}),false);
 assert.deepEqual(rows.get('test:'+key),{key:'test:'+key,test:true});
 assert.equal(rows.has(key),false);
 await assert.rejects(live.insertIfAbsent(key,{key,test:true}),/test namespace/);
 assert.equal(await live.insertIfAbsent(key,{key}),true);
 assert.equal(rows.size,2);
});


test('journal audit reads indexed keys only, separates namespaces and caps counts',async()=>{
 const rows=['attempt:EM-'+'a'.repeat(32),'paid:payment-123456','test:attempt:EM-'+'a'.repeat(32),'test:paid:payment-123456',...Array.from({length:105},(_,i)=>'paid:synthetic-'+i)];
 const calls=[];
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   calls.push(q);
   assert.match(q,/SELECT event_key FROM reserve_events/);
   assert.doesNotMatch(q,/\b(INSERT|UPSERT|UPDATE|DELETE|payload)\b/i);
   const found=p.$key!==undefined?rows.filter(k=>k===p.$key):rows.filter(k=>k>=p.$start&&k<p.$end).sort().slice(0,101);
   return {resultSets:[{rows:found.map(k=>({key:k}))}]};
 }})};
 const {auditJournal}=require('./reserve-ydb-store.cjs');
 const typed={utf8:x=>x};
 assert.deepEqual(await auditJournal(pool,typed,{order:'EM-'+'a'.repeat(32),paymentId:'payment-123456'}),{
   liveAttempts:{count:1,more:false},livePaid:{count:100,more:true},testAttempts:{count:1,more:false},testPaid:{count:1,more:false},attemptRecorded:true,paymentRecorded:true
 });
 assert.equal(calls.length,6);
 assert.equal((await auditJournal(pool,typed,{paymentId:'missing-123456'})).paymentRecorded,false);
 await assert.rejects(auditJournal(pool,typed,{paymentId:'bad; DELETE'}),/Invalid payment ID/);
 await assert.rejects(auditJournal(pool,typed,{order:'not-an-order'}),/Invalid order/);
});
test('journal audit rejects an unexpected query response rather than reporting zero',async()=>{
 const {auditJournal}=require('./reserve-ydb-store.cjs');
 const pool={withSessionRetry:fn=>fn({executeQuery:async()=>({})})};
 await assert.rejects(auditJournal(pool,{utf8:x=>x}),/Unexpected query result/);
});

test('period reconciliation looks up only exact live keys in one bounded parameterized read',async()=>{
 const {lookupJournalPresence}=require('./reserve-ydb-store.cjs');
 const present='paid:payment-123456',absent=key;
 let calls=0;
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   calls++;
   assert.equal(q,(["DECLARE $k0 AS Utf8;","DECLARE $k1 AS Utf8;","SELECT event_key FROM reserve_events WHERE event_key=$k0;","SELECT event_key FROM reserve_events WHERE event_key=$k1;"]).join(' '));
   assert.deepEqual(p,{'$k0':present,'$k1':absent});
   assert.doesNotMatch(q,/payload|INSERT|UPSERT|UPDATE|DELETE/);
   return {resultSets:[{rows:[{}]},{rows:[]}]};
 }})};
 const typed={utf8:x=>x};
 assert.deepEqual(await lookupJournalPresence(pool,typed,[present,absent,present]),new Map([[present,true],[absent,false]]));
 assert.equal(calls,1);
 assert.deepEqual(await lookupJournalPresence(pool,typed,[]),new Map());
 await assert.rejects(lookupJournalPresence(pool,typed,['test:'+key]),/Invalid event keys/);
 await assert.rejects(lookupJournalPresence(pool,typed,Array(41).fill(key)),/Invalid event keys/);
 assert.equal(calls,1);
 const broken={withSessionRetry:fn=>fn({executeQuery:async()=>({resultSets:[]})})};
 await assert.rejects(lookupJournalPresence(broken,typed,[key]),/Unexpected query result/);
});

test('server-side plan cache preserves SDK transaction defaults, retry and fresh results',async()=>{
 const {cachedQueryPool}=require('./reserve-ydb-store.cjs');
 const calls=[],settings={keepInCache:true,idempotent:false};
 let sessions=0;
 const pool={withSessionRetry:async fn=>{sessions++;return fn({executeQuery:async(...args)=>{calls.push(args);return {sequence:calls.length};}});}};
 const cached=cachedQueryPool(pool,settings),sql='DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;';
 const first={ $key:'paid:payment-123456'},second={ $key:'paid:payment-654321'};
 assert.deepEqual(await cached.withSessionRetry(s=>s.executeQuery(sql,first)),{sequence:1});
 assert.deepEqual(await cached.withSessionRetry(s=>s.executeQuery(sql,second)),{sequence:2});
 assert.equal(sessions,2);
 assert.deepEqual(calls,[[sql,first,undefined,settings],[sql,second,undefined,settings]]);
 for(const invalid of [{keepInCache:false,idempotent:false},{keepInCache:true,idempotent:true},{}])
   assert.throws(()=>cachedQueryPool(pool,invalid));
 const error=new Error('storage offline');
 const failed=cachedQueryPool({withSessionRetry:fn=>fn({executeQuery:async()=>{throw error;}})},settings);
 await assert.rejects(failed.withSessionRetry(s=>s.executeQuery(sql,first)),e=>e===error);
});
