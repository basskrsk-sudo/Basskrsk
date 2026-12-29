'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-healthcheck-'));
process.env.DATA_DIR=dir;
process.env.TOKEN_SECRET='healthcheck-test-token';
const db=require('./db');
const {signToken}=require('./auth');
const {createApiPerformanceTracker}=require('./api-performance');
const {registerSiteHealthRoutes,healthProbe,metrics,recentEvents,startHealthWatcher,stopHealthWatcher,
  appendEvent,nextLoopState,shouldProbeTemporaryStorage,TEMP_PROBE_INTERVAL_MS,
  TEMP_COMPARISON_FRESH_MS,isTemporaryProbeFresh,describeIoSpike,
  shouldProbeDatabase,DATABASE_PROBE_INTERVAL_MS,
  shouldProbePersistentStorage,PERSISTENT_PROBE_INTERVAL_MS,PROBE_RETRY_INTERVAL_MS,
  MAX_MEMORY_EVENTS,MAX_EVENT_DETAIL,alertCooldownMs,sample,
  HEALTH_PROBE_TIMEOUT_MS,backupFreshness,BACKUP_OVERDUE_MS}=require('./site-health');
const {createBoundedProbe,readSqliteHealth}=require('./health-probe-runner');
const routes=new Map(),router={get:(name,handler)=>routes.set(name,handler)};
registerSiteHealthRoutes(router);
async function call(pathname,role,id){
  const handler=routes.get(pathname);
  assert.ok(handler,'Missing route '+pathname);
  const res={
    code:0,headers:{},data:null,
    setHeader(key,value){this.headers[key]=value;},
    writeHead(code,headers){this.code=code;Object.assign(this.headers,headers||{});return this;},
    end(raw){this.data=JSON.parse(raw);}
  };
  await handler({headers:role?{authorization:'Bearer '+signToken({role,id})}:{}},res,
    {params:{},query:{},body:{}});
  return res;
}
test('liveness is lightweight, readiness actually checks SQLite and persistent disk',async()=>{
  const live=await call('/api/live');
  assert.equal(live.code,200);
  assert.deepEqual(live.data,{status:'ok'});
  const ready=await call('/api/health');
  assert.equal(ready.code,200);
  assert.equal(ready.data.status,'ok');
  assert.equal(ready.data.checks.database,'ok');
  assert.equal(ready.data.checks.storage,'ok');
  assert.equal(ready.headers['Cache-Control'],'no-store, no-cache, must-revalidate');
  assert.ok(Number.isFinite(ready.data.probe_ms));
  assert.ok(Number.isFinite(ready.data.probe_sqlite_ms));
  assert.equal(ready.data.sqlite_probe_phase,'worker_exit');
  assert.ok(Number.isFinite(ready.data.sqlite_probe_phase_ms));
  assert.ok(Number.isFinite(ready.data.probe_storage_ms));
  assert.equal(ready.data.storage_probe_phase,'file_done');
  assert.ok(Number.isFinite(ready.data.storage_probe_phase_ms));
  assert.ok(!JSON.stringify(ready.data).includes(dir),'never leak data path');
  assert.equal((await healthProbe(true)).status,'ok');
});
test('public readiness reuses the actual healthy SQLite observation and reports cached timing honestly',async()=>{
  const {shouldProbePublicDatabase,PUBLIC_DATABASE_PROBE_INTERVAL_MS,PUBLIC_DATABASE_RETRY_MS}=require('./site-health');
  const now=1000000;
  assert.equal(PUBLIC_DATABASE_PROBE_INTERVAL_MS,60000);
  assert.equal(PUBLIC_DATABASE_RETRY_MS,10000);
  assert.equal(shouldProbePublicDatabase(now,0,'ok'),true);
  assert.equal(shouldProbePublicDatabase(now,now-59999,'ok'),false);
  assert.equal(shouldProbePublicDatabase(now,now-60000,'ok'),true);
  assert.equal(shouldProbePublicDatabase(now,now-9999,'error'),false);
  assert.equal(shouldProbePublicDatabase(now,now-10000,'error'),true);
  assert.equal(shouldProbePublicDatabase(now,now-10000,'ok',true),true);
  assert.equal(shouldProbePublicDatabase(now,now+1,'ok'),true);
  const first=await healthProbe(true);
  assert.equal(first.sqlite_probe_cached,false);
  const replies=await Promise.all([call('/api/health'),call('/api/health')]);
  for(const reply of replies){
    assert.equal(reply.code,200);
    assert.equal(reply.data.sqlite_probe_cached,true);
    assert.equal(reply.data.probe_sqlite_ms,null);
    assert.equal(reply.data.sqlite_probe_at_ms,first.sqlite_probe_at_ms);
    assert.equal(reply.data.sqlite_probe_phase,first.sqlite_probe_phase);
    assert.equal(reply.data.sqlite_probe_phase_ms,first.sqlite_probe_phase_ms);
    assert.ok(reply.data.sqlite_probe_age_ms>=0);
  }
  const forced=await healthProbe(true);
  assert.equal(forced.sqlite_probe_cached,false);
  assert.ok(Number.isFinite(forced.probe_sqlite_ms));
});

