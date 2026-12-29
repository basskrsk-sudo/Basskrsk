'use strict';
// Cached/configuration status only. No provider requests, probes or backup jobs.
const {maxOwnerIdentity,mayReadMaxOwnerReport,maxOwnerReadAccess}=require('./report-access');
const {storageCredentials}=require('./salon-media-delivery.cjs');
const {salonMirrorEnabled}=require('./salon-media-upload.cjs');
const {productMediaUploadEnabled}=require('./public-media-upload.cjs');
const {config:expenseConfig}=require('./expense-cloud.cjs');
const {runtimePublicMediaReady}=require('./public-media-redirect.cjs');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const state=(on,ready)=>!on?'выключено':ready?'параметры настроены':'не хватает корректных параметров';
function describeSalonDelivery(env,{sharedOn,signerReady,staticReady}){
 if(env.HM_SALON_MEDIA_DELIVERY==='0'||!(env.HM_SALON_MEDIA_DELIVERY==='1'||sharedOn))return 'выключено';
 if((env.HM_SALON_MEDIA_DELIVERY==='1'&&staticReady)||signerReady)return 'параметры настроены';
 if(sharedOn)return 'общий режим включён; действующий временный ключ пока не в памяти. Проверяется при выдаче галереи; локальный резерв сохранён';
 return 'не хватает корректных параметров';
}
function timestamp(value){
 const t=Date.parse(value||'');
 return Number.isFinite(t)?new Date(t).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'}):'не подтверждено';
}
function renderCloudStatus({env=process.env,registryReady=runtimePublicMediaReady(),backup={}}={}){
 const sharedOn=existingCloud.enabled(env),sharedConfigured=existingCloud.configured(env);
 const salonDeliveryStatus=describeSalonDelivery(env,{sharedOn,signerReady:!!existingCloud.salonSigner(env),staticReady:!!storageCredentials(env)});
 const productReady=productMediaUploadEnabled(env),productDelivery=env.HM_PUBLIC_MEDIA_MIRROR!=='0';
 const expense=expenseConfig(env),expenseReady=!!expense;
 const expenseKeyPending=!!expense?.iam&&!existingCloud.expenseKeyBackedUp(env);
 const expenseAutoOn=env.HM_EXPENSE_CLOUD_AUTO!=='0'&&(env.HM_EXPENSE_CLOUD_AUTO==='1'||sharedOn);
 return [
  'ХвостМаркет · облачные хранилища',
  'Общий существующий ключ Яндекса: '+(sharedConfigured?'найден':'не подтверждён')+'. Общий режим: '+(sharedOn?'включён':'выключен')+'.',
  ...(sharedOn?['Ключ восстановления расходов в бэкапе SQLite: '+(existingCloud.expenseKeyBackedUp(env)?'подтверждён':'ожидает следующей успешной отправки')+'.']:[]),
  '',
  'Салоны: выдача — '+salonDeliveryStatus+'.',
  'Новые фото салонов — '+state(env.HM_SALON_MEDIA_UPLOAD!=='0'&&(env.HM_SALON_MEDIA_UPLOAD==='1'||sharedOn),salonMirrorEnabled(env))+'.',
  'Товары: выдача облачных копий — '+(productDelivery?'разрешена':'выключена')+'.',
  'Реестр новых фото товаров — '+(registryReady?'загружен':'не подтверждён')+'.',
  'Новые фото товаров — '+state(env.HM_PRODUCT_MEDIA_UPLOAD!=='0'&&(env.HM_PRODUCT_MEDIA_UPLOAD==='1'||sharedOn),productReady&&registryReady)+'.',
  'Расходы: закрытые копии — '+state(env.HM_EXPENSE_CLOUD_MODE==='mirror'||sharedOn,expenseReady)+'.',
  'Новые документы — '+(expenseAutoOn&&expenseReady&&expenseKeyPending?'ожидают штатного бэкапа ключа восстановления':state(expenseAutoOn,expenseReady))+'.',
  'Резервное скачивание документов — '+state(env.HM_EXPENSE_CLOUD_DOWNLOAD!=='0'&&(env.HM_EXPENSE_CLOUD_DOWNLOAD==='1'||sharedOn),expenseReady)+'.',
  '',
  'SQLite: резервирование на почту — '+(backup.configured?'настроено':'не настроено')+'.',
  'Последняя успешная отправка (Красноярск): '+timestamp(backup.last_success_at)+'.',
  ...(backup.schedule_known?[]:['Состояние расписания ещё не прочитано.']),
  ...(Number.isFinite(backup.snapshot_ms)?['Последний замер создания снимка: '+Math.round(backup.snapshot_ms)+' мс.']:[]),
  ...(backup.running?['Резервное копирование сейчас выполняется.']:[]),
  '',
  'Это проверка конфигурации и сохранённых замеров, не проверка доступа к Яндексу или оплаты.',
  'После проверки лимита: /cloudstatus on — подключить старый ключ; /cloudstatus off — отключить общий режим.',
  'Документы: /expensecloud status, copy, verify. Проверка фото: GitHub audit_only.',
  'Не удаляйте локальные копии до подтверждения доставки и восстановления. Ключи и файлы не выводятся.',
 ].join('\n');
}
async function handleMaxOwnerCloudStatus(message,command,reply,{database,shared=existingCloud,readAccess=maxOwnerReadAccess(database),render=()=>renderCloudStatus({
 backup:require('./backup').getBackupRuntimeStatus('cached')
})}={}){
 const readOnly=/^\/cloudstatus$/i.test(command);
 const identity=readOnly?await readAccess.identify(message):maxOwnerIdentity(message,database);
 if(!identity)return {ok:false,denied:true};
 const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
 if(!readOnly&&!authorize())return {ok:false,denied:true};
 let result;
 try{
  if(/^\/cloudstatus on$/i.test(command)){
    const report=await shared.activate(database||require('./db'),authorize);
    result=report.ok?'Общий режим включён без новых переменных. '+(report.salonSigner?'Временные ключи фото готовы.':'Закрытая выдача фото ещё не подтверждена; локальная сохранена.')+' Документы — после успешного бэкапа нового ключа.\n\n'+render():
      'Общий режим не включён: '+report.reason+'. Локальные файлы сохранены.';
  }else if(/^\/cloudstatus off$/i.test(command)){
    result=shared.deactivate(database||require('./db'),authorize)?'Общий режим отключён. Локальные файлы сохранены.':'Отключение не подтверждено. Если есть подготовленные или освобождённые документы, сначала верните их через /expensecloud restore.';
  }else result=/^\/cloudstatus$/i.test(command)?render():'Команды: /cloudstatus, /cloudstatus on, /cloudstatus off';
 }
 catch{result='Не удалось прочитать состояние облачных настроек. Файлы не изменены.';}
 if(readOnly?!(await readAccess.recheck(message,identity)):!authorize())return {ok:false,denied:true};
 await reply(identity.chatId,result);return {ok:true};
}
module.exports={renderCloudStatus,handleMaxOwnerCloudStatus,describeSalonDelivery};
