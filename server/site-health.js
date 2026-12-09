'use strict';

// Lightweight, privacy-safe health/readiness and in-process diagnostics.
// Public endpoints expose only "ok"/"error"; internal metrics require an
// active admin account. Independent outage detection lives in GitHub Actions.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireActiveAdmin } = require('./routes-auth');
const { sendTelegram } = require('./telegram');
const { snapshotApiPerformance } = require('./api-performance');
const { sampleCpuThrottling, snapshotOperations, snapshotSlowSyncOperations } = require('./runtime-diagnostics');
const { eventLoopStallProfiler } = require('./event-loop-stall-profiler');
const { createHealthHistory } = require('./health-history');
const { correlateBackupWithHealth, describeBackupStall } = require('./backup-load-correlation');
const {snapshotSlowSqlite,selectSqliteOperation}=require('./sqlite-runtime-diagnostics');
const {createBoundedProbe,readSqliteHealth,readCheckoutHealth,HEALTH_PROBE_TIMEOUT_MS}=require('./health-probe-runner');
const {createCheckoutHealthProbe}=require('./checkout-health');
const {maintenanceGate}=require('./maintenance-gate');
const {createIoAlertTracker,createDelayedSampler,IO_CONFIRM_INTERVAL_MS,HEALTH_STARTUP_DELAY_MS}=require('./health-io-alerts');
const checkoutHealthProbe=createCheckoutHealthProbe({
  run:()=>readCheckoutHealth(db.DB_PATH),
  isPaymentConfigured:()=>require('./yookassa').isConfigured(),
});
// Backup module is loaded lazily to avoid initializing its scheduler during
// lightweight public readiness checks. Sampling never reads its SQLite state.
function backupStatus(includeSchedule=false){
  try{return require('./backup').getBackupRuntimeStatus(includeSchedule);}
  catch(_){return null;}
}

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const BOOTED_AT = Date.now();
const HEALTH_CACHE_MS = 10000;
const SAMPLE_INTERVAL_MS = 60000;
// Tracker.ru checks /api/live independently; the existing GitHub monitor
// retains end-to-end checks. In-process CPU/RAM samples remain minute-based.
// Healthy DB reads are spaced 15 minutes apart; persistent write and
// capacity probes are spaced 60 minutes apart. Anomalies shorten the interval, but
// never create an unbounded stream of diagnostic writes.
const DATABASE_PROBE_INTERVAL_MS = 15 * 60 * 1000;
const PERSISTENT_PROBE_INTERVAL_MS = 60 * 60 * 1000;
// Keep the previous readiness freshness limit for external requests.
const PUBLIC_STORAGE_PROBE_INTERVAL_MS = 30 * 60 * 1000;
const PROBE_RETRY_INTERVAL_MS = 5 * 60 * 1000;
const TEMP_PROBE_INTERVAL_MS = PROBE_RETRY_INTERVAL_MS;
const STORAGE_CAPACITY_INTERVAL_MS = 60 * 60 * 1000;
const TEMP_COMPARISON_FRESH_MS = 2 * 60 * 1000;
// No new timers or persistent metric writes: a bounded 5-minute snapshot is
// added to the existing one-minute health sample, with an extra row on spikes.
const healthHistory=createHealthHistory({maxSamples:288,minSpacingMs:5*60*1000});
const ALERT_COOLDOWN_MS = 20 * 60 * 1000;
const LOOP_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
function alertCooldownMs(type) {
  return type === 'event_loop' ? LOOP_ALERT_COOLDOWN_MS : ALERT_COOLDOWN_MS;
}
const MAX_RECENT_EVENTS = 35;
const MAX_MEMORY_EVENTS = 100;
const healthEvents = [];
const MAX_EVENT_DETAIL = 1500;
const BACKUP_OVERDUE_MS=26*60*60*1000;
const WARNING_MEMORY_RATIO = 0.85;
const {readContainerMemory,memoryMetrics}=require('./container-memory');
const WARNING_DISK_BYTES = 100 * 1024 * 1024;
let currentHealth = null;
let lastHealthAt = 0;
let healthInFlight = null;
let lastDatabaseProbe = null;
let lastDatabaseProbeAt = 0;
let lastPersistentStorageProbe = null;
let lastPersistentStorageProbeAt = 0;
let sampleInFlight = null;
let healthFileCounter = 0;
let lastSample = null;
let previousSampleAt = BOOTED_AT;
let expectedSampleIntervalMs=SAMPLE_INTERVAL_MS;
let previousCpuUsage = process.cpuUsage();
let lastTemporaryStorageProbe = null;
let lastTemporaryStorageProbeAt = 0;
let lastCapacityProbe=null,lastCapacityProbeAt=0,capacityInFlight=null;
let highCpuSamples = 0;
const boundedDatabase=createBoundedProbe(()=>readSqliteHealth(db.DB_PATH));
const boundedPersistentStorage=createBoundedProbe(()=>checkStorageWritable(DATA_DIR));
const boundedTemporaryStorage=createBoundedProbe(()=>checkStorageWritable(os.tmpdir()));
const boundedCapacity=createBoundedProbe(()=>storageFreeBytes());
const boundedCpuThrottle=createBoundedProbe(()=>sampleCpuThrottling());
// Long pauses (>750ms p99, >1500ms max) are still measured accurately with
// a 100ms sampling resolution instead of a continuous 20ms timer.
const loopHistogram = monitorEventLoopDelay({resolution:100});
let loopState={slowSamples:0,healthySamples:0,warning:false};
const sampler=createDelayedSampler({sample,intervalMs:SAMPLE_INTERVAL_MS,
  onError:e=>console.warn('[health] sample failed:',e.code||'unknown')});
