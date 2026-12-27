'use strict';
// Cached/configuration status only. No provider requests, probes or backup jobs.
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {storageCredentials}=require('./salon-media-delivery.cjs');
const {salonMirrorEnabled}=require('./salon-media-upload.cjs');
const {productMediaUploadEnabled}=require('./public-media-upload.cjs');
const {config:expenseConfig}=require('./expense-cloud.cjs');
const {runtimePublicMediaReady}=require('./public-media-redirect.cjs');
const state=(on,ready)=>!on?'выключено':ready?'параметры настроены':'не хватает корректных параметров';
function timestamp(value){
 const t=Date.parse(value||'');
 return Number.isFinite(t)?new Date(t).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'}):'не подтверждено';
}
function renderCloudStatus({env=process.env,registryReady=runtimePublicMediaReady(),backup={}}={}){
 const salonReady=!!storageCredentials(env),salonDelivery=env.HM_SALON_MEDIA_DELIVERY==='1';
 const productReady=productMediaUploadEnabled(env),productDelivery=env.HM_PUBLIC_MEDIA_MIRROR!=='0';
 const expenseReady=!!expenseConfig(env);
 return [
  'ХвостМаркет · облачные хранилища',
  '',
  'Салоны: выдача — '+state(salonDelivery,salonReady)+'.',
  'Новые фото салонов — '+state(env.HM_SALON_MEDIA_UPLOAD==='1',salonMirrorEnabled(env))+'.',
  'Товары: выдача облачных копий — '+(productDelivery?'разрешена':'выключена')+'.',
  'Реестр новых фото товаров — '+(registryReady?'загружен':'не подтверждён')+'.',
  'Новые фото товаров — '+state(env.HM_PRODUCT_MEDIA_UPLOAD==='1',productReady&&registryReady)+'.',
  'Расходы: закрытые копии — '+state(env.HM_EXPENSE_CLOUD_MODE==='mirror',expenseReady)+'.',
  'Новые документы — '+state(env.HM_EXPENSE_CLOUD_AUTO==='1',expenseReady)+'.',
  'Резервное скачивание документов — '+state(env.HM_EXPENSE_CLOUD_DOWNLOAD==='1',expenseReady)+'.',
  '',
  'SQLite: резервирование на почту — '+(backup.configured?'настроено':'не настроено')+'.',
  'Последняя успешная отправка (Красноярск): '+timestamp(backup.last_success_at)+'.',
  ...(backup.schedule_known?[]:['Состояние расписания ещё не прочитано.']),
  ...(Number.isFinite(backup.snapshot_ms)?['Последний замер создания снимка: '+Math.round(backup.snapshot_ms)+' мс.']:[]),
  ...(backup.running?['Резервное копирование сейчас выполняется.']:[]),
  '',
  'Это проверка конфигурации и сохранённых замеров, не проверка доступа к Яндексу или оплаты.',
  'Документы: /expensecloud status, copy, verify. Проверка фото: GitHub audit_only.',
  'Не удаляйте локальные копии до подтверждения доставки и восстановления. Ключи и файлы не выводятся.',
 ].join('\n');
}
async function handleMaxOwnerCloudStatus(message,command,reply,{database,render=()=>renderCloudStatus({
 backup:require('./backup').getBackupRuntimeStatus('cached')
})}={}){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return {ok:false,denied:true};
 const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
 if(!authorize())return {ok:false,denied:true};
 let result;
 try{result=/^\/cloudstatus$/i.test(command)?render():'Команда: /cloudstatus';}
 catch{result='Не удалось прочитать состояние облачных настроек. Файлы не изменены.';}
 if(!authorize())return {ok:false,denied:true};
 await reply(identity.chatId,result);return {ok:true};
}
module.exports={renderCloudStatus,handleMaxOwnerCloudStatus};
