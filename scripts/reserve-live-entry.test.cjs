'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {captured,reconcileWindow,timerMessage,timerShape,createHandler,writeCompletion,TRIGGER_ID,RELEASE}=require('./reserve-live-entry.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const start=Date.parse('2026-12-10T10:00:00Z'),now=start+600000;
const payment=(i,delta={})=>({id:'payment-id-'+i,status:'succeeded',test:false,paid:true,created_at:new Date(start).toISOString(),captured_at:new Date(start+1000+i).toISOString(),recipient:{account_id:'1409606'},amount:{currency:'RUB',value:'90.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:'EM-'+i.toString(16).padStart(32,'0'),point_id:'salon',partner_id:'7',advisor_source:'auto_single',items:'[["1",1,9000]]',catalog_version:'a'.repeat(24)},...delta});
test('captured list only includes valid reserve payments; reject ignored date filters or incomplete pages',async()=>{
 const rows=[payment(1),payment(2,{metadata:{source:'main'}}),payment(3,{test:true}),payment(4,{refunded_amount:{currency:'RUB',value:'90.00'}})];
 const r=await captured(async path=>{const q=new URL(path,'https://api.yookassa.ru').searchParams;assert.equal(q.get('status'),'succeeded');assert.equal(q.get('captured_at.gte'),new Date(start).toISOString());return {type:'list',items:rows};},start,now);
 assert.deepEqual(r,{ids:['payment-id-1'],refunded:1});
 await assert.rejects(captured(async()=>({type:'list',items:[payment(1,{captured_at:new Date(start-1).toISOString()})]}),start,now));
 await assert.rejects(captured(async()=>({type:'list',items:[],next_cursor:'again'}),start,now));
 await assert.rejects(captured(async()=>({type:'list',items:[payment(1,{recipient:{account_id:'wrong'}})]}),start,now));
});
test('durable watermark only advances after full window; repeated run skips recorded rows',async()=>{
 let cursor=null;const recorded=new Set();let writes=0,confirmations=0;
 const deps={since:start,now,readCursor:async()=>cursor,writeCursor:async v=>{cursor=v;writes++;},
 get:async()=>({type:'list',items:[1,2,3,4,5].map(i=>payment(i))}),
 known:async keys=>new Map(keys.map(k=>[k,recorded.has(k)])),confirm:async id=>{recorded.add('paid:'+id);confirmations++;return {confirmed:true,recorded:true};}};
 assert.equal((await reconcileWindow(deps)).complete,false);assert.equal(writes,0);assert.equal(confirmations,3);
 assert.equal((await reconcileWindow(deps)).complete,true);assert.equal(writes,1);assert.equal(confirmations,5);
 assert.equal((await reconcileWindow({...deps,now:now+60000})).recorded,0);
 const fail={...deps,readCursor:async()=>null,known:async keys=>new Map(keys.map(k=>[k,false])),confirm:async()=>({confirmed:false})};
 const before=writes;await assert.rejects(reconcileWindow(fail));assert.equal(writes,before);
});
test('timer validates exact folder, envelope, payload and timestamp; HTTP cannot enter timer branch',async()=>{
 const event={messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(now).toISOString()},details:{trigger_id:TRIGGER_ID,payload:'reserve-payment-maintenance-v1'}}]};
 assert.equal(timerMessage(event,now),TRIGGER_ID);assert.equal(timerMessage({...event,httpMethod:'POST'},now),null);assert.equal(timerMessage(event,now+3600000),null);
 let calls=0;
 const h=createHandler({serve:async e=>{calls++;assert.equal(e.httpMethod,'POST');return {statusCode:418};},openResource:async()=>{throw Error('must not open');}});
 assert.equal((await h({...event,httpMethod:'POST'})).statusCode,418);assert.equal(calls,1);
});

