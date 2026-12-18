'use strict';
// A timeout bounds the caller's wait, not necessarily native I/O. Retain the
// actual in-flight operation until it settles: never accumulate stuck probes.
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const HEALTH_PROBE_TIMEOUT_MS = 2500;
// Both SQLite diagnostics get bounded startup headroom on CPU-limited
// containers. Disk/other probes and real checkout deadlines are unchanged.
// The external reserve observer has a 6000 ms per-request deadline.
const SQLITE_HEALTH_PROBE_TIMEOUT_MS = 4000;
const CHECKOUT_HEALTH_PROBE_TIMEOUT_MS = 4000;
const HEALTH_READ_BATCH_MS = 40;
const READ_KINDS=['health-sqlite-read','health-checkout-read'];
const SQLITE_PHASES=new Set(['worker_start','db_open','db_read','db_close','worker_exit']);
const STORAGE_PHASES=new Set(['file_open','file_write','file_close','file_unlink','file_done']);

function createBoundedProbe(run, { timeoutMs = HEALTH_PROBE_TIMEOUT_MS, trackSqlitePhase=false,
  trackStoragePhase=false } = {}) {
  if(trackSqlitePhase&&trackStoragePhase)throw new TypeError('Ambiguous probe phases');
  const phases=trackStoragePhase?STORAGE_PHASES:trackSqlitePhase?SQLITE_PHASES:null;
  let active = null;
  const counts={native_starts:0,shared_calls:0,deadline_timeouts:0};
  const probe=(...args) => {
    if (active){counts.shared_calls++;return active;}
    counts.native_starts++;
    const started = performance.now();
    let phase=trackStoragePhase?'file_open':'worker_start', phaseAt=started;
    const markPhase=next=>{
      if(phases?.has(next)&&next!==phase){
        phase=next;phaseAt=performance.now();
      }
    };
    const result = (value, timedOut = false, failed = false) => ({
      value, timedOut, failed, durationMs: Math.round(performance.now()-started), at:Date.now(),
      ...(phases?{phase,phaseMs:Math.round(performance.now()-phaseAt)}:{})
    });
    let timer;
    const job=Promise.resolve().then(()=>phases?run(...args,markPhase):run(...args));
    const completed=job.then(value=>result(value),()=>result(null,false,true));
    const bounded=Promise.race([
      completed,
      new Promise(resolve=>{timer=setTimeout(()=>{
        counts.deadline_timeouts++;resolve(result(null,true,true));
      },timeoutMs);}),
    ]).finally(()=>clearTimeout(timer));
    active=bounded;
    // Do not clear the slot when the deadline wins. A late success is not
    // published as a fresh reading; a later caller can start a new probe.
    void completed.then(()=>{if(active===bounded)active=null;});
    return bounded;
  };
  probe.snapshot=()=>({...counts,in_flight:active!==null});
  return probe;
}

function performHealthRead(source,kind,phase=()=>{}){
  let db,ok=false,value=null;
  try {
    phase('db_open');
    const { DatabaseSync } = require('node:sqlite');
    db=new DatabaseSync(source,{readOnly:true});
    phase('db_read');
    if(kind==='health-checkout-read'){
      value=require('./checkout-health').inspectCheckout(db);
    }else{
      // SELECT 1 alone can succeed without actually reading the database file.
      db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
      value='ok';
    }
    ok=true;
  }catch(_){}
  finally{if(db){phase('db_close');try{db.close();}catch(_){ok=false;}}}
  return {ok,value};
}

if(!isMainThread&&READ_KINDS.includes(workerData?.kind)){
  const phase=name=>{if(workerData.trackSqlitePhase===true)parentPort.postMessage({phase:name});};
  const result=performHealthRead(workerData.source,workerData.kind,phase);
  if(result.ok)phase('worker_exit');
  parentPort.postMessage(result);
}else if(!isMainThread&&workerData?.kind==='health-read-batch'){
  const kinds=workerData.kinds;
  if(!Array.isArray(kinds)||kinds.length<1||kinds.length>2||
     new Set(kinds).size!==kinds.length||!kinds.every(k=>READ_KINDS.includes(k)))throw Error('Invalid diagnostic batch');
  // One short-lived Node isolate, at most two independent read-only
  // connections opened sequentially. The schema check never depends on a
  // valid product/price/receipt, and neither check replaces the other.
  for(const kind of kinds){
    const phase=name=>{if(kind==='health-sqlite-read')parentPort.postMessage({kind,phase:name});};
    const result=performHealthRead(workerData.source,kind,phase);
    if(kinds.length===1&&result.ok)phase('worker_exit');
    parentPort.postMessage({kind,...result});
  }
}

function readHealthWorker(source,kind,{WorkerClass=Worker,onPhase}={}){
  return new Promise((resolve,reject)=>{
    const trackSqlitePhase=kind==='health-sqlite-read'&&typeof onPhase==='function';
    const worker=new WorkerClass(__filename,{
      workerData:{kind,source,trackSqlitePhase},
      resourceLimits:{maxOldGenerationSizeMb:32},
      execArgv:['--disable-warning=ExperimentalWarning'],
    });
    let ok=false,value=null;
    worker.on('message',message=>{
      if(trackSqlitePhase&&SQLITE_PHASES.has(message?.phase)){
        onPhase(message.phase);return;
      }
      ok=message?.ok===true;value=message?.value;
    });
    worker.once('error',()=>{ok=false;});
    // Release the single-flight slot only after the actual worker has exited.
    worker.once('exit',code=>code===0&&ok?resolve(value):reject(new Error('SQLITE_HEALTH_READ_FAILED')));
    worker.unref?.();
  });
}
function readSqliteHealth(source,options){
  return readHealthWorker(source,'health-sqlite-read',options);
}
function readCheckoutHealth(source,options){
  return readHealthWorker(source,'health-checkout-read',options);
}

