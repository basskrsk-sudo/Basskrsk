'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {captured,reconcileWindow,timerMessage,createHandler}=require('./reserve-live-entry.cjs');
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
 const event={messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(now).toISOString()},details:{trigger_id:'b'.repeat(20),payload:'reserve-payment-maintenance-v1'}}]};
 assert.equal(timerMessage(event,now),'b'.repeat(20));assert.equal(timerMessage({...event,httpMethod:'POST'},now),null);assert.equal(timerMessage(event,now+3600000),null);
 let calls=0;
 const h=createHandler({serve:async e=>{calls++;assert.equal(e.httpMethod,'POST');return {statusCode:418};},openResource:async()=>{throw Error('must not open');}});
 assert.equal((await h({...event,httpMethod:'POST'})).statusCode,418);assert.equal(calls,1);
});
