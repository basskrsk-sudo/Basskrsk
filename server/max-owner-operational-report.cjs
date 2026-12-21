'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {Worker}=require('node:worker_threads');
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {selectOperationalCloud}=require('./owner-pdf-cloud.cjs');
const {validateOperationalReport}=require('./owner-operational-contract.cjs');
const {MAX_PDF}=require('./owner-pdf-contract.cjs');
const {sendMaxRewardFile}=require('./max-reward-report-file');
const pub=(message)=>Object.assign(Error(message),{publicMessage:true});
function readWorker(source,at){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(path.join(__dirname,'owner-operational-worker.cjs'),{workerData:{source,at:at.toISOString()},resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
    let result=null,failed=false;
    worker.once('message',m=>{result=m;});
    worker.once('error',()=>{failed=true;});
    worker.once('exit',code=>{if(code===0&&!failed&&result?.ok===true)resolve(result.report);else reject(Error('Read failed'));});
  });
}
async function readWithLease(read,release,timeoutMs){
  // If SQLite stalls, the user receives a timeout, but maintenance remains
  // reserved until the actual native worker exits. No accumulating workers.
  let timer;
  const job=Promise.resolve().then(read).finally(release);
  try{return await Promise.race([job,new Promise((_,reject)=>{timer=setTimeout(()=>reject(pub('Чтение отчёта не завершилось за 15 секунд. Повторите позднее.')),timeoutMs);})]);}
  finally{clearTimeout(timer);}
}
function createSender({database,env=process.env,now=()=>new Date(),read=at=>readWorker(require('./db').DB_PATH,at),timeoutMs=15000,
  acquire=()=>require('./maintenance-gate').maintenanceGate.tryAcquire('owner_month_report'),
  cloud=()=>selectOperationalCloud(env),upload=sendMaxRewardFile}={}){
  let active=false,last=null;
  return async(identity)=>{
    const canRead=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
    const authorize=()=>{if(!canRead())throw pub('Доступ к отчёту отозван.');};
    if(!canRead())return {ok:false,denied:true};
    if(active)return {ok:false,message:'Оперативная сводка уже формируется.'};
    const at=now();
    if(last?.adminId===identity.adminId&&last.userId===identity.userId&&+at-last.at<45000)return {ok:true,message:'Сводка уже недавно отправлена в этот чат.'};
    active=true;let release,dir;
    try{
      const remote=cloud(); // configuration must be valid before reading
      release=acquire();if(!release)throw pub('Выполняется обслуживание системы. Повторите запрос позднее.');
      authorize();await remote.reserve();
      const lease=release;release=null;
      const report=validateOperationalReport(await readWithLease(()=>read(at),lease,timeoutMs));
      if(report.as_of!==at.toISOString())throw Error('Stale report');
      authorize();
      dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-owner-ops-'));
      const output=path.join(dir,'report.pdf');
      await remote.render(report,output);
      authorize();
      const stat=await fs.stat(output);
      if(stat.size<1000||stat.size>MAX_PDF)throw Error('PDF size');
      const pdf=await fs.readFile(output);
      if(pdf.length<1000||pdf.length>MAX_PDF||pdf.subarray(0,5).toString()!=='%PDF-')throw Error('PDF format');
      const receipt=await upload({userId:identity.userId,token:env.MAX_BOT_TOKEN,pdf,
        filename:'HvostMarket_Operativnaya_'+report.week.current_period.end+'.pdf',
        caption:'ХвостМаркет · оперативная сводка. Неделя, декада и содержание точек. Внутренний отчёт. Время учёта — Красноярск.',authorize});
      if(!receipt?.messageId)throw pub('MAX не подтвердил доставку PDF. Проверьте личный чат перед повтором.');
      last={adminId:identity.adminId,userId:identity.userId,at:+now()};
      return {ok:true,message:'Оперативная сводка сформирована в Яндекс Облаке и отправлена PDF-файлом.'};
    }catch(error){return {ok:false,message:error.publicMessage?'⚠️ '+error.message:'⚠️ Не удалось сформировать или доставить сводку. Проверьте, что версия owner-pdf-v2 развернута; автоматического повтора нет.'};}
    finally{try{release?.();if(dir)await fs.rm(dir,{recursive:true,force:true});}catch{}finally{active=false;}}
  };
}
const sendOperational=createSender();
async function handleMaxOwnerOperational(message,command,reply,{database,send=sendOperational}={}){
  const identity=maxOwnerIdentity(message,database);if(!identity)return {ok:false,denied:true};
  const result=/^\/ownerops$/i.test(command)?await send(identity):{ok:false,message:'Команда: /ownerops без параметров.'};
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return {ok:false,denied:true};
  if(result?.message)await reply(identity.chatId,result.message);
  return result;
}
module.exports={createSender,handleMaxOwnerOperational,readWorker,readWithLease};