test('readiness becomes HTTP 503 if disk cannot be written, while liveness survives',async()=>{
  const original=fs.promises.open;
  fs.promises.open=async function(file,...rest) {
    if(String(file).includes('.hm-health-')){
      const error=new Error('Read only');
      error.code='EROFS';
      throw error;
    }
    return original.call(this,file,...rest);
  };
  try {
    const failed=await healthProbe(true);
    assert.equal(failed.status,'degraded');
    assert.equal(failed.checks.storage,'error');
    const reply=await call('/api/health');
    assert.equal(reply.code,503);
    assert.equal(reply.data.checks.storage,'error');
    assert.equal((await call('/api/live')).code,200);
    assert.ok(!JSON.stringify(reply.data).includes('EROFS'));
  }finally{
    fs.promises.open=original;
    await healthProbe(true);
  }
});
test('only active admin can inspect process metrics and in-memory event history',async()=>{
  db.prepare('INSERT INTO admins(id,login,password_hash,role,active) VALUES(?,?,?,?,?)')
    .run(5991,'hm-monitor-admin','ignored','admin',1);
  db.prepare('INSERT INTO admins(id,login,password_hash,role,active) VALUES(?,?,?,?,?)')
    .run(5992,'hm-monitor-disabled','ignored','admin',0);
  for(const [role,id]of [[null,null],['manager',5991],['founder',5991],['admin',5992]]){
    const reply=await call('/api/admin/system-health',role,id);
    assert.equal(reply.code,401);
    assert.equal(reply.data.events,undefined);
  }
  startHealthWatcher();
  appendEvent('restart_gap','warning','Обнаружен перерыв наблюдения');
  const r=await call('/api/admin/system-health','admin',5991);
  assert.equal(r.data.events_retention,'process');
  assert.equal(r.code,200);
  assert.ok(['ok','degraded'].includes(r.data.status));
  assert.ok(r.data.memory.rss_mb>0);
  assert.ok(r.data.memory_profile.node_heap_total_mb>=r.data.memory.heap_used_mb-1);
  assert.ok(Array.isArray(r.data.memory_profile.startup));
  assert.ok(Array.isArray(r.data.memory_profile.optional_bot_modules_loaded));
  assert.ok(r.data.memory_profile.optional_bot_modules_loaded.length<=7);
  assert.deepEqual(r.data.memory_profile.sqlite_config,db.SQLITE_MEMORY_CONFIG);
  assert.equal(db.SQLITE_MEMORY_CONFIG.cache_size_pragma,db.prepare('PRAGMA cache_size').get().cache_size);
  assert.equal(db.SQLITE_MEMORY_CONFIG.page_size_bytes,db.prepare('PRAGMA page_size').get().page_size);
  assert.equal(typeof r.data.memory_profile.analytics_cache.entries,'number');
  assert.equal((await call('/api/live')).data.memory_profile,undefined);
  assert.ok(r.data.uptime_seconds>=0);
  assert.ok(r.data.events.some(x=>x.event_type==='startup'));
  assert.ok(r.data.events.some(x=>x.event_type==='restart_gap'));
  assert.equal(r.headers['Cache-Control'],'private, no-store');
  assert.ok(recentEvents().length>=2);
  assert.equal(r.data.events.some(x=>x.path||x.user_id||x.token),false);
  assert.equal(r.data.events.some(x=>String(x.detail).includes(dir)),false);
  assert.ok((await metrics()).timestamp);
  assert.ok(r.data.api_performance);
  assert.equal(r.data.checkout_diagnostics.cache_ms,15000);
  assert.ok(Number.isInteger(r.data.health_read_workers.worker_starts));
  assert.ok(Number.isInteger(r.data.health_read_workers.combined_batches));
  assert.ok(r.data.health_read_workers.active_workers<=1);
  assert.ok(r.data.health_read_workers.pending_reads<=2);
  assert.ok(Number.isInteger(r.data.max_access_reads.worker_starts));
  assert.ok(Number.isInteger(r.data.max_access_reads.timeouts));
  assert.equal(typeof r.data.max_access_reads.in_flight,'boolean');
  assert.equal((await call('/api/live')).data.max_access_reads,undefined);
  assert.equal(r.data.hosted_payment_diagnostics.retention,'process');
  assert.equal(r.data.hosted_payment_diagnostics.alert_cooldown_ms,900000);
  assert.ok(Number.isInteger(r.data.checkout_diagnostics.worker_starts));
  assert.ok(Number.isInteger(r.data.checkout_diagnostics.requests));
  assert.ok(Number.isInteger(r.data.miniapp_diagnostic_writes.batches_started));
  assert.ok(Number.isInteger(r.data.miniapp_diagnostic_writes.committed_events));
  assert.ok(Number.isInteger(r.data.miniapp_diagnostic_writes.worker.bulk_idle_retirements));
  assert.ok(r.data.miniapp_diagnostic_writes.worker.live_workers<=1);
  // Retired QR analytics must not leave diagnostic counters behind.
  assert.equal(Object.hasOwn(r.data.miniapp_diagnostic_writes,'qr_events'),false);
  assert.equal(Object.hasOwn(r.data.miniapp_diagnostic_writes,'sample_scans'),false);
  assert.ok(Array.isArray(r.data.slow_operations));
  assert.ok(Array.isArray(r.data.recent_slow_sync_operations));
  assert.ok(Array.isArray(r.data.recent_slow_sqlite_operations));
  assert.ok(r.data.recent_slow_sqlite_operations.length<=32);
  assert.ok(Array.isArray(r.data.event_loop_stalls));
  assert.ok(r.data.event_loop_stalls.length<=8);
  assert.ok(Array.isArray(r.data.health_history));
  assert.ok(r.data.health_history.length<=288);
  assert.ok(r.data.backup===null||typeof r.data.backup.running==='boolean');
  assert.ok(r.data.cpu_throttle===null || typeof r.data.cpu_throttle.available==='boolean');
  assert.ok(Array.isArray(r.data.api_performance.slow_routes));
  assert.equal(r.data.database_journal_mode,db.JOURNAL_MODE);
  assert.ok(['wal','delete'].includes(r.data.database_journal_mode));
  assert.ok(r.data.io_probe === null || r.data.io_probe.storage_probe_cached ||
    Number.isFinite(r.data.io_probe.storage_write_ms));
});