const lastAlerts = new Map();
const states = new Map();
const ioAlerts=createIoAlertTracker({record:appendEvent,notify:alert});

// Historical site_health_* tables in existing installations are deliberately
// left untouched. Monitoring no longer reads, creates or updates them.
function limitMemory() { return readContainerMemory().limit; }
async function storageFreeBytes() {
  try {
    if (typeof fs.promises.statfs !== 'function') return null;
    const stat = await fs.promises.statfs(DATA_DIR);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch (_) { return null; }
}
// Healthy capacity checks can be shared by admin views and the existing
// sampler. On a stalled mount keep at most one statfs in flight.
async function storageCapacityProbe(force=false){
  const now=Date.now();
  if(capacityInFlight)return capacityInFlight;
  const interval=lastCapacityProbe?.free==null?PROBE_RETRY_INTERVAL_MS:STORAGE_CAPACITY_INTERVAL_MS;
  if(!force&&lastCapacityProbe&&now>=lastCapacityProbeAt&&now-lastCapacityProbeAt<interval)
    return {...lastCapacityProbe,durationMs:null,cached:true};
  capacityInFlight=(async()=>{
    const result=await boundedCapacity();
    lastCapacityProbe={free:result.value,durationMs:result.durationMs,
      cached:false,timed_out:result.timedOut,probe_at_ms:result.at};
    lastCapacityProbeAt=result.at;
    return lastCapacityProbe;
  })();
  try{return await capacityInFlight;}
  finally{capacityInFlight=null;}
}
function appendEvent(type, severity, detail) {
  // All keys/details are server-created, bounded strings. No HTTP input is saved.
  if (!['startup','restart_gap','recovered','database','storage','memory','disk','cpu','event_loop','backup','storage_capacity','storage_incident'].includes(type)) return;
  if (!['info','warning','critical'].includes(severity)) return;
  const event={event_type:type,severity,detail:String(detail).slice(0,MAX_EVENT_DETAIL),
    created_at:new Date().toISOString().slice(0,19).replace('T',' ')};
  healthEvents.push(event);
  if(healthEvents.length>MAX_MEMORY_EVENTS)healthEvents.shift();
  // Amvera collects stdout/stderr separately from the application's SQLite.
  // Record transitions only, never per-request metrics or customer data.
  if(severity==='info')console.info('[health]',JSON.stringify(event));
  else console.warn('[health]',JSON.stringify(event));
}
// Persistent-storage readiness is intentionally asynchronous: a slow /data
// mount must never freeze HTTP requests, Telegram polling or payments.
async function checkStorageWritable(directory = DATA_DIR) {
  const started = performance.now();
  let storage = 'ok', handle = null;
  const probeDir = path.resolve(directory);
  const name = path.join(probeDir, '.hm-health-' + process.pid + '-' +
    Date.now() + '-' + (++healthFileCounter));
  try {
    // Startup already requires the data directory. Do not issue a redundant
    // mkdir or silently recreate a missing mount during a readiness probe.
    handle = await fs.promises.open(name, 'wx', 0o600);
    await handle.writeFile('1');
  } catch (_) { storage = 'error'; }
  finally {
    if (handle) {
      try { await handle.close(); }
      catch (_) { storage = 'error'; }
      // Only remove a probe file this attempt actually opened. A failed open
      // must not issue another I/O request on a stalled filesystem.
      try { await fs.promises.unlink(name); }
      catch (error) { if (error.code !== 'ENOENT') storage = 'error'; }
    }
  }
  return { storage, durationMs: Math.round(performance.now() - started) };
}
function shouldSkipCapacityProbe(health){
  return health?.sqlite_probe_timed_out===true||health?.storage_probe_timed_out===true;
}
function shouldProbePersistentStorage(nowMs,lastAt,lastStatus,urgent=false,healthyIntervalMs=PERSISTENT_PROBE_INTERVAL_MS) {
  const interval=urgent||lastStatus!=='ok'?PROBE_RETRY_INTERVAL_MS:healthyIntervalMs;
  return !lastAt || nowMs < lastAt || nowMs - lastAt >= interval;
}
function shouldProbeDatabase(nowMs,lastAt,lastStatus,urgent=false) {
  const interval=urgent||lastStatus!=='ok'?SAMPLE_INTERVAL_MS:DATABASE_PROBE_INTERVAL_MS;
  return !lastAt || nowMs<lastAt || nowMs-lastAt>=interval;
}
async function healthProbe(force = false, {reuseStorage = !force,reuseDatabase=false,urgentStorage=false,
  confirmDatabase=false,confirmStorage=false} = {}) {
  const now = Date.now();
  if (!force && currentHealth && now - lastHealthAt < HEALTH_CACHE_MS) return currentHealth;
  if (healthInFlight) return healthInFlight;
  healthInFlight = (async () => {
    const started = performance.now();
    const sqliteCached=reuseDatabase && !!lastDatabaseProbe &&
      !(confirmDatabase&&now-lastDatabaseProbeAt>=IO_CONFIRM_INTERVAL_MS) &&
      !shouldProbeDatabase(now,lastDatabaseProbeAt,lastDatabaseProbe.database,urgentStorage);
    const cached = reuseStorage && !!lastPersistentStorageProbe &&
      !(confirmStorage&&now-lastPersistentStorageProbeAt>=IO_CONFIRM_INTERVAL_MS) &&
      !shouldProbePersistentStorage(now,lastPersistentStorageProbeAt,lastPersistentStorageProbe.storage,
      urgentStorage || lastDatabaseProbe?.database==='error' || lastPersistentStorageProbe.durationMs>=1500,
      force?PERSISTENT_PROBE_INTERVAL_MS:PUBLIC_STORAGE_PROBE_INTERVAL_MS);
    // Parallel independent, bounded probes. The worker performs a real read
    // of SQLite, never a synchronous query on the checkout event loop.
    const [sqliteResult,diskResult]=await Promise.all([
      sqliteCached?null:boundedDatabase(),
      cached?null:boundedPersistentStorage(),
    ]);
    if(sqliteResult){
      lastDatabaseProbe={database:sqliteResult.value==='ok'?'ok':'error',
        durationMs:sqliteResult.durationMs,timedOut:sqliteResult.timedOut};
      lastDatabaseProbeAt=sqliteResult.at;
    }
    if(diskResult){
      lastPersistentStorageProbe={storage:diskResult.value?.storage==='ok'?'ok':'error',
        durationMs:diskResult.durationMs,timedOut:diskResult.timedOut};
      lastPersistentStorageProbeAt=diskResult.at;
    }
    const database=lastDatabaseProbe.database;
    const sqliteMs=sqliteCached?null:lastDatabaseProbe.durationMs;
    const disk=lastPersistentStorageProbe;
    const result = {
      status: database === 'ok' && disk.storage === 'ok' ? 'ok' : 'degraded',
      checks: { database, storage: disk.storage },
      probe_ms: Math.round(performance.now() - started),
      probe_sqlite_ms: sqliteMs,
      sqlite_probe_cached:sqliteCached,
      sqlite_probe_at_ms:lastDatabaseProbeAt,
      sqlite_probe_timed_out:lastDatabaseProbe.timedOut===true,
      sqlite_probe_age_ms:Math.max(0,Date.now()-lastDatabaseProbeAt),
      // Cached timing is unknown: never represent a stale measurement as 0.
      probe_storage_ms: cached ? null : disk.durationMs,
      storage_probe_cached: cached,
      storage_probe_at_ms:lastPersistentStorageProbeAt,
      storage_probe_timed_out:disk.timedOut===true,
      storage_probe_age_ms: Math.max(0,Date.now() - lastPersistentStorageProbeAt),
    };
    currentHealth = result;
    lastHealthAt = Date.now();
    return result;
  })();
  try { return await healthInFlight; }
  finally { healthInFlight = null; }
}

function backupFreshness(backup,now=Date.now(),bootedAt=BOOTED_AT){
  if(!backup?.configured)return {status:'disabled',age_ms:null};
  if(!backup.schedule_known)return {status:'unknown',age_ms:null};
  const last=Date.parse(backup.last_success_at_cached||'');
  if(Number.isFinite(last)){
    if(last>now)return {status:'unknown',age_ms:null};
    const age=now-last;
    return {status:age>BACKUP_OVERDUE_MS?'overdue':'ok',age_ms:age};
  }
  // An unsuccessful first attempt should be visible without waiting another day.
  return {status:backup.result==='failed'||now-bootedAt>BACKUP_OVERDUE_MS?'missing':'pending',age_ms:null};
}
function recentEvents(limit = MAX_RECENT_EVENTS) {
  const count=Math.min(MAX_MEMORY_EVENTS,Math.max(1,Math.floor(Number(limit)||MAX_RECENT_EVENTS)));
  return healthEvents.slice(-count).reverse().map(event=>({...event}));
}
async function metrics() {
  const mem = process.memoryUsage();
  const health=await healthProbe();
  const capacity=shouldSkipCapacityProbe(health)?{free:null}:await storageCapacityProbe();
  const free=capacity.free;
  const memory = memoryMetrics(readContainerMemory({mem}));
  const backup=backupStatus('cached');
  return {
    ...health,
    timestamp:new Date().toISOString(),
    uptime_seconds:Math.floor((Date.now()-BOOTED_AT)/1000),
    events_retention:'process',
    maintenance:maintenanceGate.snapshot(),
    memory,
    storage_free_mb:Number.isFinite(free)?Math.round(free/1048576):null,
    // Read once on DB startup: no per-admin-request PRAGMA or disk I/O.
    database_journal_mode:db.JOURNAL_MODE,
    event_loop_delay_ms:lastSample ? lastSample.event_loop_delay_ms : null,
    event_loop_p99_ms:lastSample ? lastSample.event_loop_p99_ms : null,
    event_loop_max_ms:lastSample ? lastSample.event_loop_max_ms : null,
    sample_schedule_drift_ms:lastSample ? lastSample.sample_schedule_drift_ms : null,
    cpu_percent:lastSample ? lastSample.cpu_percent : null,
    sampled_at:lastSample ? lastSample.time : null,
    io_probe:lastSample ? lastSample.io_probe : null,
    health_history:healthHistory.snapshot(),
    backup:backup?{...backup,freshness:backupFreshness(backup)}:null,
    api_performance:snapshotApiPerformance(),
    cpu_throttle:lastSample ? lastSample.cpu_throttle : null,
    slow_operations:snapshotOperations(),
    recent_slow_sync_operations:snapshotSlowSyncOperations(),
    recent_slow_sqlite_operations:snapshotSlowSqlite(),
    event_loop_stalls:eventLoopStallProfiler.snapshot(),
  };
}
async function alert(type, severity, detail,{recovery=false}={}) {
  const now = Date.now();
  // The grouped storage state machine already deduplicates incidents.
  // Do not suppress a new explicit I/O failure after a prior recovery.
  if (!recovery && type!=='storage_incident' && now - (lastAlerts.get(type) || 0) < alertCooldownMs(type)) return false;
  if(!recovery)lastAlerts.set(type,now);
  const label = recovery?'🟢':severity==='critical'?'🔴':'🟡';
  // Does not work while the whole server is down. Tracker.ru and GitHub
  // provide independent downtime/recovery checks.
  try {
    const result=await sendTelegram(label + ' <b>ХвостМаркет · Состояние системы</b>\n' +
      detail + '\nМониторинг внутри Amvera; доступность проверяют Tracker.ru и GitHub.');
    if(recovery&&result?.ok)lastAlerts.delete(type);
    return result?.ok===true;
  } catch (_) {return false;}
}
function transition(type, bad, severity, detail) {
  const previous = states.get(type);
  if (bad && previous !== true) {
    appendEvent(type,severity,detail);
    void alert(type,severity,detail);
  }
  if (!bad && previous === true) appendEvent('recovered','info','Восстановлено: ' + type);
  states.set(type,!!bad);
}
// The scheduler timer's drift is not the same as Node's event-loop latency.
// Two consecutive abnormal minute-long samples avoid noise from isolated
// scheduler slippage, while an extreme >=5s pause is reported immediately.
// Two clean samples are required before declaring a recovery.
function describeIoSpike(probe) {
  if (!probe) return 'Источник задержки ввода-вывода не установлен.';
  if (probe.storage_write_ms == null)
    return 'Нет свежей пробы записи в /data; используется предыдущий результат.';
  const data = Number(probe.storage_write_ms);
  // Missing or stale readings must NEVER become a fabricated 0ms /tmp probe.
  if(probe.temp_status==='stale' || probe.temp_status==='not_sampled' ||
      probe.temp_write_ms==null)
    return 'Нет свежего измерения /tmp; сравнение со временем /data сейчас недоступно.';
  const tmp = Number(probe.temp_write_ms);
  if (!Number.isFinite(data) || !Number.isFinite(tmp))
    return 'Недостаточно данных для сравнения /data и /tmp.';
  if (probe.temp_status !== 'ok')
    return 'Временное хранилище /tmp также не прошло проверку записи.';
  if (data >= 1500 && data >= Math.max(1200, tmp * 3))
    return 'Проба /data существенно медленнее /tmp: проверьте постоянное хранилище и синхронные операции SQLite.';
  if (data >= 1500 && tmp >= 1500)
    return 'Обе файловые пробы медленные: возможны пауза event loop или общая задержка файловых операций.';
  if (tmp >= 1500)
    return 'Медленная проба /tmp: проверьте общие задержки Node.js и дисковой подсистемы.';
  return 'Файловые пробы быстрые; ищите синхронный код и длительные SQL-запросы.';
}

function isTemporaryProbeFresh(nowMs,lastAt){
  return !!lastAt && nowMs>=lastAt && nowMs-lastAt<=TEMP_COMPARISON_FRESH_MS;
}
function shouldProbeTemporaryStorage(nowMs,lastAt,health,maxLoopDelayMs,p99LoopDelayMs,driftMs) {
  if(!lastAt || nowMs<lastAt)return true; // one baseline on startup
  if(nowMs-lastAt<TEMP_PROBE_INTERVAL_MS)return false; // no retry storm
  return health?.checks?.storage !== 'ok' ||
    health?.checks?.database === 'error' ||
    Number(health?.probe_storage_ms)>=1500 ||
    Number(health?.probe_sqlite_ms)>=1500 ||
    maxLoopDelayMs>1500 || p99LoopDelayMs>750 || driftMs>1500;
}
function nextLoopState(previous,maxMs,p99Ms) {
  const abnormal=maxMs>1500 || p99Ms>750;
  const slowSamples=abnormal?previous.slowSamples+1:0;
  const healthySamples=abnormal?0:previous.healthySamples+1;
  const warning=maxMs>=5000 ||
    (previous.warning ? healthySamples<2 : slowSamples>=2);
  return {slowSamples,healthySamples,warning};
}

// The histogram is read before any asynchronous storage checks. Samples never
// overlap: a stalled mount cannot queue up minute-by-minute probe work.
function sample() {
  if(sampleInFlight)return sampleInFlight;
  sampleInFlight=runSample().finally(()=>{sampleInFlight=null;});
  return sampleInFlight;
}
async function runSample() {
    const now = Date.now();
    const elapsedMs = Math.max(1, now - previousSampleAt);
    const delay = Math.max(0, elapsedMs - expectedSampleIntervalMs);
    expectedSampleIntervalMs=SAMPLE_INTERVAL_MS;
    previousSampleAt = now;
    const cpuNow = process.cpuUsage();
    const elapsedCpu = (cpuNow.user - previousCpuUsage.user) +
      (cpuNow.system - previousCpuUsage.system);
    previousCpuUsage = cpuNow;
    const cpuPercent = Math.min(10000, Math.round(elapsedCpu / elapsedMs / 10));
    highCpuSamples = cpuPercent >= 90 ? highCpuSamples + 1 : 0;
    const maxLoopDelayMs = Math.round(loopHistogram.max / 1e6);
    const p99LoopDelayMs = Math.round(loopHistogram.percentile(99) / 1e6);
    loopHistogram.reset();
    loopState = nextLoopState(loopState, maxLoopDelayMs, p99LoopDelayMs);
    const memory = process.memoryUsage();
    const rssMb = Math.round(memory.rss / 1048576);
    const container=readContainerMemory({mem:memory});
    const ram=memoryMetrics(container);
    lastSample = {time:new Date(now).toISOString(),
      event_loop_delay_ms:maxLoopDelayMs,event_loop_max_ms:maxLoopDelayMs,
      event_loop_p99_ms:p99LoopDelayMs,sample_schedule_drift_ms:Math.round(delay),
      cpu_percent:cpuPercent,cpu_throttle:null,io_probe:null};

    // The light CPU/RAM/event-loop sampler runs even during a backup.
    // Optional background I/O does not compete with snapshot/tier work.
    // Public /api/health is deliberately independent of the maintenance gate.
    const urgent=maxLoopDelayMs>=1500 || p99LoopDelayMs>=750 || delay>=1500;
    const cpuJob=boundedCpuThrottle();
    const releaseIo=maintenanceGate.tryAcquire('health_io');
    let health=null,temporary=lastTemporaryStorageProbe;
    let capacity={free:null,durationMs:null,cached:true,skipped:true};
    try{
      if(releaseIo){
        health=await healthProbe(true,{reuseStorage:true,reuseDatabase:true,urgentStorage:urgent,
          confirmDatabase:ioAlerts.needsConfirmation('database'),
          confirmStorage:ioAlerts.needsConfirmation('storage')});
        const forceCapacity=health.status!=='ok'||Number(health.probe_storage_ms)>=1500||
          Number(health.probe_sqlite_ms)>=1500||maxLoopDelayMs>=1500||p99LoopDelayMs>=750||delay>=1500;
        const [tempResult,capacityResult]=await Promise.all([
          shouldProbeTemporaryStorage(Date.now(),lastTemporaryStorageProbeAt,health,
            maxLoopDelayMs,p99LoopDelayMs,delay)?boundedTemporaryStorage():null,
          shouldSkipCapacityProbe(health)
            ?Promise.resolve({free:null,durationMs:null,cached:true,skipped:true})
            :storageCapacityProbe(forceCapacity&&(!lastCapacityProbeAt||
              Date.now()-lastCapacityProbeAt>=PROBE_RETRY_INTERVAL_MS)),
        ]);
        capacity=capacityResult;
        if(tempResult){
          temporary={storage:tempResult.value?.storage==='ok'?'ok':'error',
            durationMs:tempResult.durationMs,timedOut:tempResult.timedOut};
          lastTemporaryStorageProbe=temporary;
          lastTemporaryStorageProbeAt=tempResult.at;
        }
      }
    }finally{
      // Do not block a safety backup indefinitely on an unresolved native
      // probe. Its own single-flight slot still prevents duplicate I/O.
      releaseIo?.();
    }
    const cpuResult=await cpuJob;
    const cpuThrottle=cpuResult.value||{available:false,reason:cpuResult.timedOut?'timeout':'unavailable'};
    lastSample.cpu_throttle=cpuThrottle;
    const free=capacity.free,statMs=capacity.durationMs;
    const freshTemp=!!health&&isTemporaryProbeFresh(Date.now(),lastTemporaryStorageProbeAt);
    lastSample.io_probe = {
      maintenance_skipped:!releaseIo,
      sqlite_ms:health?.probe_sqlite_ms??null,
      sqlite_probe_cached:health?.sqlite_probe_cached??true,
      sqlite_probe_timed_out:health?.sqlite_probe_timed_out??null,
      sqlite_probe_age_ms:health?.sqlite_probe_age_ms??null,
      storage_write_ms:health?.probe_storage_ms??null,
      storage_probe_cached:health?.storage_probe_cached??true,
      storage_probe_timed_out:health?.storage_probe_timed_out??null,
      storage_probe_age_ms:health?.storage_probe_age_ms??null,
      temp_write_ms:freshTemp?temporary?.durationMs??null:null,
      temp_status:freshTemp?(temporary?.storage||'not_sampled'):
        (lastTemporaryStorageProbeAt?'stale':'not_sampled'),
      temp_sampled_at:lastTemporaryStorageProbeAt?
        new Date(lastTemporaryStorageProbeAt).toISOString():null,
      storage_stat_ms:statMs,
      storage_stat_cached:capacity.cached,
      storage_stat_timed_out:capacity.timed_out===true,
      storage_stat_skipped:capacity.skipped===true,
    };
    const currentBackup=backupStatus(false);
    const backupFresh=backupFreshness(currentBackup,now);
    if(['overdue','missing','ok'].includes(backupFresh.status)){
      transition('backup',backupFresh.status!=='ok','warning',
        backupFresh.status==='overdue'
          ?'Успешная резервная копия не подтверждена более 26 часов ('+
            Math.round(backupFresh.age_ms/3600000)+' ч). Проверьте копирование и доставку.'
          :'Нет подтверждённой успешной резервной копии. Проверьте копирование и доставку.');
    }
    const criticalSample=(health!==null&&health.status!=='ok')||maxLoopDelayMs>=1500||
      p99LoopDelayMs>=750||cpuPercent>=90||(container.ratio!==null&&container.ratio>=WARNING_MEMORY_RATIO);
    healthHistory.record({
      ...ram,
      cpu_percent:cpuPercent,event_loop_max_ms:maxLoopDelayMs,
      event_loop_p99_ms:p99LoopDelayMs,sqlite_ms:health?.probe_sqlite_ms??null,
      storage_write_ms:health?.probe_storage_ms??null,
      maintenance_skipped:!releaseIo,
      temp_write_ms:lastSample.io_probe.temp_write_ms,
      temp_status:lastSample.io_probe.temp_status,
      cpu_throttle_pct:cpuThrottle.throttled_periods_pct ?? null,
      backup_phase:currentBackup?.phase||'unknown',
      backup_result:currentBackup?.result||null,
      backup_duration_ms:currentBackup?.duration_ms??null,
    },now,criticalSample);
    // A one-minute histogram maximum is not enough to identify a culprit.
    // Include CPU consumed during the actual pause, and any known synchronous
    // job completed near it. A low CPU value does not distinguish host
    // descheduling from blocked synchronous I/O.
    const latestStall = eventLoopStallProfiler.snapshot()[0];
    const recentStall = latestStall &&
      now - Date.parse(latestStall.at) >= 0 &&
      now - Date.parse(latestStall.at) <= SAMPLE_INTERVAL_MS + 10000
      ? latestStall : null;
    const recentSync = snapshotSlowSyncOperations().find(entry =>
      now - Date.parse(entry.at) >= 0 &&
      now - Date.parse(entry.at) <= SAMPLE_INTERVAL_MS + 10000);
    const recentSqlite=selectSqliteOperation(snapshotSlowSqlite(),recentStall,now,SAMPLE_INTERVAL_MS+10000);
    const ioContext='CPU Node.js '+cpuPercent+'%; CPU throttling '+
      (cpuThrottle.throttled_periods_pct==null?'нет данных':cpuThrottle.throttled_periods_pct+'%')+
      '; event loop max '+maxLoopDelayMs+' мс; /tmp '+(lastSample.io_probe.temp_write_ms==null?
        'нет свежих данных':lastSample.io_probe.temp_write_ms+' мс')+
      '; бэкап: '+(currentBackup?.phase||'unknown')+'.';
    ioAlerts.observeBatch(health?[
      {type:'database',status:health.checks.database,timedOut:health.sqlite_probe_timed_out,
        probeAt:health.sqlite_probe_at_ms,attempted:!health.sqlite_probe_cached,
        detail:health.sqlite_probe_timed_out?
          'SQLite: чтение не завершилось за '+HEALTH_PROBE_TIMEOUT_MS+' мс.':
          'SQLite не отвечает на проверку'},
      {type:'storage',status:health.checks.storage,timedOut:health.storage_probe_timed_out,
        probeAt:health.storage_probe_at_ms,attempted:!health.storage_probe_cached,
        detail:health.storage_probe_timed_out?
          '/data: проба записи не завершилась за '+HEALTH_PROBE_TIMEOUT_MS+' мс.':
          'Постоянное хранилище недоступно для записи'},
    ]:[],{capacity,context:ioContext,
      incidentContext:({startedAt,at})=>describeBackupStall(currentBackup,null,{
        now:at,windowMs:Math.max(1,at-startedAt),
      }).trim()});
    transition('memory',container.ratio!==null&&container.ratio>=WARNING_MEMORY_RATIO,'warning',
      (container.source==='node_rss'?'Память Node.js (RSS, весь контейнер недоступен)':'Рабочая память контейнера')+
      ': '+ram.usage_percent+'% лимита ('+Math.round(container.working/1048576)+' из '+ram.limit_mb+
      ' МБ); Node.js RSS '+rssMb+' МБ, heap '+ram.heap_used_mb+' МБ.');
    if(Number.isFinite(free))transition('disk',free<WARNING_DISK_BYTES,'warning',
      'В постоянном хранилище осталось менее 100 МБ');
    transition('cpu',highCpuSamples>=2,'warning',
      'Нагрузка Node.js на одно ядро выше 90% два измерения подряд: '+cpuPercent+'%. Ограничения CPU: '+(cpuThrottle.throttled_periods_pct??'нет данных')+'% периодов.');
    transition('event_loop',loopState.warning,'warning',
      'Задержка Node.js: максимум '+maxLoopDelayMs+' мс, p99 '+p99LoopDelayMs+
      ' мс; отклонение таймера '+Math.round(delay)+' мс; CPU '+cpuPercent+'%, RAM '+rssMb+' МБ. '+
      (cpuThrottle.available && cpuThrottle.throttled_periods_pct != null
        ? 'CPU cgroup throttled '+cpuThrottle.throttled_periods_pct+'% периодов, '+
          cpuThrottle.throttled_ms+' мс. ' : '')+
      (!releaseIo?'Фоновые файловые пробы отложены: выполняется обслуживание. ':'')+
      'Проверки: SQLite '+(health?.probe_sqlite_ms==null?'нет свежей пробы':health.probe_sqlite_ms+' мс')+', /data '+
      (health?.probe_storage_ms==null?'нет свежей пробы':health.probe_storage_ms+' мс')+', /tmp '+
      (lastSample.io_probe.temp_write_ms==null?'нет свежих данных':
        lastSample.io_probe.temp_write_ms+' мс')+', statfs '+(statMs==null?'кэш':statMs+' мс')+
      '. '+
      (recentStall
        ? 'Снимок паузы: '+recentStall.at+', лаг '+recentStall.late_by_ms+
          ' мс, CPU процесса '+recentStall.process_cpu_ms+' мс ('+
          recentStall.process_cpu_pct+'% от окна). '
        : 'Снимок паузы: недоступен. ')+
      (recentSync
        ? 'Медленная отслеживаемая синхронная операция: '+
          recentSync.name+' '+recentSync.duration_ms+' мс. '
        : '')+
      (recentSqlite
        ? 'SQLite в '+(recentStall?'окне паузы':'окне наблюдения')+': '+recentSqlite.name+' '+
          recentSqlite.duration_ms+' мс'+(recentSqlite.source?' ('+recentSqlite.source+')':'')+'. '
        : 'Медленных операций основной SQLite в этом окне не зафиксировано. ')+
      describeBackupStall(currentBackup,recentStall,{now:Date.now()})+
      describeIoSpike(lastSample.io_probe));
}
function startHealthWatcher() {
  if(sampler.started)return;
  appendEvent('startup','info','Процесс Node.js запущен; фоновая диагностика через 120 секунд');
  loopHistogram.enable();
  eventLoopStallProfiler.start();
  previousSampleAt=Date.now();
  previousCpuUsage=process.cpuUsage();
  expectedSampleIntervalMs=HEALTH_STARTUP_DELAY_MS;
  sampler.start();
}
function stopHealthWatcher() {
  sampler.stop();
  loopHistogram.disable();
  eventLoopStallProfiler.stop();
}
function registerSiteHealthRoutes(router) {
  router.get('/api/live',(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    sendJson(res,200,{status:'ok'});
  });
  router.get('/api/health',async(req,res)=>{
    const result=await healthProbe();
    res.setHeader('Cache-Control','no-store, no-cache, must-revalidate');
    sendJson(res,result.status==='ok'?200:503,result);
  });
  // Public synthetic quote: no caller-controlled data, orders or stock writes.
  // Run only on request, not on an internal timer. A shared bounded probe
  // prevents concurrent requests from multiplying read-only workers.
  router.get('/api/checkout-health',async(req,res)=>{
    const result=await checkoutHealthProbe();
    res.setHeader('Cache-Control','no-store, no-cache, must-revalidate');
    sendJson(res,result.status==='ok'?200:503,result);
  });
  router.get('/api/admin/system-health',async(req,res,ctx)=>{
    if(!requireActiveAdmin(req,res,ctx))return;
    res.setHeader('Cache-Control','private, no-store');
    const payload=await metrics();
    try {payload.events=recentEvents();}
    catch (_) {payload.events=[];}
    // Correlate existing RAM history and warnings with backup times.
    // No new database scans, timers or writes are needed.
    payload.backup_correlation=correlateBackupWithHealth(
      payload.backup,payload.events,payload.health_history,{now:payload.timestamp});
    sendJson(res,200,payload);
  });
}
module.exports={registerSiteHealthRoutes,healthProbe,metrics,recentEvents,
  sample,startHealthWatcher,stopHealthWatcher,limitMemory,storageFreeBytes,
  appendEvent,nextLoopState,shouldProbeTemporaryStorage,TEMP_PROBE_INTERVAL_MS,
  TEMP_COMPARISON_FRESH_MS,isTemporaryProbeFresh,describeIoSpike,
  shouldSkipCapacityProbe,shouldProbeDatabase,DATABASE_PROBE_INTERVAL_MS,
  shouldProbePersistentStorage,PERSISTENT_PROBE_INTERVAL_MS,PROBE_RETRY_INTERVAL_MS,
  MAX_MEMORY_EVENTS,MAX_EVENT_DETAIL,alertCooldownMs,storageCapacityProbe,STORAGE_CAPACITY_INTERVAL_MS,
  HEALTH_PROBE_TIMEOUT_MS,backupFreshness,BACKUP_OVERDUE_MS,PUBLIC_STORAGE_PROBE_INTERVAL_MS};
