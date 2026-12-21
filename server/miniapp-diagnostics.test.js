'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-miniapp-diagnostics-'));
process.env.TOKEN_SECRET='miniapp-diagnostic-tests-only-secret';
const db=require('./db');
const {signToken}=require('./auth');
const {registerMiniAppDiagnosticRoutes,validPayload}=require('./miniapp-diagnostics');

const routes=new Map(), router={};
router.get=(name,fn)=>routes.set('GET '+name,fn);
router.post=(name,fn)=>routes.set('POST '+name,fn);
const {createDiagnosticWriter,aggregateEvents}=require('./miniapp-diagnostic-writer');
registerMiniAppDiagnosticRoutes(router,{writer:createDiagnosticWriter(db.DB_PATH,{delayMs:0})});
async function execute(method,url,body={},token=''){
  const handler=routes.get(method+' '+url);
  assert.ok(handler);
  const response={
    status:0,body:null,
    writeHead(status){this.status=status;return this;},
    end(raw){this.body=JSON.parse(raw);}
  };
  await handler({headers:token?{authorization:'Bearer '+token}:{}},response,{body,query:{},params:{}});
  return response;
}
const event={
  stage:'startup',result:'success',code:'ok',
  platform:'ios',build:'123abcdef456789abcd0',telegram_version:'8.1',duration_ms:1250
};
test('public diagnostics reject raw IDs, phone, URL, token and arbitrary messages',async()=>{
  for(const key of ['phone','telegram_id','user_id','initData','token','url','message','stack','ip']){
    assert.equal(validPayload({...event,[key]:'secret'}),null,key);
    assert.equal((await execute('POST','/api/miniapp/diagnostics',{...event,[key]:'secret'})).status,400);
  }
  assert.equal(validPayload({...event,build:'<script>blah</script>'}),null);
  assert.equal(validPayload({...event,duration_ms:-2}),null);
  assert.equal(validPayload({...event,platform:'some-phone'}),null);
  assert.equal(validPayload({...event,code:'DB_CONTAINS_TOKEN'}),null);
  assert.equal((await execute('POST','/api/miniapp/diagnostics',{...event,telegram_version:'8.0'})).status,200);
});

test('aggregate counts by safe stage, platform and day without storing identifiers',async()=>{
  const before=db.prepare('SELECT COUNT(*) n FROM miniapp_diagnostic_aggregate').get().n;
  const saved=await Promise.all([execute('POST','/api/miniapp/diagnostics',event),execute('POST','/api/miniapp/diagnostics',event)]);
  assert.ok(saved.every(response=>response.status===200));
  const row=db.prepare("SELECT * FROM miniapp_diagnostic_aggregate WHERE telegram_version='8.1'").get();
  assert.equal(row.stage,'startup');
  assert.equal(row.platform,'ios');
  assert.equal(row.occurrences,2);
  assert.equal(row.duration_sum_ms,2500);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM miniapp_diagnostic_aggregate').get().n,before+1);
  for(const forbidden of ['phone','telegram_id','token','url','initData','ip']){
    assert.equal(Object.prototype.hasOwnProperty.call(row,forbidden),false,forbidden);
  }
});

test('only active admin tokens can read 7-day reliability dashboard',async()=>{
  const f=db.prepare('INSERT INTO admins(id,login,password_hash,full_name,role,active) VALUES(?,?,?,?,?,?)');
  f.run(901,'active-miniapp-reliability','x','Администратор','admin',1);
  f.run(902,'disabled-miniapp-reliability','x','Администратор','admin',0);
  for(const token of ['',signToken({role:'manager',id:1}),signToken({role:'partner',id:1}),signToken({role:'admin',id:902})]){
    const r=await execute('GET','/api/miniapp/diagnostics-summary',{},token);
    assert.equal(r.status,401);
    assert.equal(r.body.summary,undefined);
  }
  const active=await execute('GET','/api/miniapp/diagnostics-summary',{},signToken({role:'admin',id:901}));
  assert.equal(active.status,200);
  assert.equal(active.body.range,'7d');
  assert.ok(active.body.summary.successful_launches>=2);
  assert.ok(Array.isArray(active.body.rows));
  assert.ok(active.body.rows.every(x=>!('phone' in x)&&!('user_id' in x)&&!('token' in x)));
});