test('event-loop alerts are based on actual histogram latency and remain quiet on single spikes',()=>{
  let state={slowSamples:0,healthySamples:0,warning:false};
  state=nextLoopState(state,1550,25);
  assert.equal(state.warning,false,'one slow tick must not spam Telegram');
  state=nextLoopState(state,60,22);
  assert.equal(state.warning,false,'clean tick resets transient warning');
  state=nextLoopState(state,1600,35);
  state=nextLoopState(state,1800,27);
  assert.equal(state.warning,true,'repeated pauses should alert');
  state=nextLoopState(state,50,22);
  assert.equal(state.warning,true,'one recovery sample is not sufficient');
  state=nextLoopState(state,50,22);
  assert.equal(state.warning,false,'second clean sample recovers');
  state=nextLoopState(state,5200,100);
  assert.equal(state.warning,true,'extreme pause alerts immediately');
  const state2=nextLoopState({slowSamples:0,healthySamples:0,warning:false},150,800);
  assert.equal(state2.warning,false,'a single high p99 reading should not trigger');
  assert.equal(nextLoopState(state2,155,900).warning,true,'two high p99 readings trigger');
});

test('auxiliary capacity checks are skipped on either timed-out data probe',()=>{
  const {shouldSkipCapacityProbe}=require('./site-health');
  assert.equal(shouldSkipCapacityProbe({sqlite_probe_timed_out:true,storage_probe_timed_out:false}),true);
  assert.equal(shouldSkipCapacityProbe({sqlite_probe_timed_out:false,storage_probe_timed_out:true}),true);
  assert.equal(shouldSkipCapacityProbe({sqlite_probe_timed_out:false,storage_probe_timed_out:false}),false);
  assert.equal(shouldSkipCapacityProbe(null),false);
  assert.equal(shouldSkipCapacityProbe({status:'ok',probe_sqlite_ms:1500}),true);
  assert.equal(shouldSkipCapacityProbe({status:'ok',probe_storage_ms:1500}),true);
  assert.equal(shouldSkipCapacityProbe({status:'ok',probe_storage_ms:1499}),false);
  assert.equal(shouldSkipCapacityProbe({status:'ok',probe_storage_ms:null}),false);
  assert.equal(shouldSkipCapacityProbe({status:'degraded',probe_storage_ms:1800}),false);
});

test('healthy SQLite checks run every fifteen minutes and anomalies retry after one minute',()=>{
  const now=Date.now();
  assert.equal(DATABASE_PROBE_INTERVAL_MS,900000);
  assert.equal(shouldProbeDatabase(now,0,'ok'),true);
  assert.equal(shouldProbeDatabase(now,now-60000,'ok'),false);
  assert.equal(shouldProbeDatabase(now,now-300000,'ok'),false);
  assert.equal(shouldProbeDatabase(now,now-900000,'ok'),true);
  assert.equal(shouldProbeDatabase(now,now-60000,'error'),true);
  assert.equal(shouldProbeDatabase(now,now-60000,'ok',true),true);
  assert.equal(shouldProbeDatabase(now,now-30000,'error'),false);
  assert.equal(shouldProbeDatabase(now,now+60000,'ok'),true);
});
test('temporary disk probe runs at startup or on anomalies, with bounded retries',()=>{
  const healthy={checks:{storage:'ok',database:'ok'},probe_storage_ms:12};
  const now=Date.now();
  assert.equal(TEMP_PROBE_INTERVAL_MS,300000);
  assert.equal(shouldProbeTemporaryStorage(now,0,healthy,20,15,0),true);
  assert.equal(shouldProbeTemporaryStorage(now,now-60000,healthy,20,15,0),false);
  assert.equal(shouldProbeTemporaryStorage(now,now-86400000,healthy,20,15,0),false);
  const old=now-TEMP_PROBE_INTERVAL_MS;
  assert.equal(shouldProbeTemporaryStorage(now,old,
    {checks:{storage:'error'},probe_storage_ms:10},20,15,0),true);
  assert.equal(shouldProbeTemporaryStorage(now,old,
    {checks:{storage:'ok'},probe_storage_ms:2000},20,15,0),true);
  assert.equal(shouldProbeTemporaryStorage(now,old,healthy,1800,15,0),true);
  assert.equal(shouldProbeTemporaryStorage(now,old,healthy,20,850,0),true);
  assert.equal(shouldProbeTemporaryStorage(now,old,healthy,20,15,1700),true);
  assert.equal(shouldProbeTemporaryStorage(now,now-60000,healthy,1800,15,0),false);
});
test('file comparisons never infer a zero /tmp delay from missing or stale probes',()=>{
  const t=Date.parse('2026-11-19T12:00:00Z');
  assert.equal(TEMP_COMPARISON_FRESH_MS,120000);
  assert.equal(isTemporaryProbeFresh(t,t-60000),true);
  assert.equal(isTemporaryProbeFresh(t,t-121000),false);
  assert.equal(isTemporaryProbeFresh(t,0),false);
  assert.match(describeIoSpike({storage_write_ms:2600,temp_write_ms:null,temp_status:'stale'}),/Нет свежего измерения/);
  assert.match(describeIoSpike({storage_write_ms:2600,temp_write_ms:null,temp_status:'not_sampled'}),/Нет свежего измерения/);
  assert.equal(shouldProbeTemporaryStorage(t,t-TEMP_PROBE_INTERVAL_MS,
    {checks:{storage:'ok'},probe_storage_ms:10,probe_sqlite_ms:1600},20,15,0),true);
});
test('diagnostics expose both timer drift and measured event-loop latency',async()=>{
  startHealthWatcher();
  await sample();
  const measurement=await metrics();
  assert.ok(Number.isFinite(measurement.event_loop_max_ms));
  assert.ok(Number.isFinite(measurement.event_loop_p99_ms));
  assert.ok(Number.isFinite(measurement.sample_schedule_drift_ms));
  assert.ok(measurement.io_probe === null || measurement.io_probe.sqlite_probe_cached || Number.isFinite(measurement.io_probe.sqlite_ms));
  assert.ok(measurement.cpu_throttle===null || typeof measurement.cpu_throttle.available==='boolean');
  assert.equal(measurement.event_loop_delay_ms,measurement.event_loop_max_ms,'legacy field tracks actual maximum');
});

