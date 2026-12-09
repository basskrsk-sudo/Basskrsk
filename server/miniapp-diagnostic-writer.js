'use strict';
// A short, bounded batch of anonymous telemetry, not business/audit data.
// Each request is acknowledged only after its SQLite transaction commits.
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const FLUSH_DELAY_MS=500;
const MAX_BATCH=128;
const MAX_PENDING=256;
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
if(!isMainThread&&workerData?.kind==='miniapp-diagnostic-batch'){
  let db,ok=false,error;
  try{
    const {DatabaseSync}=require('node:sqlite');
    db=new DatabaseSync(workerData.source);
    db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN IMMEDIATE');
    if(workerData.prune)db.prepare("DELETE FROM miniapp_diagnostic_aggregate WHERE day<date('now','-30 days')").run();
    const upsert=db.prepare(
      'INSERT INTO miniapp_diagnostic_aggregate '+
      '(day,stage,result,code,platform,build,telegram_version,occurrences,duration_sum_ms) '+
      'VALUES (?,?,?,?,?,?,?,?,?) '+
      'ON CONFLICT(day,stage,result,code,platform,build,telegram_version) DO UPDATE SET '+
      'occurrences=occurrences+excluded.occurrences,duration_sum_ms=duration_sum_ms+excluded.duration_sum_ms'
    );
    for(const row of workerData.rows)upsert.run(...row.values,row.occurrences,row.duration_sum_ms);
    db.exec('COMMIT');
    ok=true;
  }catch(e){
    error=String(e.code||'DIAGNOSTIC_BATCH_FAILED');
    try{db?.exec('ROLLBACK');}catch(_){}
  }finally{try{db?.close();}catch(_){}}
  parentPort.postMessage({ok,error});
}
function persistBatch(source,rows,prune){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{kind:'miniapp-diagnostic-batch',source,rows,prune},
      resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
    let message,failure;
    worker.once('message',value=>{message=value;});
    worker.once('error',error=>{failure=error;});
    // A native I/O stall must not create another concurrent writer.
    worker.once('exit',code=>{
      if(!failure&&code===0&&message?.ok)resolve();
      else reject(failure||Error(message?.error||'DIAGNOSTIC_BATCH_WORKER_FAILED'));
    });
  });
}
function createDiagnosticWriter(source,{persist=persistBatch,delayMs=FLUSH_DELAY_MS,
  maxBatch=MAX_BATCH,maxPending=MAX_PENDING,now=Date.now}={}){
  if(!Number.isInteger(maxBatch)||maxBatch<1||maxBatch>MAX_BATCH||
     !Number.isInteger(maxPending)||maxPending<maxBatch||maxPending>MAX_PENDING||
     !Number.isFinite(delayMs)||delayMs<0||delayMs>FLUSH_DELAY_MS)
    throw Error('Invalid diagnostic batch bounds');
  let waiting=[],active=false,timer=null,pending=0,lastPrunedDay='';
  function schedule(){
    if(active||timer!==null||!waiting.length)return;
    timer=setTimeout(()=>{timer=null;void flush();},delayMs);
  }
  async function flush(){
    if(active||!waiting.length)return;
    active=true;
    const batch=waiting.splice(0,maxBatch);
    const day=new Date(now()).toISOString().slice(0,10);
    try{
      await persist(source,aggregateEvents(batch.map(item=>item.event)),lastPrunedDay!==day);
      lastPrunedDay=day;
      for(const item of batch)item.resolve();
    }catch(error){
      for(const item of batch)item.reject(error);
    }finally{
      pending-=batch.length;
      active=false;
      schedule();
    }
  }
  function enqueue(event){
    if(pending>=maxPending)return Promise.reject(Error('DIAGNOSTIC_QUEUE_FULL'));
    pending++;
    const job=new Promise((resolve,reject)=>waiting.push({event:{...event},resolve,reject}));
    schedule();
    return job;
  }
  return {enqueue};
}
module.exports={createDiagnosticWriter,aggregateEvents,FLUSH_DELAY_MS,MAX_BATCH,MAX_PENDING};
