'use strict';
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const mib=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n/1048576)+' МиБ';
const stateText={
 blocked:'Защитный допуск закрыт: нет свежего подтверждения нормальной работы SQLite и /data либо идёт обслуживание.',
 busy:'Операция уже выполняется.',
 disabled:'Облачное копирование выключено или не настроены необходимые ключи.',
 limited:'Достигнут лимит партии или процесса.',
 key_backup_pending:'Ключ восстановления ожидает успешной отправки штатного бэкапа SQLite. Новых ключей и параметров не требуется.',
 key_changed:'Обнаружена копия с другим ключом восстановления. Не заменяем её автоматически.',
 cloud_unconfirmed:'Облачная запись или восстановление не подтверждены. Проверьте права, конфигурацию и лимит бакета.',
 unconfirmed:'Не удалось подтвердить результат операции.',
 release_disabled:'Освобождение возможно только при включённом общем облачном режиме, сохранённом ключе и резервном скачивании.',
 restore_pending:'Сначала подтвердите копирование и независимое восстановление всех текущих документов.',
 plan_backup_pending:'План сохранён. Нужна успешная отправка SQLite на почту, начатая после подготовки плана в текущем процессе. Локальные копии ещё не удалены этой попыткой.',
 local_unconfirmed:'Локальный файл изменился либо восстановление не подтверждено. Не перезаписываем и не удаляем сомнительные файлы.',
};
function inventory(r){
 return [
  'Документы: '+r.total+' · '+mib(r.bytes)+'.',
  'Проверенные копии с текущим ключом: '+r.verified+' · '+mib(r.verifiedBytes)+'.',
  ...(Number.isSafeInteger(r.restored)&&Number.isSafeInteger(r.restorePending)?[
   'Отдельно проверено восстановление: '+r.restored+'. Осталось проверить: '+r.restorePending+'.']:[]),
  ...(r.keyBackupPending?['Ключ восстановления ожидает штатного бэкапа SQLite.']:[]),
  ...(Number.isSafeInteger(r.planned)&&Number.isSafeInteger(r.released)?[
   'Подготовлено к освобождению: '+r.planned+'. Локальные копии освобождены: '+r.released+'.']:[]),
  'Ожидают копирования в пилоте: '+r.pending+'.',
  'За пределами лимита 2 МиБ на файл: '+r.outsidePilot+'.',
  'Облачный режим: '+(r.configured?'настроен':'не настроен')+'. Автокопирование: '+(r.autoEnabled?'включено':'выключено')+'.',
 ].join('\n');
}
function render(command,r){
 const lines=['ХвостМаркет · закрытые копии документов расходов'];
 if(command==='status'&&r.state==='ok')lines.push(inventory(r));
 else if(command==='copy'&&Number.isSafeInteger(r.copied)){
  lines.push('Проверено новых копий: '+r.copied+' · '+mib(r.bytes)+'.',
    'Локальные файлы не подтверждены: '+r.invalidLocal+'. Облачные ошибки: '+r.failed+'.');
  if(r.inventory)lines.push(inventory(r.inventory));
 }else if(command==='verify'&&Number.isSafeInteger(r.checked)){
  lines.push('Восстановлено и проверено в памяти: '+r.verified+' из '+r.checked+'. Ошибок: '+r.failed+'.',
    'Локальные байты не читались; файлы в чат не отправлялись.');
  if(r.inventory)lines.push(inventory(r.inventory));
 }
 if(command==='prepare'){
  if(Number.isSafeInteger(r.planned))lines.push('Подготовлено документов: '+r.planned+'.');
  if(r.state==='planned'||r.state==='plan_existing')lines.push('План сохранён без удаления. Отправьте свежий бэкап SQLite на почту из админки. Затем /expensecloud release.');
  if(r.inventory)lines.push(inventory(r.inventory));
 }else if(command==='release'||command==='restore'){
  if(command==='release'&&Number.isSafeInteger(r.removed))lines.push('Освобождено локальных копий: '+r.removed+' · '+mib(r.bytes)+'. Ранее отсутствовали: '+r.alreadyAbsent+'.');
  if(command==='restore'&&Number.isSafeInteger(r.restoredLocal))lines.push('Восстановлено локальных копий: '+r.restoredLocal+' · '+mib(r.bytes)+'. Уже были на месте: '+r.alreadyLocal+'.');
  if(r.inventory)lines.push(inventory(r.inventory));
  lines.push('Записи расходов и документы в SQLite не удаляются. Откат: /expensecloud restore.');
 }
 if(!['ok','planned','plan_existing'].includes(r.state))lines.push(stateText[r.state]||stateText.unconfirmed);
 lines.push(command==='release'?'Облачные оригиналы сохранены. Документы и ключи в MAX не передаются. При недоступности Яндекса скачивание облачных документов временно ограничено.':
  'Локальные файлы не удалены этой командой. Документы и ключи в MAX не передаются. Перед /expensecloud copy проверьте свободный лимит Яндекса.');
 return lines.join('\n');
}
async function handleMaxOwnerExpenseCloud(message,command,reply,{database,backup}={}){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return {ok:false,denied:true};
 const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
 if(!authorize())return {ok:false,denied:true};
 const action=/^\/expensecloud(?:\s+(status|copy|verify|prepare|release|restore))?$/i.exec(command)?.[1]?.toLowerCase();
 let text;
 if(!action)text='Команды: /expensecloud status — состояние; /expensecloud copy — копировать партию; /expensecloud verify — проверить восстановление; /expensecloud prepare — подготовить план; /expensecloud release — освободить после бэкапа плана; /expensecloud restore — вернуть локальные копии. Копирование только после проверки свободного лимита.';
 else{
  const service=backup||require('./expense-documents').expenseCloudBackup;
  let result;
  try{
   const method={status:'status',copy:'copyBatch',verify:'verifyBatch',prepare:'prepareRelease',release:'releaseBatch',restore:'restoreLocalBatch'}[action];
   result=await service[method](authorize);
  }
  catch{result={state:'unconfirmed'};}
  text=render(action,result);
 }
 if(!authorize())return {ok:false,denied:true};
 await reply(identity.chatId,text);return {ok:true};
}
module.exports={handleMaxOwnerExpenseCloud,render};
