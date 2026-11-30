'use strict';
// A timeout bounds the caller's wait, not necessarily native I/O. Retain the
// actual in-flight operation until it settles: never accumulate stuck probes.
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const HEALTH_PROBE_TIMEOUT_MS = 2500;

function createBoundedProbe(run, { timeoutMs = HEALTH_PROBE_TIMEOUT_MS } = {}) {
  let active = null;
  return (...args) => {
    if (active) return active;
    const started = performance.now();
    const result = (value, timedOut = false, failed = false) => ({
      value, timedOut, failed, durationMs: Math.round(performance.now()-started), at:Date.now(),
    });
    let timer;
    const job=Promise.resolve().then(()=>run(...args));
    const completed=job.then(value=>result(value),()=>result(null,false,true));
    const bounded=Promise.race([
      completed,
      new Promise(resolve=>{timer=setTimeout(()=>resolve(result(null,true,true)),timeoutMs);}),
    ]).finally(()=>clearTimeout(timer));
    active=bounded;
    // Do not clear the slot when the deadline wins. A late success is not
    // published as a fresh reading; a later caller can start a new probe.
    void completed.then(()=>{if(active===bounded)active=null;});
    return bounded;
  };
}

if(!isMainThread&&workerData?.kind==='health-sqlite-read'){
  let db,ok=false;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db=new DatabaseSync(workerData.source,{readOnly:true});
    // SELECT 1 alone can succeed without actually reading the database file.
    db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
    ok=true;
  }catch(_){}
  finally{try{db?.close();}catch(_){ok=false;}}
  parentPort.postMessage({ok});
}

function readSqliteHealth(source,{WorkerClass=Worker}={}){
  return new Promise((resolve,reject)=>{
    const worker=new WorkerClass(__filename,{
      workerData:{kind:'health-sqlite-read',source},
      resourceLimits:{maxOldGenerationSizeMb:32},
      // Suppress only the known SQLite experimental warning in this probe.
      execArgv:['--disable-warning=ExperimentalWarning'],
    });
    worker.unref?.();
    let ok=false;
    worker.once('message',message=>{ok=message?.ok===true;});
    worker.once('error',()=>{ok=false;});
    // Release the single-flight slot only after the actual worker has exited.
    worker.once('exit',code=>code===0&&ok?resolve('ok'):reject(new Error('SQLITE_HEALTH_READ_FAILED')));
  });
}
module.exports={createBoundedProbe,readSqliteHealth,HEALTH_PROBE_TIMEOUT_MS};
