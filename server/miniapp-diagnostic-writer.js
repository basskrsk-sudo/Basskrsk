'use strict';
// One short-lived worker and bounded FIFO for optional Mini App reliability telemetry.
// No business/audit writes; acknowledgement follows persistence.
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const FLUSH_DELAY_MS=500;
const MAX_BATCH=128;
const MAX_PENDING=256;
const WORKER_IDLE_MS=2000;
const columns=['day','stage','result','code','platform','build','telegram_version'];

function aggregateEvents(events){
  const groups=new Map();
  for(const event of events){
    const values=columns.map(key=>event[key]);
    const key=JSON.stringify(values);
    let row=groups.get(key);
    if(!row){row={values,occurrences:0,duration_sum_ms:0};groups.set(key,row);}
    row.occurrences++;
    row.duration_sum_ms+=event.duration_ms;
  }
  return [...groups.values()];
}
// Reuse only the thread, never the SQLite connection or transaction.
function writeBatch(job){
  let db,ok=false,error,retire=false;
  try{
    if(job.kind!=='telemetry')throw Error('UNSUPPORTED_DIAGNOSTIC_KIND');
    const {DatabaseSync}=require('node:sqlite');
    db=new DatabaseSync(job.source);
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN IMMEDIATE');
    if(job.prune)db.prepare("DELETE FROM miniapp_diagnostic_aggregate WHERE day<date('now','-30 days')").run();
    const upsert=db.prepare(
      'INSERT INTO miniapp_diagnostic_aggregate '+
      '(day,stage,result,code,platform,build,telegram_version,occurrences,duration_sum_ms) '+
      'VALUES (?,?,?,?,?,?,?,?,?) '+
      'ON CONFLICT(day,stage,result,code,platform,build,telegram_version) DO UPDATE SET '+
      'occurrences=occurrences+excluded.occurrences,duration_sum_ms=duration_sum_ms+excluded.duration_sum_ms'
    );
    for(const row of job.rows)upsert.run(...row.values,row.occurrences,row.duration_sum_ms);
    db.exec('COMMIT');
    ok=true;
  }catch(e){
    error=String(e.code||'DIAGNOSTIC_BATCH_FAILED');
    try{db?.exec('ROLLBACK');}catch(_){}
  }finally{try{db?.close();}catch(_){retire=true;}}
  return {id:job.id,ok,error,retire};
}
if(!isMainThread&&workerData?.kind==='miniapp-diagnostic-batch'){
  parentPort.on('message',job=>{
    const result=writeBatch(job);
    parentPort.postMessage(result);
    // If closing a connection failed, do not attempt another batch in this
    // thread. The parent waits for its exit before releasing the slot.
    if(result.retire)parentPort.close();
  });
}