function startHealthBatch(source,jobs,WorkerClass){
  return new Promise(done=>{
    const byKind=new Map(jobs.map(j=>[j.kind,j]));
    const results=new Map();
    const settle=(job,result)=>{
      if(job.settled)return;
      job.settled=true;
      if(result?.ok===true)job.resolve(result.value);
      else job.reject(new Error('SQLITE_HEALTH_READ_FAILED'));
    };
    let worker;
    try{
      worker=new WorkerClass(__filename,{
        workerData:{kind:'health-read-batch',source,kinds:jobs.map(j=>j.kind)},
        resourceLimits:{maxOldGenerationSizeMb:32},
        execArgv:['--disable-warning=ExperimentalWarning'],
      });
    }catch(_){
      for(const job of jobs)settle(job,null);
      done();return;
    }
    let errored=false;
    worker.on('message',message=>{
      const job=byKind.get(message?.kind);
      if(!job)return;
      if(SQLITE_PHASES.has(message.phase)){
        if(job.kind==='health-sqlite-read'&&!job.settled)job.onPhase?.(message.phase);
        return;
      }
      if(typeof message.ok!=='boolean'||results.has(job.kind))return;
      results.set(job.kind,{ok:message.ok,value:message.value});
      // Both final messages follow actual read-only SQLite close. A completed
      // quote (including a negative verdict) need not await isolate teardown.
      // The shared worker slot remains occupied until actual exit, including
      // after a caller timeout. Never overlap native reads or fake success.
      if(!errored)settle(job,results.get(job.kind));
    });
    worker.once('error',()=>{errored=true;});
    worker.once('exit',code=>{
      for(const job of jobs)settle(job,code===0&&!errored?results.get(job.kind):null);
      done();
    });
    worker.unref?.();
  });
}

function createSharedHealthReaders(source,{WorkerClass=Worker,coalesceMs=HEALTH_READ_BATCH_MS,now=()=>performance.now()}={}){
  if(!Number.isFinite(coalesceMs)||coalesceMs<0||coalesceMs>100)throw Error('Invalid diagnostic batch window');
  const pending=new Map(),active=new Map();
  let scheduled=null,running=false;
  const counts={worker_starts:0,combined_batches:0,expired_before_start:0,shared_requests:0};
  function schedule(){
    if(running||scheduled!==null||!pending.size)return;
    scheduled=setTimeout(flush,coalesceMs);
  }
  function flush(){
    scheduled=null;
    if(running)return;
    const jobs=[];
    // Schema is deliberately first when both requests are queued.
    for(const kind of READ_KINDS){
      const job=pending.get(kind);
      if(!job)continue;
      pending.delete(kind);
      if(now()>=job.deadline){
        counts.expired_before_start++;
        job.settled=true;job.reject(new Error('SQLITE_HEALTH_QUEUE_EXPIRED'));
      }else jobs.push(job);
    }
    if(!jobs.length){schedule();return;}
    running=true;
    for(const job of jobs)active.set(job.kind,job);
    counts.worker_starts++;
    if(jobs.length===2)counts.combined_batches++;
    // The slot belongs to the actual worker, not a caller deadline or
    // an early successful schema result. No second diagnostic isolate
    // can start while native I/O in this worker is still running.
    void startHealthBatch(source,jobs,WorkerClass).finally(()=>{
      active.clear();running=false;schedule();
    });
  }
  function enqueue(kind,onPhase){
    const inFlight=active.get(kind),queued=pending.get(kind);
    const existing=inFlight&&!inFlight.settled?inFlight:queued;
    if(existing){counts.shared_requests++;return existing.promise;}
    const timeout=kind==='health-sqlite-read'?SQLITE_HEALTH_PROBE_TIMEOUT_MS:CHECKOUT_HEALTH_PROBE_TIMEOUT_MS;
    const job={kind,onPhase,deadline:now()+timeout,settled:false};
    job.promise=new Promise((resolve,reject)=>{job.resolve=resolve;job.reject=reject;});
    pending.set(kind,job);
    schedule();
    return job.promise;
  }
  return {
    sqlite:({onPhase}={})=>enqueue('health-sqlite-read',onPhase),
    checkout:()=>enqueue('health-checkout-read'),
    snapshot:()=>({...counts,active_workers:running?1:0,pending_reads:pending.size,batch_window_ms:coalesceMs}),
  };
}

module.exports={createBoundedProbe,readSqliteHealth,readCheckoutHealth,createSharedHealthReaders,
  HEALTH_PROBE_TIMEOUT_MS,SQLITE_HEALTH_PROBE_TIMEOUT_MS,CHECKOUT_HEALTH_PROBE_TIMEOUT_MS,HEALTH_READ_BATCH_MS};

