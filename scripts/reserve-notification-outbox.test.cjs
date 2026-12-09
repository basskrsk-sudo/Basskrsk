'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {noticeKeys,createNotificationRepository,createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const {createReserveFlow}=require('./reserve-flow.cjs');
const order='EM-'+'a'.repeat(32),key='attempt:'+order;
const event={key,order,point:'Salon'},message={code:order,point:'Salon',advisor:'Groomer',items:'Treat',amount:'90.00',email:'private@example.com'};
function fake(){
 const rows=new Map(),calls=[];
 const pool={withSessionRetry:fn=>fn({executeQuery:async(q,p)=>{
   calls.push(q);
   if(q.includes('ORDER BY event_key LIMIT')){
     assert.doesNotMatch(q,/payload/);
     const limit=Number(q.match(/LIMIT (\d+);$/)[1]);
     return {resultSets:[{rows:[...rows.keys()].filter(k=>k>=p.$start&&k<p.$end&&k>p.$after).sort().slice(0,limit).map(k=>({k}))}]};
   }
   if(q.includes('UPSERT')){rows.set(p.$key,p.$value);return {};}
   if(q.includes('INSERT')){
     const pairs=p.$event?[[p.$event,p.$eventValue],[p.$pending,p.$pendingValue]]:[[p.$key,p.$value]];
     if(pairs.some(([k])=>rows.has(k)))throw Object.assign(Error('conflict'),{code:400120});
     for(const [k,v] of pairs)rows.set(k,v);
     return {};
   }
   if(q.includes('DELETE')){rows.delete(p.$key);return {};}
   if(q.includes('SELECT'))return {resultSets:[{rows:Object.values(p).filter(k=>rows.has(k)).map(k=>({k,v:rows.get(k)}))}]};
   throw Error('unexpected query');
 }})};
 return {rows,calls,repo:(testNamespace=false)=>createNotificationRepository(pool,{utf8:x=>x},set=>set.rows,{testNamespace})};
}
test('event and pending notice are atomic; new instance retries original sanitized envelope',async()=>{
 const f=fake();let clock=1000000,calls=[];
 const make=()=>createNotificationOutbox({repository:f.repo(),now:()=>clock,notify:async(kind,m)=>{calls.push({kind,...m});return calls.length===2;}});
 const first=await make().capture(event,'attempt',message);
 assert.equal(first.recorded,true);assert.equal(first.notificationStatus,'failed');
 const k=noticeKeys(key,false);
 assert.equal(f.rows.has(k.event),true);assert.equal(f.rows.has(k.pending),true);
 assert.ok(!f.rows.get(k.pending).includes('private@example.com'));
 assert.match(f.calls[0],/VALUES \(\$event,\$eventValue\),\(\$pending,\$pendingValue\)/);
 const duplicate=await make().capture(event,'attempt',{...message,point:'Changed'});
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.notificationStatus,'deferred');
 clock+=120000;assert.equal((await make().retry(key)).status,'sent');
 assert.equal(calls[1].point,'Salon');assert.equal(calls[1].retry,true);
 assert.equal(f.rows.has(k.sent),true);assert.equal(f.rows.has(k.pending),false);
 assert.equal((await make().retry(key)).status,'sent');assert.equal(calls.length,2);
});
test('parallel confirmations claim one slot and failures are bounded',async()=>{
 const f=fake();let clock=2000000,n=0;
 const make=()=>createNotificationOutbox({repository:f.repo(),now:()=>clock,notify:async()=>{n++;return false;}});
 await Promise.all(Array.from({length:6},()=>make().capture(event,'attempt',message)));
 assert.equal(n,1);
 clock+=119999;assert.equal((await make().retry(key)).status,'deferred');
 clock++;await Promise.all(Array.from({length:6},()=>make().retry(key)));assert.equal(n,2);
 clock+=600000;await Promise.all(Array.from({length:6},()=>make().retry(key)));assert.equal(n,3);
 clock+=600000;assert.equal((await make().retry(key)).status,'exhausted');
 assert.equal(f.rows.has(noticeKeys(key,false).pending),true);
});
test('legacy records never replay and synthetic notices remain test scoped',async()=>{
 const f=fake();f.rows.set(key,JSON.stringify(event));
 const live=createNotificationOutbox({repository:f.repo(),now:()=>1000000,notify:async()=>{throw Error('unexpected');}});
 assert.equal((await live.capture(event,'attempt',message)).notificationStatus,'not_queued');
 let n=0;
 const synthetic=createNotificationOutbox({repository:f.repo(true),now:()=>1000000,notify:async(_k,m)=>{assert.equal(m.test,true);n++;return true;}});
 assert.equal((await synthetic.capture(event,'attempt',message)).notified,true);assert.equal(n,1);
 assert.equal(f.rows.has('test:'+key),true);assert.equal(f.rows.has(noticeKeys(key,true).sent),true);
 assert.equal(f.rows.has(noticeKeys(key,false).sent),false);
});
test('confirmed payment remains recorded when delivered marker fails',async()=>{
 const f=fake(),repo=f.repo(),complete=repo.complete;
 let n=0,clock=1000000;
 repo.complete=async()=>{throw Error('outage');};
 const outbox=createNotificationOutbox({repository:repo,now:()=>clock,notify:async()=>{n++;return true;}});
 const id='payment-123456',payment={id,test:false,status:'succeeded',paid:true,amount:{currency:'RUB',value:'90.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:order,point_id:'p1',items:'[]'}};
 const flow=createReserveFlow({expectedTest:false,outbox,fetchPayment:async()=>payment});
 const first=await flow.confirm(id);assert.equal(first.confirmed,true);assert.equal(first.recorded,true);assert.equal(first.notificationStatus,'uncertain');
 assert.equal((await flow.confirm(id)).duplicate,true);assert.equal(n,1);
 repo.complete=complete;clock+=120000;assert.equal((await flow.confirm(id)).notified,true);assert.equal(n,2);
});
test('sent marker suppresses retry even when pending cleanup fails',async()=>{
 const f=fake(),repo=f.repo(),complete=repo.complete;
 let n=0;
 repo.complete=async(k,i,t)=>{await complete(k,i,t);f.rows.set(noticeKeys(key,false).pending,JSON.stringify({}));throw Error('cleanup');};
 const box=createNotificationOutbox({repository:repo,now:()=>1000000,notify:async()=>{n++;return true;}});
 assert.equal((await box.capture(event,'attempt',message)).notificationStatus,'uncertain');
 assert.equal((await box.retry(key)).status,'sent');assert.equal(n,1);
 assert.equal(f.rows.has(noticeKeys(key,false).pending),false);
});
test('bad envelopes and storage failures do not send',async()=>{
 const f=fake(),repo=f.repo();let n=0;
 const box=createNotificationOutbox({repository:repo,now:()=>1000000,notify:async()=>{n++;return true;}});
 await assert.rejects(box.retry('test:'+key),/Invalid notice key/);
 await assert.rejects(box.capture(event,'attempt',{...message,code:'bad'}),/Invalid notice event/);
 repo.enqueue=async()=>{throw Error('offline');};
 await assert.rejects(box.capture(event,'attempt',message),/offline/);assert.equal(n,0);
});

test('pending pages use only scoped primary-key ranges, and cursors persist independently',async()=>{
 const f=fake(),live=f.repo(),synthetic=f.repo(true);
 const keys=Array.from({length:12},(_,i)=>'attempt:EM-'+i.toString(16).padStart(32,'0'));
 for(const k of keys)f.rows.set(noticeKeys(k,false).pending,'{}');
 f.rows.set(noticeKeys(keys[0],true).pending,'{}');
 f.rows.set(noticeKeys(keys[0],false).sent,'{}');
 f.rows.set(keys[0],'{}');
 const first=await live.listPending();
 assert.deepEqual(first,{keys:keys.slice(0,10),more:true});
 assert.deepEqual(await live.listPending(first.keys.at(-1)),{keys:keys.slice(10),more:false});
 assert.deepEqual(await synthetic.listPending(),{keys:keys.slice(0,1),more:false});
 assert.equal(await live.readCursor(),null);
 await live.saveCursor(keys[5]);assert.equal(await f.repo().readCursor(),keys[5]);
 assert.equal(await synthetic.readCursor(),null);
 await live.saveCursor(null);assert.equal(await live.readCursor(),null);
 await assert.rejects(live.listPending('test:'+keys[0]),/Invalid notice cursor/);
 await assert.rejects(live.listPending(null,11),/Invalid notice page size/);
});
test('inspection has no writes or sends, even with a delivered marker and pending cleanup',async()=>{
 const f=fake(),repo=f.repo();let clock=1000000,n=0;
 const box=createNotificationOutbox({repository:repo,now:()=>clock,notify:async()=>{n++;return false;}});
 await box.capture(event,'attempt',message);
 let before=f.calls.length;
 assert.deepEqual(await box.inspect(key),{status:'deferred',notified:false});
 clock+=120000;assert.deepEqual(await box.inspect(key),{status:'due',notified:false});
 assert.equal(n,1);assert.equal(f.calls.slice(before).every(q=>q.includes('SELECT')),true);
 f.rows.set(noticeKeys(key,false).sent,JSON.stringify({at:clock,ordinal:0}));
 before=f.calls.length;
 assert.deepEqual(await box.inspect(key),{status:'sent',notified:true});
 assert.equal(f.rows.has(noticeKeys(key,false).pending),true);
 assert.equal(f.calls.slice(before).every(q=>q.includes('SELECT')),true);
});
