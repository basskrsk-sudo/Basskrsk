'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {inspectCheckout,publicCheckoutResult,createCheckoutHealthProbe,CHECKOUT_CACHE_MS,CHECKOUT_TIMEOUT_CACHE_MS}=require('./checkout-health');
const {createBoundedProbe,readCheckoutHealth,createSharedHealthReaders,SQLITE_HEALTH_PROBE_TIMEOUT_MS,CHECKOUT_HEALTH_PROBE_TIMEOUT_MS}=require('./health-probe-runner');

// No partners or owners table: the diagnostic must not read identities.
function seed(database){
  database.exec("CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,addr TEXT,city_id TEXT,active INTEGER,is_hub INTEGER);"+
    "CREATE TABLE products(id INTEGER PRIMARY KEY,slug TEXT,name TEXT,active INTEGER,archived_at TEXT);"+
    "CREATE TABLE product_variants(id INTEGER PRIMARY KEY,product_id INTEGER,weight TEXT,price INTEGER,active INTEGER);"+
    "CREATE TABLE stock(variant_id INTEGER,point_id TEXT,qty INTEGER,PRIMARY KEY(variant_id,point_id));"+
    "INSERT INTO points VALUES('shop','Private shop name','','krsk',1,0),('hub','Hub','','krsk',1,1),('closed','Closed','','krsk',0,0);"+
    "INSERT INTO products VALUES(1,'sample','Private product name',1,NULL),(2,'archived','Archived',1,'2026-01-01');"+
    "INSERT INTO product_variants VALUES(11,1,'50 g',257,1),(12,2,'100 g',300,1),(13,1,'25 g',100,0);"+
    "INSERT INTO stock VALUES(11,'shop',3),(11,'hub',5),(11,'closed',5),(12,'shop',5),(13,'shop',5);");
}
function withDb(fn){
  const database=new DatabaseSync(':memory:');
  try{seed(database);return fn(database);}finally{database.close();}
}
test('real QR cart and authoritative price/receipt calculation are checked without writes or leaked data',()=>{
  withDb(database=>{
    const before=database.prepare('SELECT total_changes() n').get().n;
    assert.deepEqual(inspectCheckout(database),{status:'ok',code:'ok'});
    assert.equal(database.prepare("SELECT qty FROM stock WHERE point_id='shop' AND variant_id=11").get().qty,3);
    assert.equal(database.prepare('SELECT total_changes() n').get().n,before);
    assert.equal(Object.keys(require.cache).some(file=>file.endsWith('/server/db.js')),false);
  });
});
test('inactive, archived and warehouse stock cannot mask the lack of a valid sample',()=>{
  withDb(database=>{
    database.exec("UPDATE stock SET qty=0 WHERE point_id='shop' AND variant_id=11");
    assert.deepEqual(inspectCheckout(database),{status:'unverified',code:'no_stock'});
  });
});
test('invalid live price is detected rather than excluded from sample selection',()=>{
  withDb(database=>{
    database.exec('UPDATE product_variants SET price=0 WHERE id=11');
    assert.deepEqual(inspectCheckout(database),{status:'degraded',code:'invalid_price'});
  });
});
test('read-only worker checks a genuine SQLite file without changing it or initializing application data',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-checkout-health-'));
  const filename=path.join(directory,'sample.db');
  try{
    const database=new DatabaseSync(filename);seed(database);database.close();
    const before=fs.readFileSync(filename);
    const probe=createBoundedProbe(()=>readCheckoutHealth(filename));
    const result=await probe();
    assert.equal(result.failed,false);
    assert.deepEqual(result.value,{status:'ok',code:'ok'});
    assert.deepEqual(fs.readFileSync(filename),before);
    const missing=path.join(directory,'missing.db');
    const invalid=await createBoundedProbe(()=>readCheckoutHealth(missing))();
    assert.equal(invalid.failed,true);
    assert.equal(fs.existsSync(missing),false);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
test('requests share one probe, have a short cache, and check payment configuration without exposing credentials',async()=>{
  let t=1000,calls=0,configured=true,release;
  const probe=createCheckoutHealthProbe({
    run:()=>{calls++;return calls===1?new Promise(r=>{release=r;}):{status:'ok',code:'ok'};},
    isPaymentConfigured:()=>configured,now:()=>t,
  });
  const a=probe(),b=probe();
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  release({status:'ok',code:'ok',secret:'must not leak'});
  assert.deepEqual(await a,{status:'ok',code:'ok'});
  assert.deepEqual(await b,{status:'ok',code:'ok'});
  await probe();assert.equal(calls,1);
  t+=CHECKOUT_CACHE_MS+1;
  await probe();assert.equal(calls,2);
  configured=false;
  assert.deepEqual(await probe(),{status:'degraded',code:'payment_not_configured'});
  assert.equal(calls,2);
  assert.deepEqual(publicCheckoutResult({status:'degraded',code:'SECRET'}),{status:'degraded',code:'db_read_error'});
});
test('a stuck checkout diagnostic times out and never starts another worker until it ends',async()=>{
  let t=1000,calls=0,release;
  const probe=createCheckoutHealthProbe({
    run:()=>{calls++;return calls===1?new Promise(r=>{release=r;}):{status:'ok',code:'ok'};},
    isPaymentConfigured:()=>true,now:()=>t,timeoutMs:20,
  });
  assert.deepEqual(await probe(),{status:'degraded',code:'timeout'});
  t+=CHECKOUT_CACHE_MS+1;
  assert.deepEqual(await probe(),{status:'degraded',code:'timeout'});
  assert.equal(calls,1);
  assert.equal(probe.snapshot().worker_starts,1);
  assert.equal(probe.snapshot().timeout_results,2);
  release({status:'ok',code:'ok'});
  await new Promise(r=>setImmediate(r));
  t+=CHECKOUT_CACHE_MS+1;
  assert.deepEqual(await probe(),{status:'ok',code:'ok'});
  assert.equal(calls,2);
});

test('QR fallback burst: 6000 requests per minute share at most four actual diagnostic starts',async()=>{
  let t=1000,starts=0,healthy=true,configured=true;
  const check=createCheckoutHealthProbe({
    run:()=>{starts++;return healthy?{status:'ok',code:'ok'}:{status:'degraded',code:'db_read_error'};},
    isPaymentConfigured:()=>configured,now:()=>t
  });
  assert.equal(CHECKOUT_CACHE_MS,15000);
  for(let second=0;second<60;second++){
    t=1000+second*1000;
    const replies=await Promise.all(Array.from({length:100},()=>check()));
    assert.ok(replies.every(x=>x.status==='ok'&&x.code==='ok'));
  }
  assert.equal(starts,4);
  const counters=check.snapshot();
  assert.equal(counters.requests,6000);
  assert.equal(counters.worker_starts,4);
  assert.equal(counters.cache_hits+counters.shared_requests,5996);
  assert.equal(counters.cache_ms,15000);
  // A new one-minute observation is not served from the preceding minute.
  healthy=false;t=61000;
  assert.deepEqual(await check(),{status:'degraded',code:'db_read_error'});
  assert.equal(starts,5);
  configured=false;
  assert.deepEqual(await check(),{status:'degraded',code:'payment_not_configured'});
  assert.equal(starts,5);
  configured=true;healthy=true;
  assert.deepEqual(await check(),{status:'ok',code:'ok'});
  assert.equal(starts,6);
  assert.equal(check.snapshot().unconfigured_requests,1);
});


test('simultaneous real schema and checkout diagnostics share one short-lived worker',async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-shared-health-'));
  const filename=path.join(directory,'sample.db');
  try{
    const database=new DatabaseSync(filename);seed(database);database.close();
    const before=fs.readFileSync(filename);
    const readers=createSharedHealthReaders(filename);
    const schema=createBoundedProbe(onPhase=>readers.sqlite({onPhase}),{
      timeoutMs:SQLITE_HEALTH_PROBE_TIMEOUT_MS,trackSqlitePhase:true});
    const checkout=createCheckoutHealthProbe({run:()=>readers.checkout(),
      isPaymentConfigured:()=>true,timeoutMs:CHECKOUT_HEALTH_PROBE_TIMEOUT_MS});
    const [health,quote]=await Promise.all([schema(),checkout()]);
    assert.equal(health.failed,false);
    assert.equal(health.value,'ok');
    assert.deepEqual(quote,{status:'ok',code:'ok'});
    assert.deepEqual(fs.readFileSync(filename),before);
    assert.equal(readers.snapshot().worker_starts,1);
    assert.equal(readers.snapshot().combined_batches,1);
    // A real checkout failure cannot turn a successful schema read into
    // a synthetic healthy checkout, or vice versa.
    const changed=new DatabaseSync(filename);
    changed.exec('UPDATE product_variants SET price=0 WHERE id=11');changed.close();
    const secondReaders=createSharedHealthReaders(filename);
    const [independent,broken]=await Promise.all([
      createBoundedProbe(()=>secondReaders.sqlite())(),
      createCheckoutHealthProbe({run:()=>secondReaders.checkout(),isPaymentConfigured:()=>true})()
    ]);
    assert.equal(independent.value,'ok');
    assert.deepEqual(broken,{status:'degraded',code:'invalid_price'});
    assert.equal(secondReaders.snapshot().worker_starts,1);
    const missing=path.join(directory,'missing.db');
    const badReaders=createSharedHealthReaders(missing);
    const [badSchema,badCheckout]=await Promise.all([
      createBoundedProbe(()=>badReaders.sqlite())(),
      createCheckoutHealthProbe({run:()=>badReaders.checkout(),isPaymentConfigured:()=>true})()
    ]);
    assert.equal(badSchema.failed,true);
    assert.deepEqual(badCheckout,{status:'degraded',code:'db_read_error'});
    assert.equal(fs.existsSync(missing),false);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('shared reader never starts overlapping workers, even after an independent schema result or caller timeout',async()=>{
  const {EventEmitter}=require('node:events');
  const instances=[];
  let tick=1000;
  class FakeWorker extends EventEmitter{
    constructor(_filename,options){super();this.options=options;instances.push(this);}
    unref(){}
  }
  const waitTurn=()=>new Promise(resolve=>setTimeout(resolve,10));
  const readers=createSharedHealthReaders('/synthetic-path',{WorkerClass:FakeWorker,coalesceMs:0,now:()=>tick});
  const schema=readers.sqlite();
  const checkout=createBoundedProbe(()=>readers.checkout(),{timeoutMs:50})();
  await waitTurn();
  assert.equal(instances.length,1);
  assert.deepEqual(instances[0].options.workerData.kinds,['health-sqlite-read','health-checkout-read']);
  instances[0].emit('message',{kind:'health-sqlite-read',phase:'db_close'});
  instances[0].emit('message',{kind:'health-sqlite-read',ok:true,value:'ok'});
  assert.equal(await schema,'ok');
  const queued=readers.sqlite().then(()=>assert.fail('expired queued schema should not run'),e=>e.message);
  assert.equal((await checkout).timedOut,true);
  await waitTurn();
  assert.equal(instances.length,1);
  assert.equal(readers.snapshot().active_workers,1);
  assert.equal(readers.snapshot().pending_reads,1);
  tick+=SQLITE_HEALTH_PROBE_TIMEOUT_MS+1;
  instances[0].emit('message',{kind:'health-checkout-read',ok:true,value:{status:'ok',code:'ok'}});
  instances[0].emit('exit',0);
  assert.equal(await queued,'SQLITE_HEALTH_QUEUE_EXPIRED');
  assert.equal(readers.snapshot().expired_before_start,1);
  assert.equal(instances.length,1,'expired work must not start another worker');
  const fresh=readers.sqlite();
  await waitTurn();
  assert.equal(instances.length,2);
  assert.deepEqual(instances[1].options.workerData.kinds,['health-sqlite-read']);
  let finished=false;void fresh.then(()=>{finished=true;});
  instances[1].emit('message',{kind:'health-sqlite-read',ok:true,value:'ok'});
  await Promise.resolve();
  assert.equal(finished,true,'completed schema read need not wait for isolate teardown');
  assert.equal(readers.snapshot().active_workers,1);
  const next=readers.checkout();
  await waitTurn();
  assert.equal(instances.length,2,'worker slot retained until actual exit');
  instances[1].emit('exit',0);
  assert.equal(await fresh,'ok');
  await waitTurn();
  assert.equal(instances.length,3);
  let quoteFinished=false;void next.then(()=>{quoteFinished=true;});
  instances[2].emit('message',{kind:'health-checkout-read',ok:true,value:{status:'ok',code:'ok'}});
  await Promise.resolve();
  assert.equal(quoteFinished,true,'completed checkout read need not wait for isolate teardown');
  assert.equal(readers.snapshot().active_workers,1);
  const queuedAfterQuote=readers.checkout();
  await waitTurn();
  assert.equal(instances.length,3,'no overlapping worker after early checkout result');
  assert.deepEqual(await next,{status:'ok',code:'ok'});
  instances[2].emit('exit',0);
  await waitTurn();
  assert.equal(instances.length,4);
  instances[3].emit('message',{kind:'health-checkout-read',ok:true,value:{status:'degraded',code:'invalid_price'}});
  assert.deepEqual(await queuedAfterQuote,{status:'degraded',code:'invalid_price'});
  instances[3].emit('exit',0);
});


test('a recovered checkout timeout is rechecked after the confirmation cooldown, not served for 15 seconds',async()=>{
  let t=1000,starts=0,release;
  const check=createCheckoutHealthProbe({run:()=>{starts++;return starts===1?
    new Promise(r=>{release=r;}):{status:'ok',code:'ok'};},
    isPaymentConfigured:()=>true,now:()=>t,timeoutMs:20});
  assert.equal(CHECKOUT_TIMEOUT_CACHE_MS,3000);
  assert.deepEqual(await check(),{status:'degraded',code:'timeout'});
  release({status:'ok',code:'ok'});
  await new Promise(r=>setImmediate(r));
  t+=CHECKOUT_TIMEOUT_CACHE_MS-1;
  assert.deepEqual(await check(),{status:'degraded',code:'timeout'});
  assert.equal(starts,1,'late result does not retroactively mark timeout healthy');
  t+=1;
  const replies=await Promise.all(Array.from({length:100},()=>check()));
  assert.ok(replies.every(x=>x.status==='ok'&&x.code==='ok'));
  assert.equal(starts,2,'only one new actual probe after cooldown');
  t+=CHECKOUT_CACHE_MS-1;
  assert.deepEqual(await check(),{status:'ok',code:'ok'});
  assert.equal(starts,2,'successful cache still lasts 15s');
});

test('timeout cooldown under fallback burst never starts a second stuck native read',async()=>{
  let t=1000,starts=0,release;
  const check=createCheckoutHealthProbe({run:()=>{starts++;return new Promise(r=>{release=r;});},
    isPaymentConfigured:()=>true,now:()=>t,timeoutMs:20});
  for(let second=0;second<60;second++){
    t=1000+second*1000;
    const replies=await Promise.all(Array.from({length:100},()=>check()));
    assert.ok(replies.every(x=>x.status==='degraded'&&x.code==='timeout'));
  }
  assert.equal(starts,1);
  assert.equal(check.snapshot().worker_starts,1);
  release({status:'ok',code:'ok'});
  await new Promise(r=>setImmediate(r));
});
