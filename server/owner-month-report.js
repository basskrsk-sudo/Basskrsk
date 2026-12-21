'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const {resolveOwnerMonth,collectOwnerMonthReport}=require('./owner-month-report-data');
const {createBoundedProbe}=require('./health-probe-runner');

if(!isMainThread&&workerData?.kind==='owner-month-read'){
  let database;
  try{
    const {DatabaseSync}=require('node:sqlite');
    database=new DatabaseSync(workerData.source,{readOnly:true});
    database.exec('BEGIN');
    const report=collectOwnerMonthReport(database,workerData.period,new Date());
    database.exec('ROLLBACK');
    database.close();database=null;
    parentPort.postMessage({ok:true,report});
  }catch(error){
    if(database)try{database.close();}catch(_){}
    parentPort.postMessage({ok:false,code:String(error.code||'OWNER_MONTH_READ_FAILED')});
  }
}
function readMonthWorker(source,period){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{kind:'owner-month-read',source,period},
      resourceLimits:{maxOldGenerationSizeMb:32},execArgv:['--disable-warning=ExperimentalWarning']});
    let result=null;
    worker.once('message',message=>{result=message;});
    worker.once('error',()=>{result=null;});
    worker.once('exit',code=>{
      if(code===0&&result?.ok===true)resolve(result.report);
      else reject(new Error(result?.code||'OWNER_MONTH_READ_FAILED'));
    });
    worker.unref();
  });
}
// Keep the read slot until the actual native worker exits; timeout is not
// cancellation. No writable DB is opened inside the worker.
const readBounded=createBoundedProbe(readMonthWorker,{timeoutMs:15000});
async function readOwnerMonthReport(source,period){
  const result=await readBounded(source,period);
  if(result.timedOut)throw Object.assign(new Error('Чтение базы для отчёта не завершилось за 15 секунд. Повторите позднее.'),{publicMessage:true});
  if(result.failed||result.value?.period?.key!==period.key)throw new Error('OWNER_MONTH_READ_FAILED');
  return result.value;
}
const {mayReadOwnerReport}=require('./report-access');
async function uploadMonthPdf(chatId,filePath,period,fetchImpl=fetch,token=process.env.TG_TOKEN){
  if(!token)throw new Error('Telegram not configured');
  const stat=await fs.promises.stat(filePath);
  if(stat.size<1000||stat.size>20*1024*1024)throw new Error('Invalid PDF size');
  const form=new FormData();
  form.append('chat_id',String(chatId));
  form.append('caption','ХвостМаркет · итоги месяца: '+period.label+'. По актуальным данным базы. Время учёта — Красноярск.');
  // File-backed Blob avoids retaining a second in-memory PDF buffer.
  form.append('document',await fs.openAsBlob(filePath,{type:'application/pdf'}),
    'HvostMarket_Otchet_Sobstvennikam_'+period.key+'.pdf');
  const response=await fetchImpl('https://api.telegram.org/bot'+token+'/sendDocument',{
    method:'POST',body:form,signal:AbortSignal.timeout(60000),
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok||!result.result?.message_id)throw new Error('Telegram delivery not confirmed');
  return result.result;
}
function createOwnerMonthSender({
  authorize=mayReadOwnerReport,
  collect=period=>readOwnerMonthReport(require('./db').DB_PATH,period),
  render=(report,filePath,options)=>require('./owner-month-report-pdf').renderMonthPdf(report,filePath,options),
  upload=(chatId,filePath,period)=>uploadMonthPdf(chatId,filePath,period),
  selectCloud=()=>require('./owner-pdf-cloud.cjs').selectCloud(),
  prepareSetup=(report,at)=>require('./owner-pdf-setup.cjs').prepareOwnerPdfSetup(report,process.env,at),
  acquirePdf=()=>require('./pdf-resource-gate').acquirePdfSlot('owner-month'),
  acquireMaintenance=()=>require('./maintenance-gate').maintenanceGate.tryAcquire('owner_month_report'),
  now=()=>new Date(),
  channelLabel='Telegram',
  allowSetup=true,
}={}){
  let active=false,lastDelivered=null;
  return async function sendOwnerMonthReport(chatId,senderId,requestedMonth,identity){
    const canRead=()=>authorize(chatId,senderId,identity);
    if(!canRead())return {ok:false,message:'🔒 PDF для собственников доступен только привязанному супер-администратору ХвостМаркета в личном чате '+channelLabel+'.'};
    const setup=typeof requestedMonth==='string'&&/^labels(?:\s+(.+))?$/i.exec(requestedMonth.trim());
    if(setup&&!allowSetup)return {ok:false,message:'Настройка облачного PDF доступна в личном чате бота MAX: /ownerpdf labels.'};
    let period;
    try{period=resolveOwnerMonth(setup?setup[1]:requestedMonth,now());}
    catch(error){return {ok:false,message:'⚠️ '+error.message};}
    const key=String(chatId)+'/'+period.key;
    if(active)return {ok:false,message:'⏳ Отчёт уже формируется. Повторный запуск не требуется.'};
    if(!setup&&lastDelivered?.key===key&&now().getTime()-lastDelivered.at<45000)
      return {ok:true,skipped:true,message:'✅ Отчёт за '+period.label+' уже отправлен недавно. Для обновления данных повторите команду позднее.'};
    active=true;
    let directory,slot,releaseMaintenance;
    try{
      releaseMaintenance=acquireMaintenance();
      if(!releaseMaintenance)throw Object.assign(new Error('Выполняется обслуживание системы. Повторите /ownerpdf позднее.'),{publicMessage:true});
      if(setup){
        const report=await collect(period);
        releaseMaintenance();releaseMaintenance=null;
        if(!canRead())return {ok:false,message:'🔒 Доступ к отчёту отозван.'};
        return prepareSetup(report,now().getTime());
      }
      const cloud=selectCloud();
      if(cloud)await cloud.reserve();
      else slot=acquirePdf();
      const report=await collect(period);
      const fileName='HvostMarket_Otchet_Sobstvennikam_'+period.key+'.pdf';
      directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),'hm-owner-month-'));
      const output=path.join(directory,fileName);
      if(cloud){
        // No local PDF slot/ImageMagick, and don't hold maintenance during network I/O.
        releaseMaintenance();releaseMaintenance=null;
        if(!canRead())return {ok:false,message:'🔒 Доступ к отчёту отозван.'};
        await cloud.render(report,output);
      }else{
        await render(report,output,{checkpoint:slot.checkpoint});
        releaseMaintenance();releaseMaintenance=null;
        slot.release();slot=null;
      }
      // Re-check permissions before delivery, not merely when work starts.
      if(!canRead())return {ok:false,message:'🔒 Доступ к отчёту отозван.'};
      const receipt=await upload(chatId,output,period,senderId,canRead);
      if(!receipt?.message_id)throw new Error('Owner PDF delivery not confirmed');
      lastDelivered={key,at:now().getTime()};
      return {ok:true,message:'✅ Отчёт собственникам за '+period.label+' ('+period.start_local+' — '+period.end_local+') отправлен в этот чат PDF-файлом.'};
    }catch(error){
      console.warn('[ownerpdf-month] failed:',error.code||'unknown');
      return {ok:false,message:error.publicMessage?'⚠️ '+error.message:'⚠️ Не удалось сформировать или доставить отчёт. Повторите /ownerpdf позднее.'};
    }finally{
      try{slot?.release();}finally{
        releaseMaintenance?.();
        try{if(directory)await fs.promises.rm(directory,{recursive:true,force:true,maxRetries:2,retryDelay:100});}
        catch(error){console.warn('[ownerpdf-month] cleanup:',error.code||'unknown');}
        finally{active=false;}
      }
    }
  };
}
function createTelegramOwnerMonthSender({env=process.env,...options}={}){
  return createOwnerMonthSender({...options,channelLabel:'Telegram',allowSetup:false,selectCloud:()=>{
    // Preserve legacy local reports before activation; never route cloud PDF
    // or an automatic local fallback through Telegram after the switch.
    if(require('./owner-pdf-cloud.cjs').readOwnerPdfMode(env)!=='local')
      throw Object.assign(Error('Облачный отчёт доступен в личном чате бота MAX: /ownerpdf.'),{code:'OWNER_PDF_MAX_ONLY',publicMessage:true});
    return null;
  }});
}
const sendOwnerMonthReport=createTelegramOwnerMonthSender();
module.exports={readMonthWorker,readOwnerMonthReport,mayReadOwnerReport,createOwnerMonthSender,createTelegramOwnerMonthSender,sendOwnerMonthReport,uploadMonthPdf,resolveOwnerMonth};