test('API diagnostics use bounded samples and registered route templates',()=>{
  const tracker=createApiPerformanceTracker({maxRoutes:2,samplesPerRoute:3});
  tracker.record('GET /api/products',10,200);
  tracker.record('GET /api/products',20,200);
  tracker.record('GET /api/products',50,500);
  tracker.record('GET /api/products',30,200);
  tracker.record('POST /api/orders/:id',15,200);
  tracker.record('GET /api/*',70,404);
  const result=tracker.snapshot();
  assert.equal(result.total_requests,6);
  assert.equal(result.sample_window_per_route,3);
  assert.ok(result.tracked_routes<=3,'overflow must not grow without bound');
  const products=result.slow_routes.find(row=>row.route==='GET /api/products');
  assert.equal(products.requests,4);
  assert.equal(products.server_errors,1);
  assert.equal(products.samples,3);
  assert.equal(products.p95_ms,50);
  assert.equal(products.avg_ms,33);
  assert.equal(result.slow_routes.some(row=>row.route.includes('some-private-id')),false);
});


test('two separate async file probes distinguish /data from /tmp slowdown',()=>{
  assert.match(describeIoSpike({storage_write_ms:12500,temp_write_ms:40,temp_status:'ok'}),/\/data/);
  assert.match(describeIoSpike({storage_write_ms:5000,temp_write_ms:6000,temp_status:'ok'}),/Обе файловые пробы/);
  assert.match(describeIoSpike({storage_write_ms:15,temp_write_ms:20,temp_status:'ok'}),/Файловые пробы быстрые/);
  assert.match(describeIoSpike({storage_write_ms:15,temp_write_ms:6000,temp_status:'ok'}),/\/tmp/);
  assert.match(describeIoSpike({storage_write_ms:6000,temp_write_ms:100,temp_status:'error'}),/не прошло проверку/);
});

test('monitoring compares /data and /tmp without exposing private filesystem paths',async()=>{
  startHealthWatcher();
  await sample();
  const m=await metrics();
  assert.ok(m.io_probe===null || m.io_probe.sqlite_probe_cached || Number.isFinite(m.io_probe.sqlite_ms));
  if(m.io_probe!==null){
    assert.ok(m.io_probe.storage_probe_cached ||
      Number.isFinite(m.io_probe.storage_write_ms));
    assert.ok(['ok','error','stale','not_sampled'].includes(m.io_probe.temp_status));
    if(['ok','error'].includes(m.io_probe.temp_status))assert.ok(Number.isFinite(m.io_probe.temp_write_ms));
    else assert.equal(m.io_probe.temp_write_ms,null);
  }
  const raw=JSON.stringify(m);
  assert.ok(!raw.includes(dir),'full data directory must never be returned to clients');
  await sample();
  stopHealthWatcher();
});

test('persistent storage write probes back off for sixty minutes but detect failure on force',async()=>{
  const now=Date.now();
  assert.equal(shouldProbePersistentStorage(now,0,'ok'),true);
  assert.equal(shouldProbePersistentStorage(now,now-60000,'ok'),false);
  assert.equal(shouldProbePersistentStorage(now,now-PERSISTENT_PROBE_INTERVAL_MS,'ok'),true);
  assert.equal(PERSISTENT_PROBE_INTERVAL_MS,3600000);
  const {PUBLIC_STORAGE_PROBE_INTERVAL_MS}=require('./site-health');
  assert.equal(PUBLIC_STORAGE_PROBE_INTERVAL_MS,1800000);
  assert.equal(shouldProbePersistentStorage(now,now-1800000,'ok'),false);
  assert.equal(shouldProbePersistentStorage(now,now-1800000,'ok',false,PUBLIC_STORAGE_PROBE_INTERVAL_MS),true);
  assert.equal(shouldProbePersistentStorage(now,now-1799999,'ok',false,PUBLIC_STORAGE_PROBE_INTERVAL_MS),false);
  assert.equal(shouldProbePersistentStorage(now,now-60000,'error'),false);
  assert.equal(shouldProbePersistentStorage(now,now-PROBE_RETRY_INTERVAL_MS,'error'),true);
  assert.equal(shouldProbePersistentStorage(now,now-PROBE_RETRY_INTERVAL_MS,'ok',true),true);
  const original=fs.promises.open;
  let probes=0;
  fs.promises.open=async function(file,...args){
    if(String(file).startsWith(dir+path.sep) && String(file).includes('.hm-health-'))probes++;
    return original.call(this,file,...args);
  };
  try {
    const first=await healthProbe(true);
    const second=await healthProbe(true,{reuseStorage:true,reuseDatabase:true});
    assert.equal(second.sqlite_probe_cached,true);
    assert.equal(second.probe_sqlite_ms,null,'cached SQLite timing must not look like a fresh zero');
    assert.equal(first.checks.storage,'ok');
    assert.equal(second.storage_probe_cached,true);
    assert.equal(second.probe_storage_ms,null,'cached timing must not appear as a new measurement');
    assert.equal(probes,1,'one /data write check for short interval');
    const forced=await healthProbe(true);
    assert.equal(forced.storage_probe_cached,false);
    assert.equal(probes,2,'explicit forced health probe always checks disk');
  } finally {
    fs.promises.open=original;
  }
});

