'use strict';
// A private, on-demand label preview. Never generate a PDF or send to Yandex.
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {proposeWeeklyPdfConfig}=require('./owner-pdf-cloud.cjs');
function readLabels(at,dates){
  const w=require('./weekly-report');
  const period=dates?w.customPeriod(dates[0],dates[1]):w.previousCompletedWeek(at);
  return {period,labels:w.collectWeeklyLabelReview(period)};
}
function createWeeklySetup({database,env=process.env,now=()=>new Date(),
  allow=()=>require('./site-health').canInspectPersistentStorage(),
  acquire=()=>require('./maintenance-gate').maintenanceGate.tryAcquire('weekly_cloud_report'),
  read=readLabels}={}){
  let active=false;
  return async(identity,dates)=>{
    const authorized=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
    if(!authorized())return {ok:false,denied:true};
    if(active)return {ok:false,message:'Подготовка настроек ГД уже выполняется.'};
    if(!allow())return {ok:false,message:'Подготовка настроек отложена: нет свежего подтверждения нормальной работы SQLite и /data. /diskplan status — причина.'};
    active=true;let release;
    try{
      release=acquire();
      if(!release)return {ok:false,message:'Выполняется обслуживание системы. Повторите позднее.'};
      if(!authorized())return {ok:false,denied:true};
      const at=now(),{period,labels}=await read(at,dates);
      if(!authorized())return {ok:false,denied:true};
      const result=proposeWeeklyPdfConfig(env,labels,+at);
      const message='Период для проверки названий: '+period.start_local+' — '+period.end_local+'.\n'+result.message;
      if(message.length>3900)return {ok:false,message:'Список слишком велик для одного сообщения. Облачных вызовов не было.'};
      return {...result,message};
    }catch(error){return {ok:false,message:error.publicMessage?'⚠️ '+error.message:'⚠️ Не удалось подготовить безопасный список названий ГД. Проверьте даты и настройки. Ничего не отправлено на Яндекс.'};}
    finally{try{release?.();}finally{active=false;}}
  };
}
const setup=createWeeklySetup();
async function handleMaxWeeklySetup(message,command,reply,{database,send=setup}={}){
  const identity=maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const match=/^\/ownerpdf\s+gdlabels(?:\s+(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2}))?$/i.exec(command);
  const result=match?await send(identity,match[1]?[match[1],match[2]]:null):
    {ok:false,message:'Команды: /ownerpdf gdlabels — завершённая неделя; /ownerpdf gdlabels 2026-12-14 2026-12-20 — выбранный период.'};
  const authorized=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
  if(!authorized())return {ok:false,denied:true};
  const receipt=result?.message?await reply(identity.chatId,result.message):null;
  if(result?.ok&&result?.message&&typeof result.copyValue==='string'&&
     result.copyValue.length<=3900&&/^local_[A-Za-z0-9_-]+$/.test(result.copyValue)){
    if(receipt?.ok===false)return {ok:false,deliveryFailed:true};
    if(!authorized())return {ok:false,denied:true};
    if((await reply(identity.chatId,result.copyValue))?.ok===false)return {ok:false,deliveryFailed:true};
  }
  return result;
}
module.exports={createWeeklySetup,handleMaxWeeklySetup,readLabels};
