'use strict';
// MAX is the sole messenger for new cloud-PDF configuration and delivery.
// Reuse the monthly SQLite reader, limits and existing private file uploader.
const fs=require('node:fs/promises');
const {createOwnerMonthSender}=require('./owner-month-report');
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {MAX_PDF}=require('./owner-pdf-contract.cjs');
const {sendMaxRewardFile}=require('./max-reward-report-file');
const {prepareOwnerPdfSetup}=require('./owner-pdf-setup.cjs');
const {selectCloud}=require('./owner-pdf-cloud.cjs');
function publicError(code,message){return Object.assign(Error(message),{code,publicMessage:true});}
function requireCloud(env=process.env){
  const cloud=selectCloud(env);
  if(!cloud)throw publicError('OWNER_PDF_MAX_DISABLED','Облачное формирование ещё не включено. Для подготовки настроек: /ownerpdf labels.');
  return cloud;
}
function createMaxOwnerUpload({token=()=>process.env.MAX_BOT_TOKEN,sendFile=sendMaxRewardFile}={}){
  return async function upload(chatId,filePath,period,userId,canRead){
    const authorize=()=>{
      if(!canRead())throw publicError('OWNER_PDF_MAX_REVOKED','Доступ к отчёту отозван.');
    };
    authorize();
    const stat=await fs.stat(filePath);
    if(stat.size<1000||stat.size>MAX_PDF)throw publicError('OWNER_PDF_MAX_SIZE','Облачный PDF имеет недопустимый размер.');
    const pdf=await fs.readFile(filePath);
    if(pdf.length<1000||pdf.length>MAX_PDF||pdf.subarray(0,5).toString()!=='%PDF-')
      throw publicError('OWNER_PDF_MAX_SIZE','Облачный PDF имеет недопустимый формат.');
    authorize();
    // The destination is the actual sender of the authenticated private MAX
    // update, not a user-provided parameter and not the database chat ID.
    let result;
    try{
      result=await sendFile({userId:String(userId),token:token(),pdf,
        filename:'HvostMarket_Otchet_Sobstvennikam_'+period.key+'.pdf',
        caption:'ХвостМаркет · итоги месяца: '+period.label+'. PDF сформирован в Яндекс Облаке. Время учёта — Красноярск.',
        authorize});
    }catch(error){
      if(error.code==='OWNER_PDF_MAX_REVOKED')throw error;
      throw publicError('OWNER_PDF_MAX_DELIVERY','MAX не подтвердил доставку PDF. Проверьте личный чат перед повтором.');
    }
    if(!result?.messageId)throw publicError('OWNER_PDF_MAX_DELIVERY','MAX не подтвердил доставку PDF.');
    return {message_id:result.messageId};
  };
}
function createMaxOwnerMonthSender({database,env=process.env,...options}={}){
  return createOwnerMonthSender({...options,channelLabel:'MAX',allowSetup:true,
    authorize:(chatId,userId,identity)=>mayReadMaxOwnerReport(chatId,userId,identity,database),
    selectCloud:options.selectCloud||(()=>requireCloud(env)),
    prepareSetup:options.prepareSetup||((report,at)=>prepareOwnerPdfSetup(report,env,at,{channel:'max'})),
    upload:options.upload||createMaxOwnerUpload({token:()=>env.MAX_BOT_TOKEN}),
    // MAX can never acquire the local PDF slot even if an injected cloud
    // selector accidentally returns null; no heavy fallback on Amvera.
    acquirePdf:()=>{throw publicError('OWNER_PDF_MAX_DISABLED','Облачное формирование ещё не включено.');},
    render:()=>{throw publicError('OWNER_PDF_MAX_LOCAL_FORBIDDEN','Локальное формирование PDF отключено для MAX.');}
  });
}
const sendMaxOwnerMonthReport=createMaxOwnerMonthSender();
async function handleMaxOwnerPdf(message,requestedMonth,reply,{database,send=sendMaxOwnerMonthReport}={}){
  // The caller is the existing secret-authenticated MAX webhook; the
  // command may not be routed through support, a group or the reserve bot.
  const identity=maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const {chatId,userId}=identity;
  const result=await send(chatId,userId,requestedMonth,identity);
  if(!mayReadMaxOwnerReport(chatId,userId,identity,database))return {ok:false,denied:true};
  const receipt=result?.message?await reply(chatId,result.message):null;
  // Send a value-only message for copying on a phone. Do not send it
  // if the review message failed or authorization changed.
  if(result?.ok&&result?.message&&result.copyValue&&
     typeof requestedMonth==='string'&&/^labels(?:\s+.+)?$/i.test(requestedMonth.trim())&&
     typeof result.copyValue==='string'&&result.copyValue.length<=3900&&
     /^local_[A-Za-z0-9_-]+$/.test(result.copyValue)){
    if(receipt?.ok===false)return {ok:false,deliveryFailed:true};
    if(!mayReadMaxOwnerReport(chatId,userId,identity,database))return {ok:false,denied:true};
    const copyReceipt=await reply(chatId,result.copyValue);
    if(copyReceipt?.ok===false)return {ok:false,deliveryFailed:true};
  }
  return result;
}
module.exports={requireCloud,createMaxOwnerUpload,createMaxOwnerMonthSender,sendMaxOwnerMonthReport,handleMaxOwnerPdf};
