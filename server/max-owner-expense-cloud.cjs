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
};
function inventory(r){
 return [
  'Документы: '+r.total+' · '+mib(r.bytes)+'.',
  'Проверенные копии с текущим ключом: '+r.verified+' · '+mib(r.verifiedBytes)+'.',
  ...(Number.isSafeInteger(r.restored)&&Number.isSafeInteger(r.restorePending)?[
   'Отдельно проверено восстановление: '+r.restored+'. Осталось проверить: '+r.restorePending+'.']:[]),
  ...(r.keyBackupPending?['Ключ восстановления ожидает штатного бэкапа SQLite.']:[]),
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
 if(r.state!=='ok')lines.push(stateText[r.state]||stateText.unconfirmed);
 lines.push('Ничего не удалено. Документы и ключи в MAX не передаются. Перед /expensecloud copy проверьте свободный лимит Яндекса.');
 return lines.join('\n');
}
async function handleMaxOwnerExpenseCloud(message,command,reply,{database,backup}={}){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return {ok:false,denied:true};
 const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
 if(!authorize())return {ok:false,denied:true};
 const action=/^\/expensecloud(?:\s+(status|copy|verify))?$/i.exec(command)?.[1]?.toLowerCase();
 let text;
 if(!action)text='Команды: /expensecloud status — состояние; /expensecloud copy — копировать партию; /expensecloud verify — проверить восстановление. Только после проверки свободного лимита.';
 else{
  const service=backup||require('./expense-documents').expenseCloudBackup;
  let result;
  try{result=action==='status'?service.status(authorize):await (action==='copy'?service.copyBatch(authorize):service.verifyBatch(authorize));}
  catch{result={state:'unconfirmed'};}
  text=render(action,result);
 }
 if(!authorize())return {ok:false,denied:true};
 await reply(identity.chatId,text);return {ok:true};
}
module.exports={handleMaxOwnerExpenseCloud,render};