test('100 identical telemetry events become one aggregated upsert, with exact count and duration',async()=>{
  const item={day:'2026-12-09',...event};
  const calls=[];
  const writer=createDiagnosticWriter('unused',{delayMs:0,persist:async(source,rows,prune)=>calls.push({rows,prune})});
  await Promise.all(Array.from({length:100},()=>writer.enqueue(item)));
  assert.equal(calls.length,1);
  assert.equal(calls[0].rows.length,1);
  assert.equal(calls[0].rows[0].occurrences,100);
  assert.equal(calls[0].rows[0].duration_sum_ms,125000);
  assert.equal(calls[0].prune,true);
  await writer.enqueue({...item,stage:'network'});
  assert.equal(calls[1].prune,false);
  assert.equal(aggregateEvents([item,{...item,day:'2026-12-10'}]).length,2);
});
test('a stalled or failed batch is bounded and does not acknowledge or overlap later writes',async()=>{
  const calls=[],gates=[];
  const item={day:'2026-12-09',...event};
  const writer=createDiagnosticWriter('unused',{delayMs:0,maxBatch:2,maxPending:4,
    persist:(source,rows,prune)=>new Promise((resolve,reject)=>{calls.push({rows,prune});gates.push({resolve,reject});})});
  let ack=false;
  const first=writer.enqueue(item).then(()=>{ack=true;});
  const firstFailed=assert.rejects(first,/SQLITE_BUSY/);
  const second=writer.enqueue(item);
  const secondFailed=assert.rejects(second,/SQLITE_BUSY/);
  const third=writer.enqueue(item),fourth=writer.enqueue(item);
  await assert.rejects(writer.enqueue(item),/DIAGNOSTIC_QUEUE_FULL/);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls.length,1);
  assert.equal(ack,false);
  gates[0].reject(Error('SQLITE_BUSY'));
  await Promise.all([firstFailed,secondFailed]);
  assert.equal(ack,false);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls.length,2);
  assert.equal(calls[1].prune,true,'prune must retry if the first transaction failed');
  gates[1].resolve();
  await Promise.all([third,fourth]);
  assert.equal(calls[1].rows[0].occurrences,2);
});
test('real diagnostic batch commits counts before acknowledgement and remains responsive under a writer lock',async()=>{
  const item={day:new Date().toISOString().slice(0,10),...event,build:'batch-lock-test'};
  const writer=createDiagnosticWriter(db.DB_PATH,{delayMs:0});
  db.exec('BEGIN IMMEDIATE');
  let timerRan=false;
  const unlock=new Promise(resolve=>setTimeout(()=>{timerRan=true;db.exec('ROLLBACK');resolve();},75));
  await Promise.all([unlock,...Array.from({length:40},()=>writer.enqueue(item))]);
  assert.equal(timerRan,true);
  const row=db.prepare("SELECT occurrences,duration_sum_ms FROM miniapp_diagnostic_aggregate WHERE build='batch-lock-test'").get();
  assert.equal(row.occurrences,40);
  assert.equal(row.duration_sum_ms,50000);
});
test('failed write returns 503 rather than false success',async()=>{
  const handlers=new Map();
  registerMiniAppDiagnosticRoutes({post:(url,fn)=>handlers.set(url,fn),get(){}},
    {writer:{enqueue:async()=>{throw Error('SQLITE_BUSY');}}});
  const res={status:0,writeHead(status){this.status=status;return this;},end(raw){this.body=JSON.parse(raw);}};
  await handlers.get('/api/miniapp/diagnostics')({},res,{body:event});
  assert.equal(res.status,503);
  assert.equal(res.body.ok,undefined);
});


