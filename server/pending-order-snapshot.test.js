'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {EventEmitter}=require('node:events');
const {DatabaseSync}=require('node:sqlite');
const {createPendingOrderSnapshotReader,createPendingOrderSnapshotBroker,IDLE_REUSE_MS,pendingSnapshotRetryDelay,FAILED_READ_RETRY_MS,MAX_FAILED_READ_RETRY_MS}=require('./pending-order-snapshot');

const empty=()=>({ok:true,deadline:{ok:true,expiry:null},alerts:{ok:true,rows:[]}});
const populated=expiry=>({ok:true,deadline:{ok:true,expiry},alerts:{ok:true,rows:[{id:7,point_id:'p'}]}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('both idle schedulers share one worker and tolerate a brief timer offset',async()=>{
  let reads=0,now=0;
  const broker=createPendingOrderSnapshotBroker({read:async()=>{reads++;return empty();},now:()=>now});
  assert.deepEqual(await Promise.all([broker.expiry('db'),broker.rows('db')]),[null,[]]);
  assert.equal(reads,1);
  now=IDLE_REUSE_MS-1;
  assert.deepEqual(await broker.rows('db'),[]);
  assert.equal(reads,1);
  now=IDLE_REUSE_MS;
  await broker.expiry('db');
  assert.equal(reads,2);
  broker.invalidate();
  await broker.rows('db');
  assert.equal(reads,3,'new reservation must not use a previous empty result');
  await broker.rows('different-db');
  assert.equal(reads,4,'another source must never reuse the previous source result');
});

test('new reservation wake waits for existing worker to exit, then reads fresh generation',async()=>{
  const readers=[];
  const broker=createPendingOrderSnapshotBroker({read:()=>new Promise(resolve=>readers.push(resolve))});
  const old=broker.expiry('db');
  await tick();assert.equal(readers.length,1);
  broker.invalidate();
  const next=broker.expiry('db'),alerts=broker.rows('db');
  await tick();assert.equal(readers.length,1,'no overlapping worker');
  readers[0](empty());
  assert.equal(await old,null);
  await tick();assert.equal(readers.length,2);
  readers[1](populated('2026-12-08 10:00:00'));
  assert.equal(await next,'2026-12-08 10:00:00');
  assert.deepEqual(await alerts,[{id:7,point_id:'p'}]);
});

test('nonempty snapshots and partial failures never enter idle cache; one failed query does not hide another',async()=>{
  let reads=0;
  const broker=createPendingOrderSnapshotBroker({read:async()=>{
    reads++;
    if(reads===1)return {ok:true,deadline:{ok:true,expiry:null},alerts:{ok:false,code:'SQLITE_ERROR'}};
    if(reads===2)return {ok:true,deadline:{ok:false},alerts:{ok:true,rows:[{id:1}]}};
    if(reads===3)throw new Error('mount unavailable');
    return populated('2026-12-08 10:00:00');
  }});
  const first=await Promise.allSettled([broker.expiry('db'),broker.rows('db')]);
  assert.equal(first[0].value,null);
  assert.equal(first[1].status,'rejected');
  const second=await Promise.allSettled([broker.expiry('db'),broker.rows('db')]);
  assert.equal(second[0].status,'rejected');
  assert.deepEqual(second[1].value,[{id:1}]);
  await assert.rejects(broker.rows('db'),/mount unavailable/);
  broker.invalidate(); // A new reservation bypasses failed-read cooldown.
  assert.equal(await broker.expiry('db'),'2026-12-08 10:00:00');
  await broker.rows('db');
  assert.equal(reads,5);
});

test('full read failures share bounded retry windows without treating errors as an empty queue',async()=>{
  let reads=0,now=100000;
  const broker=createPendingOrderSnapshotBroker({now:()=>now,read:async()=>{
    reads++;
    if(reads===1)throw new Error('mount unavailable');
    if(reads===2)return {ok:true,deadline:{ok:false},alerts:{ok:false}};
    if(reads===3)return empty();
    throw new Error('mount unavailable again');
  }});
  const first=await Promise.allSettled([broker.expiry('db'),broker.rows('db')]);
  assert.equal(reads,1);
  for(const item of first){
    assert.equal(item.status,'rejected');
    assert.equal(item.reason.retryAfterMs,FAILED_READ_RETRY_MS);
    assert.equal(pendingSnapshotRetryDelay(item.reason,15000),FAILED_READ_RETRY_MS);
  }
  now+=15000;
  await assert.rejects(broker.rows('db'),e=>e.retryAfterMs===15000);
  assert.equal(reads,1);
  now+=15000;
  await assert.rejects(broker.expiry('db'),e=>e.retryAfterMs===MAX_FAILED_READ_RETRY_MS);
  now+=30000;
  await assert.rejects(broker.rows('db'),e=>e.retryAfterMs===30000);
  assert.equal(reads,2);
  now+=30000;
  assert.equal(await broker.expiry('db'),null);
  assert.equal(reads,3);
  now+=IDLE_REUSE_MS;
  await assert.rejects(broker.rows('db'),e=>e.retryAfterMs===FAILED_READ_RETRY_MS);
  assert.equal(reads,4,'success resets backoff');
  broker.invalidate();
  await assert.rejects(broker.rows('db'),e=>e.retryAfterMs===FAILED_READ_RETRY_MS);
  assert.equal(reads,5,'new reservation wakes immediately');
  assert.equal(pendingSnapshotRetryDelay(new Error('other'),15000),15000);
});

test('failure from an invalidated in-flight read does not delay a newly committed reservation',async()=>{
  const jobs=[];
  const broker=createPendingOrderSnapshotBroker({read:()=>new Promise((resolve,reject)=>jobs.push({resolve,reject}))});
  const old=broker.expiry('db');
  const observed=assert.rejects(old,/old failure/);
  await tick();
  broker.invalidate();
  const next=broker.rows('db');
  jobs[0].reject(new Error('old failure'));
  await observed;
  await tick();
  assert.equal(jobs.length,2);
  jobs[1].resolve(populated('2026-12-08 10:00:00'));
  assert.deepEqual(await next,[{id:7,point_id:'p'}]);
});

test('snapshot worker returns only deadline and routing metadata, handles legacy deadlines separately, never writes',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-shared-snapshot-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'test.db');
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY,point_id TEXT,created_at TEXT,status TEXT,reservation_status TEXT,reservation_expires_at TEXT,customer_phone TEXT);"+
    "CREATE TABLE unpaid_order_alert_log(order_id INTEGER,alert_type TEXT);"+
    "CREATE TABLE unpaid_order_admin_alert_log(order_id INTEGER,alert_type TEXT,target_chat_id TEXT,status TEXT,created_at TEXT);"+
    "INSERT INTO orders VALUES(1,'old',datetime('now','-2 hours'),'pending','active','2000-01-01 00:00:00','private'),"+
    "(2,'current',datetime('now','-2 minutes'),'pending','active','2999-01-01 00:00:00','private'),"+
    "(3,'paid',datetime('now'),'paid','consumed','1900-01-01 00:00:00','private'),"+
    "(4,'no-expiry',datetime('now'),'pending','active',NULL,'private');"+
    "INSERT INTO unpaid_order_alert_log VALUES(2,'pending');"+
    "INSERT INTO unpaid_order_admin_alert_log VALUES(2,'pending','123','failed',datetime('now','-1 minute'))");
  db.close();
  const before=fs.readFileSync(file);
  const read=createPendingOrderSnapshotReader();
  const result=await read(file);
  assert.equal(result.deadline.expiry,'2000-01-01 00:00:00');
  assert.deepEqual(result.alerts.rows.map(r=>r.id),[2,4]);
  assert.equal(result.alerts.rows[0].manager_logged,2);
  assert.equal(result.alerts.rows[0].admin_retry_due,1);
  assert.equal(Object.hasOwn(result.alerts.rows[0],'customer_phone'),false);
  assert.deepEqual(fs.readFileSync(file),before);
  const missing=path.join(dir,'missing.db');
  await assert.rejects(read(missing),/snapshot reader/);
  assert.equal(fs.existsSync(missing),false);
  const broken=new DatabaseSync(file);
  broken.exec('DROP TABLE unpaid_order_admin_alert_log');broken.close();
  const partial=await read(file);
  assert.equal(partial.deadline.expiry,'2000-01-01 00:00:00');
  assert.equal(partial.alerts.ok,false);
});

