'use strict';
// Backup metadata is durable, but a slow persistent volume must not block HTTP.
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
if(!isMainThread&&workerData?.kind==='backup-schedule'){
  let db,message;
  try{
    const {DatabaseSync}=require('node:sqlite');
    const {source,operation,at}=workerData;
    db=new DatabaseSync(source,{readOnly:operation==='read'});
    db.exec('PRAGMA busy_timeout=2000');
    let value;
    if(operation==='read'){
      value=db.prepare('SELECT last_attempt_at,last_success_at FROM backup_email_schedule WHERE id=1').get()||{};
    }else if(operation==='attempt'){
      value=db.prepare(`INSERT INTO backup_email_schedule(id,last_attempt_at)
        VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at
        RETURNING last_attempt_at,last_success_at`).get(at);
    }else if(operation==='success'){
      value=db.prepare(`INSERT INTO backup_email_schedule(id,last_attempt_at,last_success_at)
        VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at
        RETURNING last_attempt_at,last_success_at`).get(at,at);
    }else throw Error('Unknown schedule operation');
    message={ok:true,value};
  }catch(error){message={ok:false,error:String(error.code||'BACKUP_SCHEDULE_FAILED')};}
  finally{try{db?.close();}catch(error){message={ok:false,error:String(error.code||'BACKUP_SCHEDULE_CLOSE_FAILED')};}}
  parentPort.postMessage(message);
}
function runWorker(source,operation,at){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{kind:'backup-schedule',source,operation,at},
      resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
    let message,failure;
    worker.once('message',value=>{message=value;});
    worker.once('error',error=>{failure=error;});
    // The slot stays occupied until the actual native operation has exited.
    worker.once('exit',code=>{
      if(!failure&&code===0&&message?.ok)resolve(message.value);
      else reject(failure||Error(message?.error||'BACKUP_SCHEDULE_WORKER_FAILED'));
    });
  });
}
function createBackupScheduleStore(source,{run=runWorker}={}){
  let queue=Promise.resolve();
  function request(operation,at){
    const job=queue.then(()=>run(source,operation,at));
    queue=job.catch(()=>{});
    return job;
  }
  return {read:()=>request('read'),markAttempt:at=>request('attempt',at),markSuccess:at=>request('success',at)};
}
module.exports={createBackupScheduleStore};