test('successive telemetry batches reuse one worker, release SQLite connections and retire after idle',async()=>{
  const {Worker}=require('node:worker_threads');
  const {createDiagnosticBatchPersister}=require('./miniapp-diagnostic-writer');
  let starts=0,live=0,peak=0,exits=0;
  class CountingWorker extends Worker{
    constructor(...args){
      super(...args);
      starts++;peak=Math.max(peak,++live);
      this.once('exit',()=>{live--;exits++;});
    }
  }
  const persist=createDiagnosticBatchPersister({WorkerClass:CountingWorker,idleMs:150});
  const item={day:new Date().toISOString().slice(0,10),...event,build:'reuse-worker-test'};
  const rows=aggregateEvents([item,item]);
  // The actual writer batches are serialized; one worker serves them all.
  for(let i=0;i<5;i++){
    await persist(db.DB_PATH,rows,false);
    // A write lock can be acquired on the main connection after each reply.
    db.exec('BEGIN IMMEDIATE; ROLLBACK;');
  }
  assert.equal(starts,1);
  assert.equal(peak,1);
  assert.equal(db.prepare("SELECT occurrences FROM miniapp_diagnostic_aggregate WHERE build='reuse-worker-test'").get().occurrences,10);
  // A normal SQL failure is reported rather than acknowledged. The closed
  // connection does not poison the reusable worker.
  const missing=path.join(process.env.DATA_DIR,'missing-table-test.db');
  await assert.rejects(persist(missing,rows,false));
  await persist(db.DB_PATH,rows,false);
  assert.equal(starts,1);
  assert.equal(db.prepare("SELECT occurrences,duration_sum_ms FROM miniapp_diagnostic_aggregate WHERE build='reuse-worker-test'").get().duration_sum_ms,15000);
  const waitUntil=async predicate=>{
    for(let i=0;i<200;i++){
      if(predicate())return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('diagnostic worker did not retire');
  };
  await waitUntil(()=>exits===1);
  assert.equal(live,0);
  await persist(db.DB_PATH,rows,false);
  assert.equal(starts,2);
  assert.equal(peak,1);
  assert.equal(db.prepare("SELECT occurrences FROM miniapp_diagnostic_aggregate WHERE build='reuse-worker-test'").get().occurrences,14);
  await waitUntil(()=>exits===2);
  assert.equal(live,0);
});

test('idle termination and abnormal worker exit never overlap new diagnostic workers',async()=>{
  const {EventEmitter}=require('node:events');
  const {createDiagnosticBatchPersister}=require('./miniapp-diagnostic-writer');
  const workers=[];
  class ControlledWorker extends EventEmitter{
    constructor(){super();workers.push(this);}
    ref(){}
    unref(){}
    postMessage(job){this.job=job;}
    terminate(){
      this.terminating=true;
      return new Promise(resolve=>{this.finishTermination=resolve;});
    }
    finish(code=0){
      this.emit('exit',code);
      this.finishTermination?.(code);
    }
    reply(ok=true){this.emit('message',{id:this.job.id,ok,error:ok?undefined:'SQLITE_BUSY',retire:false});}
  }
  const persist=createDiagnosticBatchPersister({WorkerClass:ControlledWorker,idleMs:0});
  const first=persist('test',[],false);
  workers[0].reply();
  await first;
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(workers[0].terminating,true);
  const next=persist('test',[],false);
  assert.equal(workers.length,1,'wait for actual exit, not the idle timer');
  workers[0].finish(1);
  await Promise.resolve();
  assert.equal(workers.length,2);
  const rejected=assert.rejects(next,/crash/);
  workers[1].emit('error',Error('crash'));
  const recovery=persist('test',[],false);
  assert.equal(workers.length,2);
  workers[1].finish(1);
  await rejected;
  await Promise.resolve();
  assert.equal(workers.length,3);
  workers[2].reply();
  await recovery;
  await new Promise(resolve=>setTimeout(resolve,10));
  workers[2].finish(1);
});

test('batched diagnostic HTTP requests retain exact counts and strict validation of every entry',async()=>{
 const batch=[{...event,build:'client-batch-count'}, {...event,build:'client-batch-count',duration_ms:250},
   {...event,build:'client-batch-count',stage:'catalog',duration_ms:300}];
 const bad=[
   {events:[]},{events:Array.from({length:9},()=>event)},
   {events:[batch[0],{...event,phone:'private'}]},{events:[event],token:'secret'}
 ];
 for(const body of bad)assert.equal((await execute('POST','/api/miniapp/diagnostics',body)).status,400);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM miniapp_diagnostic_aggregate WHERE build='client-batch-count'").get().n,0);
 assert.equal((await execute('POST','/api/miniapp/diagnostics',{events:batch})).status,200);
 const rows=db.prepare("SELECT stage,occurrences,duration_sum_ms FROM miniapp_diagnostic_aggregate WHERE build='client-batch-count' ORDER BY stage").all();
 assert.equal(rows.length,2);
 assert.equal(rows[0].occurrences,1);
 assert.equal(rows[0].duration_sum_ms,300);
 assert.equal(rows[1].occurrences,2);
 assert.equal(rows[1].duration_sum_ms,1500);
});
test('queue capacity accepts whole diagnostic requests, never partial requests',async()=>{
 const item={day:'2026-12-17',...event};
 let finish;const calls=[];
 const writer=createDiagnosticWriter('unused',{delayMs:0,maxBatch:4,maxPending:4,
   persist:(source,rows,prune)=>{calls.push(rows);return new Promise(resolve=>{finish=resolve;});}});
 const first=writer.enqueueBatch([item,item,item]);
 await assert.rejects(writer.enqueueBatch([item,item]),/DIAGNOSTIC_QUEUE_FULL/);
 assert.equal(writer.snapshot().accepted_events,3);
 assert.equal(writer.snapshot().rejected_events,2);
 assert.equal(writer.snapshot().pending_events,3);
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(calls.length,1);
 assert.equal(calls[0][0].occurrences,3);
 assert.equal(writer.snapshot().active_batches,1);
 finish();await first;
 assert.equal(writer.snapshot().committed_events,3);
 assert.equal(writer.snapshot().pending_events,0);
 assert.equal(writer.snapshot().batches_committed,1);
});

test('QR and Mini App telemetry share one bounded queue and one in-flight worker batch',async()=>{
 const calls=[],gates=[];
 const item={day:'2026-12-17',...event};
 const qr={pointId:'point',productId:1,eventType:'open',visitId:'visit-123456789',orderCode:null};
 const writer=createDiagnosticWriter('unused',{delayMs:0,maxBatch:8,maxPending:8,
   persist:(source,rows,prune,kind='telemetry')=>new Promise(resolve=>{calls.push({kind,rows,prune});gates.push(resolve);})});
 const t=writer.enqueue(item);
 const a=writer.enqueueQrEvent(qr),b=writer.enqueueQrEvent(qr);
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(calls.length,1);
 assert.equal(calls[0].kind,'telemetry');
 assert.equal(writer.snapshot().active_batches,1);
 const later=writer.enqueue(item);
 gates[0]();
 await t;
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(calls.length,2);
 assert.equal(calls[1].kind,'qr');
 assert.equal(calls[1].rows.length,2);
 gates[1](['inserted','duplicate']);
 assert.deepEqual(await Promise.all([a,b]),['inserted','duplicate']);
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(calls.length,3);
 assert.equal(calls[2].kind,'telemetry');
 gates[2]();await later;
 const stats=writer.snapshot();
 assert.equal(stats.pending_events,0);
 assert.equal(stats.committed_events,2);
 assert.equal(stats.qr_events.inserted_events,1);
 assert.equal(stats.qr_events.duplicate_events,1);
 assert.equal(stats.qr_events.batches_completed,1);
});
test('failed optional QR writes do not acknowledge success, or prevent the next telemetry batch',async()=>{
 const item={day:'2026-12-17',...event};
 const qr={pointId:'p',productId:1,eventType:'checkout',visitId:'visit-123456789',orderCode:null};
 const writer=createDiagnosticWriter('unused',{delayMs:0,persist:async(source,rows,prune,kind)=>{
   if(kind==='qr')throw Error('SQLITE_IOERR');
 }});
 await assert.rejects(writer.enqueueQrEvent(qr),/SQLITE_IOERR/);
 await writer.enqueue(item);
 assert.equal(writer.snapshot().qr_events.failed_events,1);
 assert.equal(writer.snapshot().committed_events,1);
});

test('sample scans share the bounded optional writer and do not retry an uncertain insert',async()=>{
 const item={day:'2026-12-17',...event};
 const sample={pointId:'sample-test'};
 const calls=[],gates=[];
 const started=[];
 const waitForStart=index=>calls.length>index?Promise.resolve():new Promise(resolve=>{started[index]=resolve;});
 const writer=createDiagnosticWriter('unused',{delayMs:0,maxBatch:3,maxPending:3,
   persist:(source,rows,prune,kind='telemetry')=>new Promise((resolve,reject)=>{
     calls.push({kind,rows});gates.push({resolve,reject});started[calls.length-1]?.();
   })});
 const t=writer.enqueue(item);
 const a=writer.enqueueSampleScan(sample);
 const b=writer.enqueueSampleScan(sample);
 const failed=assert.rejects(b,/SQLITE_IOERR/);
 const failedA=assert.rejects(a,/SQLITE_IOERR/);
 // Both scans are independent, but together with telemetry share the limit.
 await assert.rejects(writer.enqueueSampleScan(sample),/DIAGNOSTIC_QUEUE_FULL/);
 await waitForStart(0);
 assert.equal(calls.length,1);
 assert.equal(calls[0].kind,'telemetry');
 gates[0].resolve();await t;
 await waitForStart(1);
 assert.equal(calls.length,2);
 assert.equal(calls[1].kind,'sample');
 assert.equal(calls[1].rows.length,2);
 gates[1].reject(Error('SQLITE_IOERR'));
 await Promise.all([failedA,failed]);
 assert.equal(writer.snapshot().sample_scans.failed_events,2);
 assert.equal(writer.snapshot().sample_scans.rejected_events,1);
 assert.equal(writer.snapshot().pending_events,0);
 assert.equal(calls.length,2,'no automatic replay of ambiguous sample writes');
});


test('bulk maintenance retires idle diagnostic workers early but never interrupts active or queued writes',async()=>{
  const {EventEmitter}=require('node:events');
  const {createDiagnosticBatchPersister}=require('./miniapp-diagnostic-writer');
  const {createMaintenanceGate}=require('./maintenance-gate');
  const gate=createMaintenanceGate(),workers=[];
  let queued=false;
  class ControlledWorker extends EventEmitter{
    constructor(){super();workers.push(this);}
    ref(){} unref(){}
    postMessage(job){this.job=job;}
    terminate(){this.terminating=true;return new Promise(resolve=>{this.finishTermination=resolve;});}
    finish(){this.emit('exit',1);this.finishTermination?.(1);}
    reply(){this.emit('message',{id:this.job.id,ok:true,retire:false});}
  }
  const persist=createDiagnosticBatchPersister({WorkerClass:ControlledWorker,maintenance:gate,hasQueuedWork:()=>queued});
  const first=persist('test',[],false);
  const releaseBackup=await gate.acquireBackup();
  assert.equal(persist.snapshot().busy,true);
  assert.equal(workers[0].terminating,undefined,'an active write must not be terminated');
  queued=true;
  workers[0].reply();await first;
  assert.equal(persist.snapshot().bulk_idle_retirements,0,'reuse an immediately queued batch');
  const second=persist('test',[],false);
  queued=false;
  workers[0].reply();await second;
  assert.equal(workers[0].terminating,true);
  assert.equal(persist.snapshot().bulk_idle_retirements,1);
  const third=persist('test',[],false);
  assert.equal(workers.length,1,'wait for actual exit, not termination request');
  workers[0].finish();await Promise.resolve();
  assert.equal(workers.length,2);
  releaseBackup();
  workers[1].reply();await third;
  const releaseHealth=gate.tryAcquire('health_io');
  assert.equal(workers[1].terminating,undefined,'light monitoring does not force worker churn');
  releaseHealth();
  const releaseRender=gate.tryAcquireRender('weekly-report');
  await Promise.resolve();
  assert.equal(workers[1].terminating,true);
  assert.equal(persist.snapshot().bulk_idle_retirements,2);
  workers[1].finish();releaseRender();
  assert.deepEqual(persist.snapshot(),{worker_starts:2,bulk_idle_retirements:2,live_workers:0,busy:false,retiring:false});
});


test('known storage pressure rejects optional telemetry and sales QR analytics without opening a connection; sample redirects survive',async()=>{
  let paused=true;
  const calls=[];
  const item={day:'2026-12-21',...event};
  const qr={pointId:'p',productId:1,eventType:'payment_created',visitId:'visit-123456789',orderCode:'TG-test'};
  const writer=createDiagnosticWriter('unused',{delayMs:0,optionalWritesPaused:()=>paused,
    persist:async(source,rows,prune,kind='telemetry')=>{
      calls.push(kind);
      if(kind==='sample')return rows.map(r=>({id:r.pointId,city_id:null}));
      if(kind==='qr')return rows.map(()=> 'inserted');
    }});
  await assert.rejects(writer.enqueueBatch([item,item]),{code:'DIAGNOSTIC_STORAGE_PRESSURE'});
  await assert.rejects(writer.enqueueQrEvent(qr),{code:'DIAGNOSTIC_STORAGE_PRESSURE'});
  assert.deepEqual(calls,[]);
  assert.equal(writer.snapshot().pressure_rejected_events,2);
  assert.equal(writer.snapshot().qr_events.pressure_rejected_events,1);
  assert.equal(writer.snapshot().optional_writes_paused,true);
  assert.equal(writer.snapshot().pending_events,0);
  assert.deepEqual(await writer.enqueueSampleScan({pointId:'p'}),{id:'p',city_id:null});
  assert.deepEqual(calls,['sample']);
  paused=false;
  await writer.enqueue(item);
  assert.equal(await writer.enqueueQrEvent(qr),'inserted');
  assert.deepEqual(calls,['sample','telemetry','qr']);
  assert.equal(writer.snapshot().committed_events,1);
  assert.equal(writer.snapshot().qr_events.inserted_events,1);
  assert.equal(writer.snapshot().optional_writes_paused,false);
});

test('pressure arising while one batch runs drops only queued optional work, without cancelling the active commit or replaying dropped events',async()=>{
  let paused=false,finish,started;
  const began=new Promise(resolve=>{started=resolve;});
  const calls=[],item={day:'2026-12-21',...event};
  const qr={pointId:'p',productId:1,eventType:'open',visitId:'visit-123456789',orderCode:null};
  const writer=createDiagnosticWriter('unused',{delayMs:0,optionalWritesPaused:()=>paused,
    persist:(source,rows,prune,kind='telemetry')=>{
      calls.push(kind);
      if(calls.length===1)return new Promise(resolve=>{finish=resolve;started();});
      if(kind==='sample')return Promise.resolve(rows.map(r=>({id:r.pointId,city_id:null})));
      return Promise.resolve();
    }});
  const active=writer.enqueue(item);
  await began;
  const a=assert.rejects(writer.enqueue(item),{code:'DIAGNOSTIC_STORAGE_PRESSURE'});
  const sample=writer.enqueueSampleScan({pointId:'p'});
  const b=assert.rejects(writer.enqueueQrEvent(qr),{code:'DIAGNOSTIC_STORAGE_PRESSURE'});
  paused=true;
  assert.equal(writer.snapshot().active_batches,1);
  assert.deepEqual(calls,['telemetry']);
  finish();await active;
  await Promise.all([a,b]);
  assert.deepEqual(await sample,{id:'p',city_id:null});
  assert.deepEqual(calls,['telemetry','sample']);
  const stats=writer.snapshot();
  assert.equal(stats.committed_events,1);
  assert.equal(stats.pressure_dropped_events,1);
  assert.equal(stats.qr_events.pressure_dropped_events,1);
  assert.equal(stats.pending_events,0);
  assert.equal(stats.batches_started,1);
  paused=false;
  await writer.enqueue(item);
  assert.deepEqual(calls,['telemetry','sample','telemetry']);
  assert.equal(writer.snapshot().committed_events,2);
});

test('pressure rejection stays an HTTP 503; no false persistence acknowledgement',async()=>{
  const local=new Map();
  const writer=createDiagnosticWriter('unused',{optionalWritesPaused:()=>true,
    persist:async()=>{throw Error('must never persist');}});
  registerMiniAppDiagnosticRoutes({post:(name,fn)=>local.set(name,fn),get:()=>{}},{writer});
  const res={status:0,body:null,writeHead(status){this.status=status;return this;},
    end(raw){this.body=JSON.parse(raw);}};
  await local.get('/api/miniapp/diagnostics')({headers:{}},res,{body:event});
  assert.equal(res.status,503);
  assert.notEqual(res.body.ok,true);
  assert.equal(writer.snapshot().pressure_rejected_events,1);
});
