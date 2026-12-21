'use strict';
const path=require('node:path');
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {inspectPersistentDisk,createInventoryRunner}=require('./persistent-disk-inventory.cjs');
const labels={
  database:'Основная SQLite',journal:'Журналы SQLite (не удалять)',
  restore_pending:'Файлы текущего восстановления (не трогать)',
  restore_backups:'Копии перед восстановлением',
  maintenance_backups:'Копии перед обслуживанием SQLite',
  uploads:'Фото и загрузки сайта',
  expense_documents:'Документы расходов (закрытые)',
  review_photos:'Фото отзывов (перенос требует проверки доступа)',
  salon_snapshot:'Страховочная копия страниц салонов',
  other:'Другие файлы',
};
const mib=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n/1048576)+' МиБ';
function renderInventory({state,result:r}){
  if(state==='blocked')return 'Диск сейчас не проверяем: нет свежего подтверждения нормальной работы SQLite и /data либо идёт обслуживание. Повторите после стабилизации. Новых проверок не запускали.';
  if(state==='busy')return 'Замер уже выполняется. Повторный запуск не требуется.';
  if(state==='cooldown')return 'Повторный замер ограничен: не чаще одного раза за 10 минут.';
  if(state==='timeout')return 'Диск не ответил вовремя. Замер остановлен по таймауту; новый не запускается до завершения текущего обращения.';
  if(state==='failed'||!r)return 'Не удалось прочитать метаданные диска. Файлы не изменены.';
  const sum=Object.values(r.buckets).reduce((n,x)=>n+x.bytes,0);
  const candidates=['uploads','expense_documents','restore_backups','maintenance_backups']
    .reduce((n,k)=>n+r.buckets[k].bytes,0);
  return [
    'ХвостМаркет · инвентаризация /data',
    'Замер: '+new Date(r.at).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)'+(state==='cached'?' · сохранённый результат':''),
    ...(r.complete?[]:['Неполный замер: достигнут лимит, изменилось состояние хранилища или часть записей недоступна. Числа — только по прочитанным файлам.']),
    ...Object.entries(labels).map(([k,label])=>label+': '+mib(r.buckets[k].bytes)+' · '+r.buckets[k].files+' файлов'),
    '',
    'Сумма размеров прочитанных файлов: '+mib(sum)+'.',
    'Кандидаты на перенос / архивирование: '+mib(candidates)+'. Это не подтверждённый объём освобождения диска.',
    'Размеры логические, не фактические блоки диска. Записей проверено: '+r.visited+'. Пропущено: '+r.skipped+'; ошибок: '+r.errors+'.',
    'Ничего не удалено и не отправлено в облако. SQLite, её журналы и ожидающее восстановление не переносить.',
  ].join('\n');
}
function allow(){return require('./site-health').canInspectPersistentStorage();}
const runner=createInventoryRunner({allow,scan:()=>inspectPersistentDisk(
  path.resolve(process.env.DATA_DIR||path.join(__dirname,'..','data')),{canContinue:allow})});
async function handleMaxOwnerDiskInventory(message,command,reply,{database,run=runner}={}){
  const identity=maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const text=/^\/diskplan$/i.test(command)?renderInventory(await run()):'Команда: /diskplan без параметров.';
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return {ok:false,denied:true};
  await reply(identity.chatId,text);
  return {ok:true};
}
module.exports={handleMaxOwnerDiskInventory,renderInventory};