test('monitoring history is bounded in RAM and never creates or writes diagnostic SQLite tables',()=>{
  const tables=()=>db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('site_health_events','site_health_heartbeat')").all();
  assert.deepEqual(tables(),[],'clean DB must not create monitoring tables');
  const before=db.prepare('SELECT total_changes() AS n').get().n;
  const orig=console.warn;console.warn=()=>{};
  try {
    for(let i=0;i<MAX_MEMORY_EVENTS+7;i++)appendEvent('event_loop','warning','slow '+i);
    appendEvent('invalid','warning','must not store');
  } finally {console.warn=orig;}
  const rows=recentEvents(1000);
  assert.equal(rows.length,MAX_MEMORY_EVENTS);
  assert.equal(rows[0].detail,'slow '+(MAX_MEMORY_EVENTS+6));
  assert.equal(rows.at(-1).detail,'slow 7');
  rows[0].detail='changed';
  assert.notEqual(recentEvents(1)[0].detail,'changed','snapshot must not mutate journal');
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
  assert.deepEqual(tables(),[]);
  assert.equal(Object.keys(require.cache).some(file=>file.endsWith('/health-write-queue.js')),false);
  assert.equal(alertCooldownMs('event_loop'),60*60000);
  assert.equal(alertCooldownMs('database'),20*60000);
});
test('legacy diagnostic tables and their history remain untouched',()=>{
  db.exec('CREATE TABLE site_health_events(id INTEGER PRIMARY KEY, detail TEXT); CREATE TABLE site_health_heartbeat(id INTEGER PRIMARY KEY,last_seen_at TEXT)');
  db.prepare('INSERT INTO site_health_events VALUES(?,?)').run(1,'old event');
  db.prepare('INSERT INTO site_health_heartbeat VALUES(?,?)').run(1,'2026-11-20T08:00:00Z');
  appendEvent('startup','info','new event');
  assert.equal(db.prepare('SELECT detail FROM site_health_events WHERE id=1').get().detail,'old event');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM site_health_events').get().n,1);
  assert.equal(db.prepare('SELECT last_seen_at FROM site_health_heartbeat WHERE id=1').get().last_seen_at,'2026-11-20T08:00:00Z');
});

test('capacity statfs checks share healthy cache and force fresh samples only when requested',async()=>{
  const {storageCapacityProbe,STORAGE_CAPACITY_INTERVAL_MS}=require('./site-health');
  assert.equal(STORAGE_CAPACITY_INTERVAL_MS,3600000);
  const original=fs.promises.statfs;
  let calls=0;
  fs.promises.statfs=async()=>{calls++;return {bavail:100000,bsize:4096}};
  try{
    const fresh=await storageCapacityProbe(true);
    const cached=await storageCapacityProbe();
    assert.equal(fresh.cached,false);
    assert.equal(cached.cached,true);
    assert.equal(cached.durationMs,null);
    assert.equal(cached.free,fresh.free);
    assert.equal(calls,1);
    await Promise.all([storageCapacityProbe(true),storageCapacityProbe(true)]);
    assert.equal(calls,2,'overlapping statfs checks share one in-flight request');
  }finally{fs.promises.statfs=original;}
});

