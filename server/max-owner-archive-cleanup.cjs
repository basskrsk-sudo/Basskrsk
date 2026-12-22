'use strict';
const path=require('node:path');
const {createArchiveCleanup}=require('./retired-archive-cleanup.cjs');
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
let instance;
function service(){
  if(!instance)instance=createArchiveCleanup({
    root:path.resolve(process.env.DATA_DIR||path.join(__dirname,'..','data')),
    allow:()=>require('./site-health').canInspectPersistentStorage(),
  });
  return instance;
}
const size=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n/1048576)+' МиБ';
const reasons={time:'достигнут лимит времени',blocked:'защитный допуск закрылся',denied:'доступ отозван',unsafe:'небезопасный путь',changed:'каталог изменился',io:'ошибка чтения или удаления'};
function render(r){
  const prefix='ХвостМаркет · очистка старых архивов ГД\n';
  switch(r.state){
    case 'busy':return prefix+'Операция ещё не завершена. /archivecleanup status — проверка без нового обращения к диску.';
    case 'timeout':return prefix+'Истёк лимит ответа. Текущее обращение к диску может ещё завершаться. Новое удаление не запускаем. /archivecleanup status — фактический итог.';
    case 'blocked':return prefix+'Хранилище не готово или идёт обслуживание. Файлы этой операцией не изменены. /diskplan status — причина.';
    case 'invalid':return prefix+'Нет действующего подтверждения для этого личного чата. /archivecleanup — новый предпросмотр.';
    case 'empty':return prefix+(r.partial?'В пределах лимита подходящих файлов не найдено. Это неполный просмотр.':'Подходящих файлов не найдено.')+'\nНичего не удалено.';
    case 'planned':return prefix+'Предпросмотр: '+r.count+' файлов PDF/XLS, '+size(r.bytes)+'. Прочие записи не удаляем.'+(r.partial?'\nОграниченный пакет; после завершения нужен новый предпросмотр для остальных файлов.':'')+'\nФайлы ещё не удалены. Для удаления именно этого набора в течение 5 минут:\n/archivecleanup confirm '+r.token;
    case 'finished':return prefix+'Удалено: '+r.deleted+' из '+r.planned+' файлов; логический размер '+size(r.bytes)+'.\nИзменившиеся или отсутствующие: '+r.skipped+'. Не обработано: '+r.remaining+'.'+(r.reason?'\nОстановлено: '+(reasons[r.reason]||'защитное ограничение')+'.':'')+'\nБаза данных, бэкапы, документы расходов, фото, вложенные и неизвестные файлы не затрагиваются. Автоматического повтора нет.';
    case 'stopped':return prefix+'Операция остановлена: '+(reasons[r.reason]||'защитное ограничение')+'. Новый запуск только вручную.';
    case 'no_status':return prefix+'Нет результата текущего сеанса. /archivecleanup — предпросмотр.';
    default:return prefix+'Доступ недоступен.';
  }
}
async function handleMaxOwnerArchiveCleanup(message,command,reply,{database,cleanup}={}){
  const identity=maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
  const match=/^\/archivecleanup(?:\s+confirm\s+([a-f0-9]{24})|\s+(status))?$/i.exec(command);
  if(!match||match[0]!==command){
    if(authorize())await reply(identity.chatId,'Команды: /archivecleanup — предпросмотр, /archivecleanup status — результат, /archivecleanup confirm КОД — однократное подтверждение.');
    return {ok:false};
  }
  const tool=cleanup||service();
  const result=match[1]?await tool.confirm(identity,match[1].toLowerCase(),authorize):match[2]?tool.status(identity):await tool.preview(identity,authorize);
  if(!authorize()||result.state==='denied')return {ok:false,denied:true};
  await reply(identity.chatId,render(result));
  return {ok:true};
}
module.exports={handleMaxOwnerArchiveCleanup,render};
