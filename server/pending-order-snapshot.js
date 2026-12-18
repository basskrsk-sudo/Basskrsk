'use strict';
const path=require('node:path');
const {Worker}=require('node:worker_threads');

const MAX_READ_MS=120000;
const IDLE_REUSE_MS=15000;
const IDLE_RECHECK_PERIOD_MS=5*60*1000;
// Converge healthy empty-queue consumers on the same slot after timer
// drift or a new-order wake. Preserve the five-minute maximum backstop,
// immediate invalidation, active deadlines and the 15-second empty cache.
const IDLE_RECHECK_OFFSET_MS=37000;
function nextIdlePendingRecheckDelay(nowMs=Date.now()){
  if(!Number.isFinite(nowMs))return IDLE_RECHECK_PERIOD_MS;
  const phase=((nowMs-IDLE_RECHECK_OFFSET_MS)%IDLE_RECHECK_PERIOD_MS+
    IDLE_RECHECK_PERIOD_MS)%IDLE_RECHECK_PERIOD_MS;
  return IDLE_RECHECK_PERIOD_MS-phase;
}
const FAILED_READ_RETRY_MS=30000;
const MAX_FAILED_READ_RETRY_MS=60000;
function pendingSnapshotRetryDelay(error,fallback){
  const retry=error?.retryAfterMs;
  return Number.isFinite(retry)&&retry>0?Math.max(fallback,Math.min(MAX_FAILED_READ_RETRY_MS,Math.ceil(retry))):fallback;
}
function validSnapshot(result){
  return result?.ok===true &&
    (result.deadline?.ok===false||
      (result.deadline?.ok===true&&(result.deadline.expiry===null||typeof result.deadline.expiry==='string'))) &&
    (result.alerts?.ok===false||(result.alerts?.ok===true&&Array.isArray(result.alerts.rows)));
}
function createPendingOrderSnapshotReader({
  WorkerClass=Worker,
  workerPath=path.join(__dirname,'pending-order-snapshot-worker.js'),
  timeoutMs=MAX_READ_MS,
}={}){
  return function readSnapshot(source){
    if(typeof source!=='string'||!source)return Promise.reject(new TypeError('Database source is required'));
    return new Promise((resolve,reject)=>{
      let worker;
      try{
        worker=new WorkerClass(workerPath,{workerData:{source},resourceLimits:{maxOldGenerationSizeMb:32}});
      }catch(error){reject(error);return;}
      let result=null,failed=null,finished=false;
      const finish=error=>{
        if(finished)return;
        finished=true;clearTimeout(timer);
        if(error)reject(error);
        else if(validSnapshot(result))resolve(result);
        else reject(new Error('Pending order snapshot reader returned an invalid response'));
      };
      // Keep the worker slot until actual exit/confirmed termination. Native
      // blocked I/O can outlive a JS timeout; never stack more SQLite readers.
      const timer=setTimeout(()=>{
        failed=new Error('Pending order snapshot reader timed out');
        Promise.resolve().then(()=>worker.terminate()).then(
          ()=>finish(failed),
          ()=>{ /* exit handler still owns the slot */ }
        );
      },timeoutMs);
      worker.once('message',message=>{result=message;});
      worker.once('error',()=>{failed=failed||new Error('Pending order snapshot reader failed');});
      worker.once('exit',code=>finish(failed||(code!==0?new Error('Pending order snapshot reader exited: '+code):null)));
    });
  };
}
function createPendingOrderSnapshotBroker({
  read=createPendingOrderSnapshotReader(),now=Date.now,idleReuseMs=IDLE_REUSE_MS
}={}){
  let active=null,cached=null,failure=null,generation=0;
  const counts={worker_starts:0,shared_reads:0,empty_cache_hits:0,failure_cooldown_hits:0,invalidations:0};
  function invalidate(){
    generation++;
    counts.invalidations++;
    cached=null;
    // A genuinely committed new reservation deserves an immediate read.
    // Failed readers from the prior generation must not poison this one.
    failure=null;
  }
  function failedReadError(record,time){
    return Object.assign(new Error(record.message),{
      code:'PENDING_SNAPSHOT_UNAVAILABLE',retryAfterMs:Math.max(1,record.retryAt-time),
    });
  }
  async function snapshot(source){
    if(typeof source!=='string'||!source)throw new TypeError('Database source is required');
    for(;;){
      // A newer reservation may be committed while an old read is running.
      // Its wake-up must receive a NEW snapshot, but never start a second
      // worker against an already stalled volume.
      if(active){
        if(active.source===source&&active.generation===generation){counts.shared_reads++;return active.promise;}
        try{await active.promise;}catch(_){}
        continue;
      }
      const time=now();
      if(cached&&cached.source===source&&cached.generation===generation&&
        time>=cached.at&&time-cached.at<idleReuseMs){counts.empty_cache_hits++;return cached.value;}
      // Do not mistake a failed read for an empty queue. Both independent
      // schedulers share the same bounded retry window on a full read failure.
      if(failure&&failure.source===source&&failure.generation===generation&&
          time>=failure.at&&time<failure.retryAt){counts.failure_cooldown_hits++;throw failedReadError(failure,time);}
      counts.worker_starts++;
      const entry={source,generation,promise:null};
      entry.promise=Promise.resolve().then(()=>read(source)).then(value=>{
        if(!validSnapshot(value))throw new Error('Invalid pending order snapshot');
        if(!value.deadline.ok&&!value.alerts.ok)throw new Error('Both pending-order queries failed');
        if(entry.generation===generation)failure=null;
        // Share only a completely empty, healthy result for a short time to
        // absorb timer drift. Nonempty results and failures are never cached.
        if(entry.generation===generation&&value.deadline.ok&&value.deadline.expiry===null&&
          value.alerts.ok&&value.alerts.rows.length===0)
          cached={source,generation,at:now(),value};
        else cached=null;
        return value;
      }).catch(error=>{
        if(entry.generation!==generation)throw error;
        const at=now();
        const previous=failure?.source===source&&failure.generation===generation&&at>=failure.at?failure:null;
        const delay=previous?MAX_FAILED_READ_RETRY_MS:FAILED_READ_RETRY_MS;
        cached=null;
        failure={source,generation,at,retryAt:at+delay,message:error?.message||'Pending order snapshot unavailable'};
        throw failedReadError(failure,at);
      }).finally(()=>{if(active===entry)active=null;});
      active=entry;
      return entry.promise;
    }
  }
  async function expiry(source){
    const value=(await snapshot(source)).deadline;
    if(!value.ok)throw new Error('Reservation deadline reader failed');
    return value.expiry;
  }
  async function rows(source){
    const value=(await snapshot(source)).alerts;
    if(!value.ok)throw new Error('Unpaid order snapshot reader failed');
    return value.rows;
  }
  return {expiry,rows,invalidate,snapshot:()=>({...counts,active_workers:active?1:0,idle_reuse_ms:idleReuseMs})};
}
const shared=createPendingOrderSnapshotBroker();
module.exports={
  createPendingOrderSnapshotReader,createPendingOrderSnapshotBroker,
  readSharedReservationExpiry:shared.expiry,readSharedPendingAlertRows:shared.rows,
  invalidatePendingOrderSnapshot:shared.invalidate,pendingOrderReadStats:shared.snapshot,IDLE_REUSE_MS,
  pendingSnapshotRetryDelay,FAILED_READ_RETRY_MS,MAX_FAILED_READ_RETRY_MS,
  nextIdlePendingRecheckDelay,IDLE_RECHECK_PERIOD_MS,IDLE_RECHECK_OFFSET_MS,
};