test('bounded probe releases callers at deadline without starting another native operation',async()=>{
  let calls=0,release;
  const probe=createBoundedProbe(()=>{
    calls++;
    if(calls===1)return new Promise(resolve=>{release=resolve;});
    return 'new value';
  },{timeoutMs:25});
  const first=probe();
  assert.strictEqual(probe(),first);
  const timed=await first;
  assert.equal(timed.timedOut,true);
  assert.equal(timed.value,null);
  assert.strictEqual(probe(),first);
  assert.equal(calls,1);
  release('late success');
  await new Promise(resolve=>setImmediate(resolve));
  const recovered=await probe();
  assert.equal(recovered.timedOut,false);
  assert.equal(recovered.value,'new value');
  assert.equal(calls,2);
});
test('both read-only SQLite diagnostics have bounded startup headroom without changing disk or payment deadlines',()=>{
  const {SQLITE_HEALTH_PROBE_TIMEOUT_MS,CHECKOUT_HEALTH_PROBE_TIMEOUT_MS,HEALTH_PROBE_TIMEOUT_MS}=require('./health-probe-runner');
  assert.equal(SQLITE_HEALTH_PROBE_TIMEOUT_MS,4000);
  assert.equal(CHECKOUT_HEALTH_PROBE_TIMEOUT_MS,4000);
  assert.equal(HEALTH_PROBE_TIMEOUT_MS,2500);
  assert.ok(SQLITE_HEALTH_PROBE_TIMEOUT_MS<6000&&CHECKOUT_HEALTH_PROBE_TIMEOUT_MS<6000,'external observer deadline');
});
test('SQLite timeout captures only safe phase and keeps single-flight slot until native read finishes',async()=>{
  let calls=0,release,mark;
  const probe=createBoundedProbe(onPhase=>{
    calls++;mark=onPhase;
    if(calls===1){onPhase('db_read');onPhase('arbitrary untrusted detail');return new Promise(resolve=>{release=resolve;});}
    onPhase('worker_exit');return 'ok';
  },{timeoutMs:25,trackSqlitePhase:true});
  const first=await probe();
  assert.equal(first.timedOut,true);
  assert.equal(first.value,null);
  assert.equal(first.phase,'db_read');
  assert.ok(Number.isFinite(first.phaseMs));
  mark('db_close');mark('worker_exit');
  assert.strictEqual(await probe(),first);
  assert.equal(first.phase,'db_read','late completion must not rewrite cached observation');
  assert.equal(calls,1);
  release('ok');
  await new Promise(resolve=>setImmediate(resolve));
  const recovered=await probe();
  assert.equal(recovered.timedOut,false);
  assert.equal(recovered.phase,'worker_exit');
  assert.equal(recovered.value,'ok');
  assert.equal(calls,2);
});
test('worker progress never releases the bounded read before actual successful worker exit',async()=>{
  const {EventEmitter}=require('node:events');
  let instance,opts;
  class FakeWorker extends EventEmitter{
    constructor(_filename,options){super();instance=this;opts=options;}
    unref(){}
  }
  const phases=[];
  let completed=false;
  const job=readSqliteHealth('/synthetic-path',{WorkerClass:FakeWorker,onPhase:p=>phases.push(p)})
    .then(value=>{completed=true;return value;});
  assert.equal(opts.workerData.trackSqlitePhase,true);
  instance.emit('message',{phase:'db_open'});
  instance.emit('message',{phase:'db_read'});
  instance.emit('message',{phase:'db_close'});
  instance.emit('message',{phase:'worker_exit'});
  instance.emit('message',{ok:true,value:'ok'});
  await Promise.resolve();
  assert.equal(completed,false);
  instance.emit('exit',0);
  assert.equal(await job,'ok');
  assert.deepEqual(phases,['db_open','db_read','db_close','worker_exit']);
});

test('isolated SQLite health probe reads a real database and rejects a missing one without creating it',async()=>{
  const ready=createBoundedProbe(()=>readSqliteHealth(db.DB_PATH));
  assert.equal((await ready()).value,'ok');
  const missing=path.join(dir,'missing-health-probe.db');
  const bad=createBoundedProbe(()=>readSqliteHealth(missing));
  const failed=await bad();
  assert.equal(failed.failed,true);
  assert.equal(failed.value,null);
  assert.equal(fs.existsSync(missing),false);
});
test('CPU and full bounded diagnostics are retained in the RAM event journal',()=>{
  const detail='CPU: '+ 'x'.repeat(400)+' final diagnostic';
  const originalWarn=console.warn;console.warn=()=>{};
  try{
    appendEvent('cpu','warning',detail);
    assert.equal(recentEvents(1)[0].event_type,'cpu');
    assert.equal(recentEvents(1)[0].detail,detail);
    appendEvent('cpu','warning','x'.repeat(MAX_EVENT_DETAIL+20));
    assert.equal(recentEvents(1)[0].detail.length,MAX_EVENT_DETAIL);
  }finally{console.warn=originalWarn;}
});
test('backup freshness uses cached timestamps and flags a missed successful backup',()=>{
  const now=Date.now();
  const base={configured:true,schedule_known:true};
  assert.equal(backupFreshness(null,now).status,'disabled');
  assert.equal(backupFreshness({configured:true},now).status,'unknown');
  assert.equal(backupFreshness({...base,last_success_at_cached:new Date(now-25*3600000).toISOString()},now).status,'ok');
  assert.equal(backupFreshness({...base,last_success_at_cached:new Date(now-BACKUP_OVERDUE_MS-1).toISOString()},now).status,'overdue');
  assert.equal(backupFreshness({...base,last_success_at_cached:new Date(now+10000).toISOString()},now).status,'unknown');
  assert.equal(backupFreshness(base,now,now-1000).status,'pending');
  assert.equal(backupFreshness({...base,result:'failed'},now,now-1000).status,'missing');
  assert.equal(backupFreshness(base,now,now-BACKUP_OVERDUE_MS-1).status,'missing');
});
test('automatic tier review is retired in both startup scheduling and sale attribution',()=>{
  const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
  const payment=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  assert.doesNotMatch(source,/dailyTierReviewEnabled|checkAllPartnerTiers|partnerTierReviewTimer/);
  assert.doesNotMatch(payment,/checkPartnerTierForOrder|automaticTierReviewEnabled|checkAndUpgradePartnerTier/);
  assert.match(payment,/function resolveOrderCommission\(/);
  const policy=require('./partner-tier-policy');
  assert.equal(policy.automaticTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'1'}),false);
  assert.equal(policy.dailyTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'1',PARTNER_DAILY_TIER_REVIEW:'1'}),false);
});
test('stalled persistent probe reports readiness failure while liveness and sampling continue',async()=>{
  stopHealthWatcher();
  // Do not race a previous watcher sample with the deliberately stuck probe.
  await sample();
  await healthProbe(true);
  const original=fs.promises.open;
  let calls=0,release;
  fs.promises.open=async function(file,...args){
    if(String(file).startsWith(dir+path.sep)&&String(file).includes('.hm-health-')){
      calls++;
      if(calls===1)await new Promise(resolve=>{release=resolve;});
    }
    return original.call(this,file,...args);
  };
  try{
    const before=Date.now();
    const failed=await healthProbe(true);
    assert.equal(failed.status,'degraded');
    assert.equal(failed.storage_probe_timed_out,true);
    assert.equal(failed.storage_probe_phase,'file_open');
    assert.ok(Number.isFinite(failed.storage_probe_phase_ms));
    assert.ok(Date.now()-before<HEALTH_PROBE_TIMEOUT_MS+4000);
    const repeated=await healthProbe(true);
    assert.equal(repeated.storage_probe_timed_out,true);
    assert.equal(calls,1,'must not launch a second write probe while the first is stuck');
    assert.equal((await call('/api/live')).code,200);
    assert.equal((await call('/api/health')).code,503);
    const sampleStartedAt=Date.now();
    await sample();
    const data=await metrics();
    assert.ok(Date.parse(data.sampled_at)>=sampleStartedAt,'sampler must complete a new iteration');
    assert.equal(data.checks.storage,'error');
    assert.equal(data.persistent_write_probe.in_flight,true);
    assert.ok(data.persistent_write_probe.shared_calls>=1);
    assert.ok(data.persistent_write_probe.deadline_timeouts>=1);
  }finally{
    fs.promises.open=original;
    release?.();
    let recovered;
    for(let i=0;i<20;i++){
      await new Promise(resolve=>setTimeout(resolve,25));
      recovered=await healthProbe(true);
      if(recovered.checks.storage==='ok')break;
    }
    assert.equal(recovered?.checks.storage,'ok');
  }
});

