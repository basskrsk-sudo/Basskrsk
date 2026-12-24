'use strict';
const path=require('node:path');
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {inspectPersistentDisk,createInventoryRunner,OTHER_UPLOAD_TYPES}=require('./persistent-disk-inventory.cjs');
const labels={
  database:'Основная SQLite',journal:'Журналы SQLite (не удалять)',
  restore_pending:'Файлы текущего восстановления (не трогать)',
  restore_backups:'Копии перед восстановлением',
  maintenance_backups:'Копии перед обслуживанием SQLite',
  uploads:'Фото и загрузки сайта',
  expense_documents:'Документы расходов (закрытые)',
  review_photos:'Фото отзывов (перенос требует проверки доступа)',
  salon_snapshot:'Страховочная копия страниц салонов',
  reports:'Архив отчётов ГД (закрытый)',
  other:'Другие файлы',
};
const mib=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n/1048576)+' МиБ';
const reasonLabels={
  health_io:'Выполняется штатная проверка состояния хранилища.',
  maintenance:'Выполняется или ожидает обслуживания резервное копирование либо другой тяжёлый процесс.',
  database_recovery:'SQLite: ещё не получены две успешные проверки после сбоя.',
  storage_recovery:'/data: ещё не получены две успешные проверки после сбоя.',
};
const probeReasons={missing:'ещё нет замера',timeout:'последняя проверка превысила таймаут',
  error:'последняя проверка завершилась ошибкой',timing_unknown:'длительность последней проверки неизвестна',
  slow:'последняя проверка заняла не менее 1500 мс',stale:'замер устарел или его время не подтверждено'};
for(const [field,label] of [['database','SQLite'],['storage','/data']])
  for(const [key,reason] of Object.entries(probeReasons))reasonLabels[field+'_'+key]=label+': '+reason+'.';
