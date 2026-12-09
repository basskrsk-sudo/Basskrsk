'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createWorker,createHandler}=require('./reserve-notice-worker.cjs');
const {createNotificationOutbox}=require('./reserve-notification-outbox.cjs');
const keys=Array.from({length:14},(_,i)=>'attempt:EM-'+i.toString(16).padStart(32,'0'));
function setup(){
 let clock=1000000,cursor=null;
 const rows=new Map(),writes=[],sends=[];
 const repo={testNamespace:false,
   async listPending(after,limit){const found=[...rows.keys()].filter(k=>rows.get(k).job&&(!after||k>after)).sort();return {keys:found.slice(0,limit),more:found.length>limit};},
   async readCursor(){return cursor;},
   async saveCursor(value){writes.push('cursor');cursor=value;},
   async enqueue(k,job){if(rows.has(k.key))return false;rows.set(k.key,{job,sent:false,claims:[undefined,undefined,undefined]});return true;},
   async read(key){if(rows.get(key)?.bad)throw Error('private payload');const value=rows.get(key);return value?{...value,claims:value.claims.slice()}:{job:undefined,sent:false,claims:[undefined,undefined,undefined]};},
   async claim(key,ordinal,at){const row=rows.get(key);if(row.claims[ordinal])return false;writes.push('claim');row.claims[ordinal]={at};return true;},
   async complete(key){writes.push('sent');rows.get(key).sent=true;rows.get(key).job=undefined;},
   async removePending(key){writes.push('cleanup');rows.get(key).job=undefined;}
 };
 for(const key of keys){
   const order=key.slice(8);
   rows.set(key,{job:{v:1,key,kind:'attempt',queuedAt:clock-100000,message:{point:'private salon',advisor:'',items:'treat',amount:'1.00',code:order,test:false}},sent:false,claims:[undefined,undefined,undefined]});
 }
 const now=()=>clock,notify=async(kind,message)=>{sends.push(message.code);return true;};
 return {repo,rows,writes,sends,now,notify,advance:ms=>{clock+=ms;},cursor:()=>cursor,worker:()=>createWorker({repository:repo,now,notify})};
}
test('audit is read-only and pages include exhausted, deferred, corrupt and sent entries without exposing payloads',async()=>{
 const f=setup(),clock=f.now();
 f.rows.get(keys[0]).job.queuedAt=clock-900000;
 f.rows.get(keys[0]).claims=[{at:clock-850000},{at:clock-730000},{at:clock-130000}];
 f.rows.get(keys[1]).claims[0]={at:clock};
 f.rows.get(keys[2]).sent=true;
 f.rows.get(keys[3]).bad=true;
 const first=await f.worker().audit(null);
 assert.equal(first.processed,10);assert.equal(first.more,true);assert.equal(first.nextAfter,keys[9]);
 assert.equal(first.counts.exhausted,1);assert.equal(first.counts.deferred,1);assert.equal(first.counts.sent,1);assert.equal(first.counts.error,1);
 assert.equal(first.counts.due,6);assert.equal(first.partial,true);assert.equal(first.readOnly,true);
 const last=await f.worker().audit(first.nextAfter);
 assert.equal(last.processed,4);assert.equal(last.more,false);assert.equal(last.nextAfter,null);
 assert.deepEqual(f.writes,[]);assert.deepEqual(f.sends,[]);
 assert.ok(!JSON.stringify(first).includes('private salon'));
});
test('worker limits retries per invocation and advances durable cursor across old exhausted jobs',async()=>{
 const f=setup(),clock=f.now();
 for(const key of keys.slice(0,5)){
   const row=f.rows.get(key);row.job.queuedAt=clock-900000;
   row.claims=[{at:clock-850000},{at:clock-730000},{at:clock-130000}];
 }
 const first=await f.worker().drain();
 assert.equal(first.retries,3);assert.equal(first.processed,8);assert.equal(first.counts.exhausted,5);
 assert.equal(first.nextAfter,keys[7]);assert.equal(f.cursor(),keys[7]);
 assert.deepEqual(f.sends,keys.slice(5,8).map(k=>k.slice(8)));
 const next=await f.worker().drain();
 assert.equal(next.retries,3);assert.equal(next.nextAfter,keys[10]);
 const last=await f.worker().drain();
 assert.equal(last.retries,3);assert.equal(last.nextAfter,null);assert.equal(f.cursor(),null);
 const exhausted=await f.worker().drain();
 assert.equal(exhausted.counts.exhausted,5);assert.equal(exhausted.retries,0);
 assert.equal(new Set(f.sends).size,9);assert.equal(f.sends.length,9);
});
test('soft time budget retains the first unprocessed entry and resumes',async()=>{
 const f=setup();
 const notify=async()=>{f.advance(21000);return true;};
 const worker=createWorker({repository:f.repo,now:f.now,notify});
 const first=await worker.drain();
 assert.equal(first.retries,1);assert.equal(first.nextAfter,keys[0]);assert.equal(first.more,true);
 assert.equal((await worker.drain()).nextAfter,keys[1]);
});
test('parallel worker passes share unique delivery claims',async()=>{
 const f=setup();
 await Promise.all([f.worker().drain(),f.worker().drain()]);
 assert.equal(new Set(f.sends).size,f.sends.length);
 assert.ok(f.sends.length<=6);
});
test('handler refuses public requests, conflicting credentials and unapproved sending before opening storage',async()=>{
 const f=setup(),env={RESERVE_NOTICE_WORKER_ONLY:'1',RESERVE_NOTICE_WORKER_MODE:'audit',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1'};
 let opened=0,closed=0;
 const open=async()=>{opened++;return {repository:f.repo,close:async()=>{closed++;}};};
 const handler=createHandler({env,open,now:f.now,notify:f.notify});
 assert.equal((await handler({action:'reserve-notice-audit',httpMethod:'POST'})).statusCode,400);
 assert.equal((await handler({action:'reserve-notice-audit',after:'bad'})).statusCode,400);
 assert.equal((await handler({action:'reserve-notice-drain'})).statusCode,400);
 env.YOOKASSA_SECRET_KEY='synthetic';
 assert.equal((await handler({action:'reserve-notice-audit'})).statusCode,503);
 delete env.YOOKASSA_SECRET_KEY;
 env.EMERGENCY_TELEGRAM_BOT_TOKEN='123:test';
 assert.equal((await handler({action:'reserve-notice-audit'})).statusCode,503);
 env.RESERVE_NOTICE_WORKER_MODE='send';
 assert.equal((await handler({action:'reserve-notice-drain'})).statusCode,503);
 env.RESERVE_NOTICE_SEND_ENABLED='1';
 assert.equal((await handler({action:'reserve-notice-drain'})).statusCode,503);
 assert.equal(opened,0);
 delete env.EMERGENCY_TELEGRAM_BOT_TOKEN;
 delete env.RESERVE_NOTICE_SEND_ENABLED;
 env.RESERVE_NOTICE_WORKER_MODE='audit';
 const response=await handler({action:'reserve-notice-audit'});
 assert.equal(response.statusCode,200);assert.equal(JSON.parse(response.body).readOnly,true);
 assert.equal(opened,1);assert.equal(closed,1);assert.deepEqual(f.writes,[]);assert.deepEqual(f.sends,[]);
});
test('explicit send mode uses only the bounded worker, and partial errors return 503 without leaking payloads',async()=>{
 const f=setup(),env={RESERVE_NOTICE_WORKER_ONLY:'1',RESERVE_NOTICE_WORKER_MODE:'send',RESERVE_NOTICE_SEND_ENABLED:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_TELEGRAM_BOT_TOKEN:'123:test',EMERGENCY_TELEGRAM_CHAT_ID:'-123'};
 f.rows.get(keys[0]).bad=true;
 const handler=createHandler({env,open:async()=>({repository:f.repo}),now:f.now,notify:f.notify});
 const response=await handler({action:'reserve-notice-drain'});
 assert.equal(response.statusCode,503);const body=JSON.parse(response.body);
 assert.equal(body.paymentsEnabled,false);assert.equal(body.counts.error,1);assert.equal(body.retries,3);
 assert.equal(f.sends.length,3);assert.ok(!response.body.includes('private payload'));
});