test('public checkout-health route checks a real quote without creating an order or reserving stock',async()=>{
  stopHealthWatcher();
  const gateway=require('./yookassa');
  const original=gateway.isConfigured;
  gateway.isConfigured=()=>true;
  try{
    db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)')
      .run('health-checkout-shop','Private health test shop','','🐾');
    const productId=Number(db.prepare(
      'INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)'
    ).run('health-checkout-product','Private health test product','treats','🐾','','[]').lastInsertRowid);
    const variantId=Number(db.prepare(
      'INSERT INTO product_variants(product_id,weight,price,active,sort_order) VALUES(?,?,?,?,?)'
    ).run(productId,'50 g',257,1,1).lastInsertRowid);
    db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)').run(variantId,'health-checkout-shop',3);
    const before=db.prepare('SELECT total_changes() n').get().n;
    const orders=db.prepare('SELECT COUNT(*) n FROM orders').get().n;
    const combined=await call('/api/qr-readiness');
    assert.equal(combined.code,200);
    assert.equal(combined.data.version,1);
    assert.equal(combined.data.status,'ok');
    assert.equal(combined.data.health.status,'ok');
    assert.deepEqual(combined.data.health.checks,{database:'ok',storage:'ok'});
    assert.deepEqual(combined.data.checkout,{status:'ok',code:'ok'});
    assert.match(combined.headers['Cache-Control'],/no-store/);
    assert.ok(!JSON.stringify(combined.data).includes('Private health test'));
    assert.ok(!JSON.stringify(combined.data).includes(dir));
    const replies=await Promise.all([call('/api/checkout-health'),call('/api/checkout-health')]);
    for(const reply of replies){
      assert.equal(reply.code,200);
      assert.deepEqual(reply.data,{status:'ok',code:'ok'});
      assert.match(reply.headers['Cache-Control'],/no-store/);
    }
    assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n,orders);
    assert.equal(db.prepare('SELECT qty FROM stock WHERE variant_id=? AND point_id=?').get(variantId,'health-checkout-shop').qty,3);
    // An independent storage failure must not be masked by a healthy quote.
    const originalOpen=fs.promises.open;
    fs.promises.open=async function(file,...args){
      if(String(file).includes('.hm-health-'))throw Object.assign(Error('private storage detail'),{code:'EROFS'});
      return originalOpen.call(this,file,...args);
    };
    try{
      await healthProbe(true);
      const degraded=await call('/api/qr-readiness');
      assert.equal(degraded.code,503);
      assert.equal(degraded.data.status,'degraded');
      assert.equal(degraded.data.health.checks.storage,'error');
      assert.deepEqual(degraded.data.checkout,{status:'ok',code:'ok'});
      assert.ok(!JSON.stringify(degraded.data).includes('private storage detail'));
    }finally{
      fs.promises.open=originalOpen;
      await healthProbe(true);
    }
    gateway.isConfigured=()=>false;
    const combinedUnconfigured=await call('/api/qr-readiness');
    assert.equal(combinedUnconfigured.code,503);
    assert.equal(combinedUnconfigured.data.status,'degraded');
    assert.equal(combinedUnconfigured.data.health.status,'ok');
    assert.deepEqual(combinedUnconfigured.data.checkout,{status:'degraded',code:'payment_not_configured'});
    const unavailable=await call('/api/checkout-health');
    assert.equal(unavailable.code,503);
    assert.deepEqual(unavailable.data,{status:'degraded',code:'payment_not_configured'});
    assert.equal((await call('/api/live')).code,200);
  }finally{gateway.isConfigured=original;}
});