function renderReadiness(status){
  if(!status)return 'Причина пока не определена по сохранённым данным.';
  const describe=(label,p)=>{
    const state=p.timedOut?'таймаут':p.state==='ok'?'успешно':p.state==='error'?'ошибка':'нет замера';
    const age=p.ageMs===null?'неизвестно':Math.floor(p.ageMs/1000)+' с';
    const duration=p.durationMs===null?'неизвестна':Math.round(p.durationMs)+' мс';
    return label+': '+state+'; длительность '+duration+'; возраст '+age+' (допустимо до '+Math.round(p.maxAgeMs/60000)+' мин).';
  };
  return [status.allowed?'По сохранённым замерам защитный допуск открыт.':'Защитный допуск закрыт:',
    ...status.reasons.map(code=>'• '+(reasonLabels[code]||'Другая причина защитного ограничения.')),
    describe('SQLite',status.database),describe('/data',status.storage),
    'Порог длительности: менее 1500 мс. Это состояние последней проверки, не новый замер.',
    'Новых проверок не запускали. Файлы не изменены.',
  ].join('\n');
}
function renderInventory({state,result:r,readiness}){
  if(state==='blocked')return readiness?
    'Диск сейчас не проверяем.\n'+renderReadiness(readiness)+'\nПовторите /diskplan после восстановления допуска.':
    'Диск сейчас не проверяем: нет свежего подтверждения нормальной работы SQLite и /data либо идёт обслуживание. Повторите после стабилизации. Новых проверок не запускали.';
  if(state==='busy')return 'Замер уже выполняется. Повторный запуск не требуется.';
  if(state==='cooldown')return 'Повторный замер ограничен: не чаще одного раза за 10 минут.';
  if(state==='timeout')return 'Диск не ответил вовремя. Замер остановлен по таймауту; новый не запускается до завершения текущего обращения.';
  if(state==='failed'||!r)return 'Не удалось прочитать метаданные диска. Файлы не изменены.';
  const sum=Object.values(r.buckets).reduce((n,x)=>n+x.bytes,0);
  const candidates=['uploads','expense_documents','restore_backups','maintenance_backups','reports']
    .reduce((n,k)=>n+r.buckets[k].bytes,0);
  return [
    'ХвостМаркет · инвентаризация /data',
    'Замер: '+new Date(r.at).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)'+(state==='cached'?' · сохранённый результат':''),
    ...(r.complete?[]:['Неполный замер: достигнут лимит, изменилось состояние хранилища или часть записей недоступна. Числа — только по прочитанным файлам.']),
    ...(r.stop==='storage_or_maintenance'?['Защитный допуск закрылся во время замера. /diskplan status — причина по сохранённым проверкам.']:[]),
    ...Object.entries(labels).map(([k,label])=>label+': '+mib(r.buckets[k].bytes)+' · '+r.buckets[k].files+' файлов'),
    '',
    'Сумма размеров прочитанных файлов: '+mib(sum)+'.',
    'Кандидаты на перенос / архивирование: '+mib(candidates)+'. Это не подтверждённый объём освобождения диска.',
    ...(r.archives?[
      'Архив отчётов: PDF '+mib(r.archives.reportsPdf.bytes)+' ('+r.archives.reportsPdf.files+'), Excel '+mib(r.archives.reportsExcel.bytes)+' ('+r.archives.reportsExcel.files+'), прочие '+mib(r.archives.reportsOther.bytes)+'.',
      'Копии перед восстановлением старше 30 дней по дате изменения: '+mib(r.archives.restoreOlder30d.bytes)+' · '+r.archives.restoreOlder30d.files+'.',
      'Копии перед обслуживанием старше 30 дней по дате изменения: '+mib(r.archives.maintenanceOlder30d.bytes)+' · '+r.archives.maintenanceOlder30d.files+'.',
      ...Object.entries(r.newestBackup||{}).map(([k,ms])=>labels[k]+': '+(ms===null?'не обнаружена':(r.complete?'последняя':'последняя обнаруженная')+' дата изменения '+new Date(ms).toLocaleDateString('ru-RU',{timeZone:'Asia/Krasnoyarsk'}))),
      'Возраст копии не подтверждает возможность восстановления или удаления. Архивы и документы — только в закрытое хранилище.',
    ]:[]),
    ...(r.publicMedia?[
      'Фото товаров в облачном манифесте: '+r.publicMedia.manifestFiles+' · '+mib(r.publicMedia.manifestBytes)+'.',
      'Локальные копии с совпадающими именем и размером: '+r.publicMedia.matchingLocalFiles+' · '+mib(r.publicMedia.matchingLocalBytes)+'.',
      'Несовпадение размера: '+r.publicMedia.localSizeMismatchFiles+'. '+(r.publicMedia.notSeenLocalFiles===null?
        'Неполный замер; отсутствие копий не подтверждено.':'Не найдено при полном замере: '+r.publicMedia.notSeenLocalFiles+'.'),
      'Это только метаданные: контрольные суммы и доставка фото не проверены, удалять файлы по этому замеру нельзя.',
    ]:['Манифест облачных фото не подтверждён; подготовку удаления не выполняем.']),
    ...(r.uploadKinds?[
      'Загрузки по имени файла (не проверка публикации):',
      ...Object.entries({reviewedProduct:'Товарные WebP — имя в манифесте',otherProduct:'Остальные товарные WebP',salonWebp:'Фото салонов WebP',salonOriginal:'Фото салонов JPG/PNG',temporary:'Временные имена загрузок',other:'Другие и вложенные файлы'}).map(([k,label])=>label+': '+mib(r.uploadKinds[k].bytes)+' · '+r.uploadKinds[k].files+'.'),
      'Неопубликованные фото, оригиналы с метаданными и неизвестные файлы в открытый бакет не копировать. Имя не подтверждает право на публикацию.',
    ]:[]),
    ...(r.otherUploads&&r.uploadKinds?.other?.files?[
      'Другие загрузки — только предполагаемый формат по расширению:',
      ...Object.entries(OTHER_UPLOAD_TYPES).filter(([k])=>r.otherUploads.types[k]?.files>0)
        .map(([k,label])=>label+': '+mib(r.otherUploads.types[k].bytes)+' · '+r.otherUploads.types[k].files+'.'),
      'Из них во вложенных каталогах: '+mib(r.otherUploads.nested.bytes)+' · '+r.otherUploads.nested.files+'.',
      'Содержимое, назначение и право на публикацию не проверены.',
    ]:[]),
    'Размеры логические, не фактические блоки диска. Записей проверено: '+r.visited+'. Пропущено: '+r.skipped+'; ошибок: '+r.errors+'.',
    'Ничего не удалено и не отправлено в облако. SQLite, её журналы и ожидающее восстановление не переносить.',
  ].join('\n');
}
function renderQrLoad({baseline,mp}){
  const labels={open:'QR-просмотры',checkout:'Начало оформления',payment_created:'Привязка платежа (сохраняем)'};
  const date=v=>new Date(v).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'});
  return ['ХвостМаркет · нагрузка QR',
    'С начала текущего процесса: '+date(baseline.since)+' — '+date(baseline.at)+' (Красноярск)',
    ...Object.entries(labels).map(([type,label])=>{
      const r=baseline.rows[type];
      return label+': '+r.requests+' запросов, '+r.inserted+' записано, '+r.duplicate+' дублей, '+r.invalid+' отклонено, '+r.failed+' ошибок, '+r.cutover+' пропущено по политике. Среднее / максимум: '+(r.avg_ms===null?'—':r.avg_ms+' / '+r.max_ms+' мс');
    }),
    'Метрика QR: '+(mp.active?(mp.available===false?'лимит пилота исчерпан':'ограниченный пилот'):mp.configured?'срок пилота истёк':'выключена')+
      '; попыток '+mp.attempted+'/'+mp.limit+', API принял '+mp.accepted+', не подтверждено '+mp.failed+'.',
    ...(mp.until?['Окончание пилота: '+date(mp.until)+' (Красноярск).']:[]),
    'Пропущено: занято '+(mp.skipped_busy||0)+', давление хранилища '+(mp.skipped_pressure||0)+
      ', лимит '+(mp.skipped_limit||0)+', недопустимое событие '+(mp.skipped_invalid||0)+'.',
    'Время включает ожидание общего писателя SQLite; это не замер CPU или времени диска. Счётчики сбрасываются при перезапуске.',
    'Новых проверок диска, запросов к Метрике и записей в SQLite не выполняли.'
  ].join('\n');
}
function readQrLoad(){
  return {baseline:require('./qr-load-baseline.cjs').baseline.snapshot(),
    mp:require('./qr-mp-shadow.cjs').shadow.snapshot()};
}
function allow(){return require('./site-health').canInspectPersistentStorage();}
function readInspectionStatus(){return require('./site-health').persistentStorageInspectionStatus();}
const runner=createInventoryRunner({allow,describeBlock:readInspectionStatus,scan:()=>inspectPersistentDisk(
  path.resolve(process.env.DATA_DIR||path.join(__dirname,'..','data')),{canContinue:allow})});
async function handleMaxOwnerDiskInventory(message,command,reply,{database,run=runner,status=readInspectionStatus,qrLoad=readQrLoad}={}){
  const identity=maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const text=/^\/diskplan$/i.test(command)?renderInventory(await run()):
    /^\/diskplan status$/i.test(command)?'ХвостМаркет · допуск к инвентаризации\n'+renderReadiness(status()):
      /^\/diskplan qr$/i.test(command)?renderQrLoad(qrLoad()):
      'Команды: /diskplan — замер, /diskplan status — причина допуска без замера, /diskplan qr — текущие счётчики QR.';
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return {ok:false,denied:true};
  await reply(identity.chatId,text);
  return {ok:true};
}
module.exports={handleMaxOwnerDiskInventory,renderInventory,renderReadiness,renderQrLoad};