test('a worker result is not released until worker exit; timeout waits for termination',async()=>{
  let worker,terminated=0;
  class Fake extends EventEmitter{
    constructor(){super();worker=this;}
    terminate(){terminated++;return Promise.resolve(0);}
  }
  const read=createPendingOrderSnapshotReader({WorkerClass:Fake,timeoutMs:1000});
  let done=false;
  const result=read('db').then(x=>{done=true;return x;});
  worker.emit('message',empty());
  await tick();assert.equal(done,false);
  worker.emit('exit',0);assert.deepEqual(await result,empty());
  const stuck=createPendingOrderSnapshotReader({WorkerClass:Fake,timeoutMs:10});
  await assert.rejects(stuck('db'),/timed out/);
  assert.equal(terminated,1);
});

test('both production schedulers use the same broker, reservation wake invalidates prior read',()=>{
  const payment=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  const alerts=fs.readFileSync(path.join(__dirname,'unpaid-order-alerts.js'),'utf8');
  assert.match(payment,/readExpiry: \(\) => readSharedReservationExpiry\(db\.DB_PATH\)/);
  assert.match(alerts,/backgroundRead: \(\) => readSharedPendingAlertRows\(db\.DB_PATH\)/);
  assert.match(payment,/invalidatePendingOrderSnapshot\(\);\s*wakeUnpaidOrderAlertScheduler\(paymentSummary\.created_at\);\s*reservationCleanupScheduler\.wakeForExpiry\(paymentSummary\.reservation_expires_at\)/);
  assert.match(payment,/if\(changed\)\{\s*invalidatePendingOrderSnapshot\(\);\s*reservationCleanupScheduler\.wakeForExpiry\(updated\.reservation_expires_at\)/);
});

test('idle schedulers coalesce even with ten seconds drift but a new committed reservation bypasses cache',async()=>{
  let now=0,reads=0,reply=empty();
  const broker=createPendingOrderSnapshotBroker({now:()=>now,read:async()=>{reads++;return reply;}});
  await broker.expiry('db');
  now=10000;
  assert.deepEqual(await broker.rows('db'),[]);
  assert.equal(reads,1);
  assert.equal(broker.snapshot().empty_cache_hits,1);
  reply=populated('2999-01-01 00:00:00');
  broker.invalidate();
  assert.equal(await broker.expiry('db'),reply.deadline.expiry);
  assert.equal(reads,2);
  assert.equal(broker.snapshot().worker_starts,2);
  assert.equal(broker.snapshot().invalidations,1);
  assert.equal(broker.snapshot().active_workers,0);
  await broker.rows('db');
  assert.equal(reads,3,'nonempty snapshots are not reused');
});

test('idle slots converge after different wake times without exceeding five minutes',async()=>{
  const {nextIdlePendingRecheckDelay,IDLE_RECHECK_PERIOD_MS,IDLE_RECHECK_OFFSET_MS}=require('./pending-order-snapshot');
  const midnight=Date.parse('2026-12-18T00:00:00Z');
  assert.equal(nextIdlePendingRecheckDelay(midnight),IDLE_RECHECK_OFFSET_MS);
  for(const time of [midnight+1000,midnight+12000,midnight+32000]){
    const delay=nextIdlePendingRecheckDelay(time);
    assert.ok(delay>0&&delay<=IDLE_RECHECK_PERIOD_MS);
    assert.equal(time+delay,midnight+IDLE_RECHECK_OFFSET_MS);
  }
  assert.equal(nextIdlePendingRecheckDelay(midnight+IDLE_RECHECK_OFFSET_MS),IDLE_RECHECK_PERIOD_MS);
  let now=midnight+IDLE_RECHECK_OFFSET_MS,reads=0;
  const broker=createPendingOrderSnapshotBroker({now:()=>now,read:async()=>{reads++;return empty();}});
  for(let i=0;i<12;i++){
    const slot=now;
    await broker.expiry('db');
    now=slot+10000;await broker.rows('db');
    assert.equal(reads,i+1);
    now+=nextIdlePendingRecheckDelay(now);
    assert.equal(now,slot+IDLE_RECHECK_PERIOD_MS);
  }
  broker.invalidate();
  await broker.rows('db');assert.equal(reads,13);
});
