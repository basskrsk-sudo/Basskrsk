'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createClubAnalyticsRunner}=require('./partner-club-analytics-runner');
test('club analytics uses one worker and keeps maintenance occupied until actual exit',async()=>{
 const workers=[];let leases=0;
 class FakeWorker extends EventEmitter{
   constructor(file,options){super();this.options=options;workers.push(this);}
   terminate(){return new Promise(()=>{});}
 }
 const run=createClubAnalyticsRunner({WorkerClass:FakeWorker,timeoutMs:1000,acquire:()=>{
   leases++;return ()=>{leases--;};
 }});
 assert.equal(workers.length,0);
 const first=run('/tmp/test.db','analytics','week');
 assert.equal(leases,1);
 workers[0].emit('message',{ok:true,value:{sales:7}});
 await assert.rejects(run('/tmp/test.db','report','daily'),/уже выполняется/);
 assert.equal(leases,1);
 workers[0].emit('exit',0);
 assert.deepEqual(await first,{sales:7});
 assert.equal(leases,0);
 const second=run('/tmp/test.db','validate','record-day:2026-12-01:2');
 workers[1].emit('message',{ok:true,value:false});
 workers[1].emit('exit',0);
 assert.equal(await second,false);
 assert.equal(leases,0);
});
test('timeout rejects caller without stacking another native worker',async()=>{
 const workers=[];let leases=0;
 class FakeWorker extends EventEmitter{
   constructor(){super();workers.push(this);}
   terminate(){return new Promise(()=>{});}
 }
 const run=createClubAnalyticsRunner({WorkerClass:FakeWorker,timeoutMs:10,acquire:()=>{
   leases++;return ()=>{leases--;};
 }});
 await assert.rejects(run('/tmp/test.db','analytics','week'),/Превышено время/);
 assert.equal(leases,1);
 await assert.rejects(run('/tmp/test.db','records'),/уже выполняется/);
 assert.equal(workers.length,1);
 workers[0].emit('exit',1);
 assert.equal(leases,0);
 const next=run('/tmp/test.db','records');
 workers[1].emit('message',{ok:true,value:{today_sales:0}});
 workers[1].emit('exit',0);
 assert.deepEqual(await next,{today_sales:0});
 assert.equal(leases,0);
});
test('busy maintenance does not construct an analytics worker',async()=>{
 const run=createClubAnalyticsRunner({WorkerClass:class{constructor(){assert.fail('worker created');}},acquire:()=>null});
 await assert.rejects(run('/tmp/test.db','analytics','week'),/обслуживание/);
});