test('light sampler continues during maintenance without launching optional file probes',async()=>{
  stopHealthWatcher();
  const {maintenanceGate}=require('./maintenance-gate');
  const release=maintenanceGate.tryAcquire('backup');
  assert.equal(typeof release,'function');
  const original=fs.promises.open;
  let calls=0;
  fs.promises.open=async function(file,...args){
    if(String(file).includes('.hm-health-'))calls++;
    return original.call(this,file,...args);
  };
  try{
    await sample();
    assert.equal(calls,0,'no optional disk writes during a backup');
    const m=await metrics();
    assert.equal(m.io_probe.maintenance_skipped,true);
    assert.equal(m.io_probe.sqlite_ms,null);
    assert.equal(m.io_probe.storage_write_ms,null);
    assert.ok(Number.isFinite(m.cpu_percent));
    assert.equal(m.maintenance.active.name,'backup');
    assert.equal((await call('/api/live')).code,200);
    assert.equal((await call('/api/health')).code,200,'public readiness remains available');
  }finally{fs.promises.open=original;release();}
});

test('storage probe reports the stalled write phase and counts real starts, not repeated waits',async()=>{
  let release,starts=0;
  const probe=createBoundedProbe(async phase=>{
    starts++;phase('file_open');phase('file_write');
    if(starts===1)await new Promise(resolve=>{release=resolve;});
    phase('file_close');phase('file_unlink');phase('file_done');
    return 'ok';
  },{timeoutMs:15,trackStoragePhase:true});
  const first=await probe();
  assert.equal(first.timedOut,true);
  assert.equal(first.phase,'file_write');
  assert.strictEqual(await probe(),first);
  assert.deepEqual(probe.snapshot(),{native_starts:1,shared_calls:1,deadline_timeouts:1,in_flight:true});
  release();
  await new Promise(resolve=>setImmediate(resolve));
  const recovered=await probe();
  assert.equal(recovered.value,'ok');assert.equal(recovered.phase,'file_done');
  assert.equal(probe.snapshot().native_starts,2);
  assert.equal(probe.snapshot().deadline_timeouts,1);
});


test('optional analytics pressure uses cached bad/slow observations and bulk state, not a new disk probe',()=>{
  const {optionalAnalyticsPressure,optionalAnalyticsPaused}=require('./site-health');
  const dbOk={database:'ok',durationMs:25,timedOut:false};
  const diskOk={storage:'ok',durationMs:20,timedOut:false};
  const healthy={databaseProbe:dbOk,storageProbe:diskOk};
  assert.equal(optionalAnalyticsPressure(),false,'cold startup is not a known incident');
  assert.equal(optionalAnalyticsPressure(healthy),false);
  for(const p of [
    {...healthy,databaseProbe:{database:'error',timedOut:true,durationMs:2500}},
    {...healthy,storageProbe:{storage:'error',timedOut:false,durationMs:10}},
    {...healthy,databaseProbe:{...dbOk,durationMs:1500}},
    {...healthy,storageProbe:{...diskOk,durationMs:1500}},
    {...healthy,incidentPending:true},{...healthy,bulkActive:true},
  ])assert.equal(optionalAnalyticsPressure(p),true);
  assert.equal(optionalAnalyticsPressure({...healthy,databaseProbe:{...dbOk,durationMs:1499}}),false);
  const {maintenanceGate}=require('./maintenance-gate');
  const release=maintenanceGate.tryAcquire('backup');
  assert.equal(typeof release,'function');
  try{assert.equal(optionalAnalyticsPaused(),true);}finally{release();}
});

test('inventory admission diagnostics preserve every cached readiness threshold',()=>{
  const {evaluatePersistentStorageInspection:evaluate}=require('./site-health');
  const now=10000000;
  const good={now,databaseProbe:{database:'ok',durationMs:1499,timedOut:false},databaseAt:now-900000,
    storageProbe:{storage:'ok',durationMs:1499,timedOut:false},storageAt:now-3600000};
  assert.equal(evaluate(good).allowed,true);
  const cases=[
    [{active:'health_io'},'health_io'],
    [{bulkActive:true},'maintenance'],
    [{active:'backup'},'maintenance'],
    [{databaseIncident:true},'database_recovery'],
    [{storageIncident:true},'storage_recovery'],
    [{databaseProbe:null},'database_missing'],
    [{storageProbe:null},'storage_missing'],
    [{databaseProbe:{database:'error',timedOut:true,durationMs:1}},'database_timeout'],
    [{storageProbe:{storage:'error',timedOut:false,durationMs:1}},'storage_error'],
    [{databaseProbe:{database:'ok',durationMs:1500}},'database_slow'],
    [{storageProbe:{storage:'ok',durationMs:1500}},'storage_slow'],
    [{storageProbe:{storage:'ok',durationMs:null}},'storage_timing_unknown'],
    [{databaseAt:now-900001},'database_stale'],
    [{storageAt:now-3600001},'storage_stale'],
    [{storageAt:now+1},'storage_stale'],
  ];
  for(const [overrides,reason] of cases){
    const status=evaluate({...good,...overrides});
    assert.equal(status.allowed,false,reason);
    assert.ok(status.reasons.includes(reason),reason);
  }
  const bad=evaluate({...good,databaseProbe:{database:'error',durationMs:5,detail:'private'},storageIncident:true});
  assert.deepEqual(bad.reasons,['storage_recovery','database_error']);
  assert.doesNotMatch(JSON.stringify(bad),/private/);
});
