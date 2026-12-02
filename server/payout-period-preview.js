'use strict';
// On-demand, read-only period preview. The main process never opens an
// additional writable database, and never executes the heavy preview SQL.
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const {readContainerMemory,MiB}=require('./container-memory');
const MAX_RESPONSE_BYTES=4*MiB;
const DEADLINE_MS=15000;
function publicError(message,statusCode=503){
  return Object.assign(new Error(message),{statusCode});
}
function calculatePreview(database,input){
  const {generatePeriodReport,printableReport}=require('./payout-reports');
  const {calculateLifetimeEarnings}=require('./payout-report-lifetime');
  const report=generatePeriodReport(database,input.role,input.id,input.start,input.end,input.metadata);
  report.lifetime_earned=calculateLifetimeEarnings(database,input.role,report.recipient?.id);
  return {report,html:printableReport(report)};
}
if(!isMainThread&&workerData?.kind==='payout-period-preview'){
  let db,result;
  try{
    const {DatabaseSync}=require('node:sqlite');
    db=new DatabaseSync(workerData.source,{readOnly:true});
    db.exec('PRAGMA query_only=ON; BEGIN');
    // Keep financial totals and historical lines in one consistent snapshot.
    const body=JSON.stringify(calculatePreview(db,workerData.input));
    if(Buffer.byteLength(body)>MAX_RESPONSE_BYTES)
      throw publicError('Отчёт слишком велик. Выберите более короткий период.',413);
    db.exec('ROLLBACK');
    db.close();db=null;
    result={ok:true,body};
  }catch(error){
    const statusCode=[400,404,413].includes(error.statusCode)?error.statusCode:500;
    result={ok:false,statusCode,message:statusCode===500?'Не удалось сформировать отчёт':error.message};
  }finally{try{db?.close();}catch(_){}}
  parentPort.postMessage(result);
}
function startWorker(source,input,{WorkerClass=Worker}={}){
  const worker=new WorkerClass(__filename,{
    workerData:{kind:'payout-period-preview',source,input},
    resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:4,stackSizeMb:2},
    execArgv:['--disable-warning=ExperimentalWarning'],
  });
  const done=new Promise((resolve,reject)=>{
    let result=null,failed=false;
    worker.once('message',message=>{result=message;});
    worker.once('error',()=>{failed=true;});
    // A native read can remain in progress after a caller timeout. Do not
    // release the resource leases before the worker really exits.
    worker.once('exit',code=>{
      if(!failed&&code===0&&result?.ok&&typeof result.body==='string'&&Buffer.byteLength(result.body)<=MAX_RESPONSE_BYTES)
        return resolve(result.body);
      if(!failed&&code===0&&[400,404,413].includes(result?.statusCode))
        return reject(publicError(result.message,result.statusCode));
      reject(publicError('Не удалось сформировать отчёт. Повторите позднее.'));
    });
  });
  return {done,stop:()=>worker.terminate()};
}
function createPeriodPreviewReader({
  start=startWorker,
  readMemory=readContainerMemory,
  acquireMaintenance=()=>require('./maintenance-gate').maintenanceGate.tryAcquire('payout_period_preview'),
  acquireRender=()=>require('./pdf-resource-gate').acquirePdfSlot('payout-preview-read'),
  timeoutMs=DEADLINE_MS,
}={}){
  let active=false;
  return async function readPeriodPreview(source,input){
    // Unlike a health probe, different report requests must NEVER share a result.
    if(active)throw publicError('Другой отчёт уже формируется. Повторите запрос позднее.');
    const memory=readMemory();
    if(memory.limit&&memory.limit-memory.working<64*MiB)
      throw publicError('Недостаточно свободной памяти для отчёта. Повторите позднее.');
    active=true;
    let releaseMaintenance,renderSlot,job,timer;
    const release=()=>{
      try{renderSlot?.release();}finally{try{releaseMaintenance?.();}finally{active=false;}}
    };
    try{
      releaseMaintenance=acquireMaintenance();
      if(!releaseMaintenance)throw publicError('Выполняется обслуживание системы. Повторите запрос позднее.');
      renderSlot=acquireRender();
      job=start(source,input);
    }catch(error){
      release();
      throw error;
    }
    const completed=Promise.resolve(job.done).finally(release);
    const deadline=new Promise((_,reject)=>{
      timer=setTimeout(()=>{
        // Terminate is best effort. The slot stays reserved until actual exit.
        reject(publicError('Чтение отчёта заняло более 15 секунд. Повторите позднее.'));
        try{Promise.resolve(job.stop()).catch(()=>{});}catch(_){}
      },timeoutMs);
    });
    try{return await Promise.race([completed,deadline]);}
    finally{clearTimeout(timer);}
  };
}
const readPeriodPreview=createPeriodPreviewReader();
module.exports={calculatePreview,startWorker,createPeriodPreviewReader,readPeriodPreview,MAX_RESPONSE_BYTES};