function fixture(){
 const at=now,rows=new Map();
 let providers=0,sends=0,opens=0,completionWrites=0;
 const event={messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(at).toISOString()},details:{trigger_id:TRIGGER_ID,payload:'reserve-payment-maintenance-v1'}}]};
 const env={YOOKASSA_SHOP_ID:'1409606',YOOKASSA_SECRET_KEY:'live_fixture',EMERGENCY_ENABLED:'1',EMERGENCY_EXPECT_TEST:'0',RESERVE_LIVE_MAINTENANCE:'1',RESERVE_NOTIFICATION_OUTBOX:'1',RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'a'.repeat(20)+'/etn61avdo771bma82st2',RESERVE_MAINTENANCE_SINCE:String(start),RESERVE_MAINTENANCE_TRIGGER:TRIGGER_ID,RESERVE_MAINTENANCE_RELEASE:RELEASE,RESERVE_RUNTIME_DIGEST:'a'.repeat(64),EMERGENCY_MAX_BOT_TOKEN:'fixture-token',EMERGENCY_MAX_CHAT_ID:'-701',EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
 const deps={env,clock:()=>at,
   openResource:async()=>{opens++;return {pool:{withSessionRetry:async()=>{throw Error('unexpected query');}},typed:{utf8:v=>v},decode:x=>x.rows,read:async k=>rows.get(k)??null,write:async(k,v)=>rows.set(k,v),writeCompletion:async(trace,heartbeat)=>{completionWrites++;rows.set('maintenance:reserve:timer-trace:v2',trace);rows.set('maintenance:reserve:timer:v1',heartbeat);},known:async()=>new Map(),repository:{testNamespace:false,readCursor:async()=>null,listPending:async()=>({keys:[],more:false})}};},
   call:async(c,path,body)=>{providers++;assert.equal(body,undefined);assert.equal(c.shop,'1409606');assert.ok(path.startsWith('/payments?'));return {type:'list',items:[]};},
   notify:async()=>{sends++;throw Error('unexpected send');}};
 return {event,deps,rows,counts:()=>({providers,sends,opens,completionWrites})};
}
const status=async h=>JSON.parse((await h({action:'reserve-maintenance-status'},{})).body);
test('documented raw timer, JSON string, bytes and bounded duplicate batch execute one maintenance window and persist release-bound success',async()=>{
 for(const encode of [e=>e,e=>JSON.stringify(e),e=>Buffer.from(JSON.stringify(e)),e=>({...e,messages:[...e.messages,...e.messages]})]){
   const f=fixture(),h=createHandler(f.deps);
   const result=await h(encode(f.event),{});
   assert.equal(result.statusCode,200);
   const s=await status(h);
   assert.equal(s.heartbeat.release,RELEASE);
   assert.equal(s.heartbeat.receiptWorker,"receipt-worker-v1");
   assert.equal(s.heartbeat.contactWorker,"contact-worker-v1");
   assert.equal(s.heartbeat.triggerId,TRIGGER_ID);
   assert.equal(s.heartbeat.stage,'done');
   assert.equal(s.heartbeat.ok,true);
   assert.equal(s.heartbeat.complete,true);
   assert.equal(s.trace.stage,'done');
   assert.equal(s.trace.at,s.heartbeat.at);
   assert.ok(Object.values(s.trace.shape).every(Boolean));
   assert.equal(f.counts().providers,1);assert.equal(f.counts().sends,0);assert.equal(f.counts().completionWrites,1);
 }
});
test('wrong exact trigger, wrong payload, mixed batch and stale events fail raw invocation, keep safe trace and never create heartbeat',async()=>{
 for(const mutate of [
   e=>{e.messages[0].details.trigger_id='b'.repeat(20);},
   e=>{e.messages[0].details.payload='private-value-not-for-output';},
   e=>{e.messages.push({...e.messages[0],details:{...e.messages[0].details,trigger_id:'z'.repeat(20)}});},
   e=>{e.messages[0].event_metadata.created_at=new Date(now-3600000).toISOString();}]){
   const f=fixture();mutate(f.event);const h=createHandler(f.deps);
   await assert.rejects(h(f.event,{}),/reserve_timer_invalid_event/);
   const s=await status(h);
   assert.equal(s.heartbeat,null);assert.equal(s.trace.stage,'invalid_event');
   assert.ok(Object.values(s.trace.shape).includes(false));
   assert.ok(!JSON.stringify(s).includes('private-value'));
   assert.equal(f.counts().providers,0);assert.equal(f.counts().sends,0);
 }
});
test('provider and journal outages are true raw invocation errors; failed polls never advance the watermark',async()=>{
 const f=fixture(),h=createHandler({...f.deps,call:async()=>{throw Error('private upstream text');}});
 await assert.rejects(h(f.event,{}),{message:'reserve_timer_poll_failed'});
 let s=await status(h);assert.equal(s.heartbeat.ok,false);assert.equal(s.trace.stage,'poll_failed');
 assert.equal(f.rows.has('maintenance:reserve:captured-through:v1'),false);
 const g=fixture(),bad=createHandler({...g.deps,openResource:async()=>{throw Error('private DB error');}});
 await assert.rejects(bad(g.event,{}),{message:'reserve_timer_ydb'});
});
test('serialized HTTP requests never enter raw timer path and a wrong release guard cannot touch resources',async()=>{
 const f=fixture(),h=createHandler({...f.deps,serve:async()=>({statusCode:418})});
 const event={httpMethod:'POST',body:JSON.stringify(f.event)};
 assert.equal((await h(JSON.stringify(event),{})).statusCode,418);
 assert.equal(f.counts().opens,0);
 const bad=createHandler({...f.deps,env:{...f.deps.env,RESERVE_MAINTENANCE_TRIGGER:'b'.repeat(20)}});
 await assert.rejects(bad(f.event,{}),{message:'reserve_timer_configuration'});
 assert.equal(f.counts().opens,0);
});

test('completion is one exact atomic upsert and invalid pairs never reach YDB',async()=>{
 const calls=[],query=async(sql,params)=>calls.push({sql,params});
 const trace={v:2,release:RELEASE,at:now,stage:'done',shape:{}};
 const heartbeat={v:2,release:RELEASE,at:now,stage:'done',ok:true,complete:true};
 await writeCompletion(query,trace,heartbeat);
 assert.equal(calls.length,1);
 assert.match(calls[0].sql,/UPSERT INTO reserve_events \(event_key,payload\) VALUES \(\$t,\$tv\),\(\$h,\$hv\);$/);
 assert.equal(calls[0].params.$t,'maintenance:reserve:timer-trace:v2');
 assert.equal(calls[0].params.$h,'maintenance:reserve:timer:v1');
 assert.deepEqual(JSON.parse(calls[0].params.$tv),trace);
 assert.deepEqual(JSON.parse(calls[0].params.$hv),heartbeat);
 for(const invalid of [{...heartbeat,at:now+1},{...heartbeat,release:'wrong'},{...heartbeat,stage:'poll_failed'}])
   await assert.rejects(writeCompletion(query,trace,invalid));
 assert.equal(calls.length,1);
});
test('failed atomic completion never asserts success; failed trace is retained and durable cursor survives',async()=>{
 const f=fixture(),open=f.deps.openResource;
 const h=createHandler({...f.deps,openResource:async()=>({...await open(),writeCompletion:async()=>{throw Error('YDB unavailable');}})});
 await assert.rejects(h(f.event,{}),/reserve_timer_heartbeat_write/);
 const s=await status(h);
 assert.equal(s.heartbeat,null);assert.equal(s.trace.stage,'heartbeat_failed');
 assert.equal(f.rows.has('maintenance:reserve:captured-through:v1'),true);
});