function createDiagnosticBatchPersister({WorkerClass=Worker,idleMs=WORKER_IDLE_MS,
  maintenance=null,hasQueuedWork=()=>false}={}){
  if(!Number.isFinite(idleMs)||idleMs<0||idleMs>WORKER_IDLE_MS)
    throw Error('Invalid diagnostic worker idle timeout');
  let slot=null,nextId=0;
  const workerCounts={worker_starts:0,bulk_idle_retirements:0};

  function clearIdle(entry){
    if(entry.timer!==null)clearTimeout(entry.timer);
    entry.timer=null;
  }
  function retire(entry){
    if(entry.retiring)return;
    entry.retiring=true;
    clearIdle(entry);
    // A native I/O stall can outlive terminate(). Only the exit event may
    // free this slot; never create a second writer while it is still alive.
    void Promise.resolve().then(()=>entry.worker.terminate()).catch(()=>{});
  }
  function retireForBulk(entry){
    // Never terminate an in-flight write, nor a worker with another batch
    // ready to reuse it. Retirement is advisory and never blocks maintenance.
    if(slot!==entry||entry.active||entry.retiring||hasQueuedWork())return false;
    workerCounts.bulk_idle_retirements++;
    retire(entry);
    return true;
  }
  function armIdle(entry){
    // Pending writes keep Node alive. An idle diagnostic thread must not.
    entry.worker.unref?.();
    if(maintenance?.isBulkActive()&&retireForBulk(entry))return;
    entry.timer=setTimeout(()=>{
      entry.timer=null;
      if(slot===entry&&!entry.active)retire(entry);
    },idleMs);
    entry.timer.unref?.();
  }
  function settle(task,message,failure){
    if(!task)return;
    if(!failure&&message?.ok===true)task.resolve();
    else task.reject(failure||Error(message?.error||'DIAGNOSTIC_BATCH_WORKER_FAILED'));
  }
  function start(){
    const worker=new WorkerClass(__filename,{
      workerData:{kind:'miniapp-diagnostic-batch'},
      resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']
    });
    let signalExit;
    const exited=new Promise(resolve=>{signalExit=resolve;});
    const entry={worker,exited,active:null,timer:null,retiring:false,failure:null,terminal:null};
    slot=entry;
    workerCounts.worker_starts++;
    const unsubscribe=maintenance?.onBulkStart(()=>retireForBulk(entry));
    worker.on('message',message=>{
      const task=entry.active;
      if(!task||entry.retiring||message?.id!==task.id||typeof message.ok!=='boolean'){
        entry.failure=Error('DIAGNOSTIC_BATCH_INVALID_RESPONSE');
        retire(entry);
        return;
      }
      if(message.retire){
        entry.retiring=true;
        entry.terminal=message;
        return;
      }
      entry.active=null;
      // The reply follows COMMIT/ROLLBACK and connection.close().
      // A settled batch may safely reuse the same thread for the next one.
      armIdle(entry);
      settle(task,message);
    });
    worker.once('error',error=>{
      entry.failure=error;
      entry.retiring=true;
      clearIdle(entry);
    });
    worker.once('exit',code=>{
      unsubscribe?.();
      clearIdle(entry);
      if(slot===entry)slot=null;
      const task=entry.active;
      entry.active=null;
      settle(task,entry.terminal,entry.failure||
        (code!==0||!entry.terminal?Error('DIAGNOSTIC_BATCH_WORKER_FAILED'):null));
      signalExit();
    });
    return entry;
  }
  async function persist(source,rows,prune,kind='telemetry'){
    if(kind!=='telemetry')throw Error('UNSUPPORTED_DIAGNOSTIC_KIND');
    // A batch arriving just as the idle timer expires must wait for actual
    // worker exit, even if termination takes longer than expected.
    while(slot?.retiring){
      const previous=slot;
      previous.worker.ref?.();
      await previous.exited;
    }
    const entry=slot||start();
    if(entry.active)throw Error('DIAGNOSTIC_BATCH_ALREADY_ACTIVE');
    clearIdle(entry);
    entry.worker.ref?.();
    return new Promise((resolve,reject)=>{
      const id=++nextId;
      entry.active={id,resolve,reject,kind};
      try{entry.worker.postMessage({id,source,rows,prune,kind});}
      catch(error){entry.failure=error;retire(entry);}
    });
  }
  persist.snapshot=()=>({...workerCounts,live_workers:slot?1:0,
    busy:!!slot?.active,retiring:!!slot?.retiring});
  return persist;
}
function createDiagnosticWriter(source,{persist=null,maintenance=null,delayMs=FLUSH_DELAY_MS,
  maxBatch=MAX_BATCH,maxPending=MAX_PENDING,now=Date.now,optionalWritesPaused=()=>false}={}){
  if(!Number.isInteger(maxBatch)||maxBatch<1||maxBatch>MAX_BATCH||
     !Number.isInteger(maxPending)||maxPending<maxBatch||maxPending>MAX_PENDING||
     !Number.isFinite(delayMs)||delayMs<0||delayMs>FLUSH_DELAY_MS)
    throw Error('Invalid diagnostic batch bounds');
  let waiting=[],active=false,timer=null,pending=0,lastPrunedDay='';
  persist ||= createDiagnosticBatchPersister({maintenance,hasQueuedWork:()=>waiting.length>0});
  const counts={accepted_events:0,committed_events:0,failed_events:0,rejected_events:0,
    batches_started:0,batches_committed:0,pressure_rejected_events:0,pressure_dropped_events:0};
  function paused(){
    try{return optionalWritesPaused()===true;}catch{return true;}
  }
  function pressureError(){return Object.assign(Error('DIAGNOSTIC_STORAGE_PRESSURE'),{code:'DIAGNOSTIC_STORAGE_PRESSURE'});}
  function dropWaitingOptional(){
    if(!paused())return;
    const dropped=waiting;
    waiting=[];
    for(const item of dropped){
      counts.failed_events++;
      counts.pressure_dropped_events++;
      pending--;
      item.reject(pressureError());
    }
  }
  function schedule(){
    if(active||timer!==null||!waiting.length)return;
    timer=setTimeout(()=>{timer=null;void flush();},delayMs);
  }
  async function flush(){
    if(active||!waiting.length)return;
    // Never interrupt an in-flight native operation. Drop optional queued
    // work before opening any new connection if conditions have deteriorated.
    dropWaitingOptional();
    if(!waiting.length)return;
    active=true;
    const batch=waiting.splice(0,maxBatch);
    counts.batches_started++;
    const day=new Date(now()).toISOString().slice(0,10);
    try{
      await persist(source,aggregateEvents(batch.map(item=>item.event)),lastPrunedDay!==day);
      lastPrunedDay=day;
      counts.batches_committed++;
      counts.committed_events+=batch.length;
      for(const item of batch)item.resolve();
    }catch(error){
      counts.failed_events+=batch.length;
      for(const item of batch)item.reject(error);
    }finally{
      pending-=batch.length;
      active=false;
      schedule();
    }
  }
  function enqueueBatch(events){
    if(!Array.isArray(events)||!events.length)return Promise.reject(Error('INVALID_DIAGNOSTIC_BATCH'));
    // Admit the whole request or none. Preserve the existing queue bound
    // even when a client supplies several events in one HTTP call.
    const stats=counts;
    if(paused()){
      stats.rejected_events+=events.length;
      stats.pressure_rejected_events+=events.length;
      return Promise.reject(pressureError());
    }
    if(events.length>maxPending-pending){
      stats.rejected_events+=events.length;
      return Promise.reject(Error('DIAGNOSTIC_QUEUE_FULL'));
    }
    pending+=events.length;
    stats.accepted_events+=events.length;
    const jobs=events.map(event=>new Promise((resolve,reject)=>waiting.push({event:{...event},resolve,reject})));
    schedule();
    return Promise.all(jobs);
  }
  function enqueue(event){return enqueueBatch([event]).then(()=>undefined);}
  return {enqueue,enqueueBatch,snapshot:()=>({...counts,pending_events:pending,
    queued_events:waiting.length,active_batches:active?1:0,optional_writes_paused:paused(),
    ...(typeof persist.snapshot==='function'?{worker:persist.snapshot()}:{})})};
}
module.exports={createDiagnosticWriter,createDiagnosticBatchPersister,aggregateEvents,FLUSH_DELAY_MS,MAX_BATCH,MAX_PENDING,WORKER_IDLE_MS};
