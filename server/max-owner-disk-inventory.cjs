'use strict';
const path=require('node:path');
const {maxOwnerIdentity,mayReadMaxOwnerReport,maxOwnerReadAccess}=require('./report-access');
const {inspectPersistentDisk,createInventoryRunner,OTHER_UPLOAD_TYPES}=require('./persistent-disk-inventory.cjs');
const {auditUploadReferences,verifyReviewedMedia,LABELS:UPLOAD_REF_LABELS}=require('./persistent-disk-upload-references.cjs');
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
function renderUploadReferences({state,result:r,readiness}){
  if(state==='blocked')return 'Сопоставление загрузок пока недоступно.\n'+renderReadiness(readiness);
  if(state==='busy')return 'Замер уже выполняется.';
  if(state==='cooldown')return 'Повторный замер ограничен: не чаще одного раза за 10 минут.';
  if(state==='timeout')return 'Сопоставление остановлено по таймауту. Файлы не изменены.';
  if(state==='failed'||!r)return 'Не удалось подтвердить ссылки на загрузки. Файлы не изменены.';
  if(r.blocked)return 'Защитный допуск закрылся во время сопоставления. Файлы не изменены.';
  const sum=r.items.reduce((n,x)=>n+x.bytes,0),unknown=r.items.filter(x=>!Object.keys(x.refs).length);
  return [
    'ХвостМаркет · Назначение загрузок /data/uploads',
    ...(state==='cached'?['Сохранённый результат (без нового замера).']:[]),
    'Проверяем JPEG и WebP, отсутствующие по имени в двух исходных облачных манифестах. Только верхний уровень uploads.',
    'Кандидаты: '+r.items.length+' · '+mib(sum)+'.',
    'Поля: товарные карточки, галереи точек, старые страницы партнёров, фото отзывов и тексты новостей/описаний.',
    'Прочитано групп полей: '+r.tablesRead+' из '+r.tableLimit+'. Записей каталога файлов: '+r.visited+'.',
    ...(r.legacyGalleryFieldAbsent?['Старое поле массива галереи партнёра отсутствует в этой версии базы; проверено доступное основное фото.']:[]),
    ...(r.unavailableGroups?.length?['Недоступные группы: '+r.unavailableGroups.map(k=>({products:'товары',points:'точки',partners:'партнёры',product_reviews:'отзывы',guest_product_reviews:'гостевые отзывы',news:'новости'}[k]||'другая группа')).join(', ')+'.']:[]),
    ...(r.snapshotState?['Страховочная копия страниц: '+({checked:'проверена',absent:'не найдена',partial:'частично проверена',unconfirmed:'не подтверждена'}[r.snapshotState]||'не подтверждена')+'.']:[]),
    ...(r.complete?[]:['Неполный замер: достигнут лимит, часть записей недоступна или проверка поля не завершена.']),
    ...r.items.map((f,i)=>(i+1)+'. '+f.format+' · '+mib(f.bytes)+' — '+(Object.keys(f.refs).length?
      Object.entries(f.refs).map(([k,n])=>(UPLOAD_REF_LABELS[k]||'другая ссылка')+' ('+n+')').join('; '):
      'Назначение не установлено по проверенным полям.')),
    'Без найденных совпадений: '+unknown.length+' · '+mib(unknown.reduce((n,x)=>n+x.bytes,0))+'.',
    ...(r.duplicates?[
      'Контрольные суммы: проверено '+r.duplicates.checked+' из '+r.duplicates.eligible+' файлов с одинаковым точным размером; прочитано '+mib(r.duplicates.bytesRead)+'.',
      ...(r.duplicates.complete?[]:['Сверка неполная: защитный допуск, лимит, время или изменение файла.']),
      ...r.duplicates.groups.map(g=>'Совпадают байт в байт: '+g.indices.map(n=>'№'+n).join(', ')+' · каждый '+mib(g.bytesEach)+'. Различных inode: '+g.distinctInodes+'.'),
      ...(r.duplicates.groups.length?['Повторяющийся логический объём: '+mib(r.duplicates.redundantBytes)+'. Не равно освобождаемым блокам. Имена и ссылки могут использоваться независимо.']:['В проверенных группах полных совпадений нет.']),
    ]:[]),
    'Имена, ссылки, текст записей, контрольные суммы и содержимое фото не выводятся. Размер и расширение — метаданные.',
    'Отсутствие совпадений не доказывает, что файл не используется: внешние ссылки, другие поля, вложенные папки и другие резервные копии не исследованы.',
    'Удалять или публиковать файлы по этому замеру нельзя. Ничего не отправлено в облако.',
  ].join('\n');
}

function renderMediaVerification({state,result:r,readiness}){
 if(state==='blocked')return 'Сверка облачных фото пока недоступна.\n'+renderReadiness(readiness);
 if(state==='busy')return 'Замер уже выполняется.';
 if(state==='cooldown')return 'Повторный замер ограничен: не чаще одного раза за 10 минут.';
 if(state==='timeout')return 'Сверка остановлена по таймауту. Файлы не изменены.';
 if(state==='failed'||!r)return 'Не удалось прочитать проверенные манифесты и локальные файлы. Ничего не изменено.';
 return [
  'ХвостМаркет · сверка локальных фото с облачными манифестами',
  'Замер: '+new Date(r.at).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)'+(state==='cached'?' · сохранённый результат':''),
  ...Object.entries(r.groups).flatMap(([kind,g])=>[
   '',(kind==='products'?'Товары':'Салоны')+': '+g.expected+' · '+mib(g.expectedBytes)+'.',
   'Совпали SHA-256: '+g.matched+' · '+mib(g.matchedBytes)+'.',
   'Нет локального файла: '+g.missing+'. Отличаются размер или SHA-256: '+g.mismatched+'.',
   'Не подтверждены: '+g.unconfirmed+'. Не проверены: '+g.unchecked+'.'
  ]),
  'Прочитано: '+mib(r.bytesRead)+'.',
  ...(r.complete?['Сверка завершена.']:['Сверка неполная: '+(r.blocked?'закрыт защитный допуск':r.limited?'достигнут лимит времени или объёма':'часть файлов недоступна или изменялась')+'. При необходимости отдельно /diskplan media products или /diskplan media salons.']),
  'Только два ранее проверенных манифеста. Новые и неопубликованные фото не проверялись.',
  'Облачная доступность и возможность восстановления отдельно проверяются аудитом. Совпадение не разрешает удалять локальные резервные копии.',
  'Имена и контрольные суммы не выводятся. Нет запросов в облако, записей в SQLite, публикации или удаления.'
 ].join('\n');
}

function allow(){return require('./site-health').canInspectPersistentStorage();}
function readInspectionStatus(){return require('./site-health').persistentStorageInspectionStatus();}
const root=()=>path.resolve(process.env.DATA_DIR||path.join(__dirname,'..','data'));
let scanActive=false;
async function withScanSlot(job){
  if(scanActive)throw Error('Disk inventory busy');
  scanActive=true;
  try{return await job();}finally{scanActive=false;}
}
const canStart=()=>!scanActive&&allow();
const runner=createInventoryRunner({allow:canStart,describeBlock:readInspectionStatus,scan:()=>withScanSlot(()=>inspectPersistentDisk(root(),{canContinue:allow}))});
const refsRunner=createInventoryRunner({allow:canStart,describeBlock:readInspectionStatus,timeoutMs:5000,
 scan:()=>withScanSlot(()=>auditUploadReferences(root(),{source:path.resolve(require('./db').DB_PATH),allow}))});
const hashesRunner=createInventoryRunner({allow:canStart,describeBlock:readInspectionStatus,timeoutMs:8000,
 scan:()=>withScanSlot(()=>auditUploadReferences(root(),{source:path.resolve(require('./db').DB_PATH),allow,hash:true}))});
const mediaRunners=Object.fromEntries(['all','products','salons'].map(scope=>[scope,
 createInventoryRunner({allow:canStart,describeBlock:readInspectionStatus,timeoutMs:5000,
  scan:()=>withScanSlot(()=>verifyReviewedMedia(root(),{scope,allow}))})]));
const runMediaVerification=scope=>mediaRunners[scope]();
function renderCompaction(r){
 const reasons={blocked:'Защитный допуск закрыт; повторите после стабилизации.',
  key_pending:'Ожидаем штатного успешного бэкапа ключа восстановления SQLite. Новых ключей не требуется.',
  group_unconfirmed:'Свежая проверка не подтвердила ровно четыре одинаковых JPEG без найденных ссылок, с совместимыми правами и inode. Исходные имена сохранены.',
  conflict:'Архив или локальный файл отличается. Замена запрещена.',
  unconfirmed:'Не подтверждён результат операции или доступ к закрытому Яндексу. Не удаляйте локальные файлы.',
  absent:'Архив ещё не создан.',
  not_compacted:'Уплотнение не выполнено: файловая система не поддерживает операцию, изменились файлы или закрылась защита.',
  not_restored:'Восстановление не выполнено: изменились файлы, права или защитный допуск.',
  busy:'Уже выполняется замер или архивирование.',
  references_changed:'Не подтверждено отсутствие ссылок в известных полях и страховочной копии. Удаление остановлено.',
  recovery_unconfirmed:'Не подтверждено восстановление тестовой копии на реальной файловой системе. Исходники сохранены.',
  code_mismatch:'Код не соответствует проверенному архиву. Удаление запрещено.',
  not_removed:'Удаление не выполнено: изменилась локальная копия или защитный допуск.',
  partial:'Операция остановлена. Повторять можно только после проверки состояния; архив сохранён.'};
 const lines=['ХвостМаркет · закрытый архив четырёх одинаковых JPEG'];
 if(r.archiveVerified||r.state==='verified')lines.push('Зашифрованный архив восстановлен в памяти и проверен; анонимный доступ закрыт.');
 if(Number.isSafeInteger(r.bytes))lines.push('Архив: '+r.files+' имени, один исходный файл '+mib(r.bytes)+'.');
 if(Number.isSafeInteger(r.linked)){
  lines.push('Атомарно заменено физических копий: '+r.linked+'. Все исходные имена сохранены.',
    'Объём заменённых логических копий: '+mib(r.logicalSavedBytes)+'.');
  if(r.allocatedBefore!==null&&r.allocatedAfter!==null)lines.push('Блоки файлов по stat, до/после: '+mib(r.allocatedBefore)+' / '+mib(r.allocatedAfter)+'. Это не счётчик квоты Amvera.');
  lines.push('Доступные имена ссылаются на один inode; при записи на месте менялись бы все имена. Текущие загрузки публикуются заменой файла.');
 }
 if(Number.isSafeInteger(r.restored))lines.push('Восстановлено независимых файлов: '+r.restored+'. Изменившиеся файлы не перезаписываем.');
 if(r.state==='archived')lines.push('Локальные файлы не изменены. Архив привязан к четырём конкретным именам и содержимому.',
  'После проверки, что это ранее просмотренное фото «Тайга», для удаления именно этих четырёх копий: /diskplan archive remove '+r.code);
 if(Number.isSafeInteger(r.removed)){
  lines.push('Удалено архивных JPEG: '+r.removed+' из 4. Ранее отсутствовали: '+r.alreadyAbsent+'.',
    'Логический объём удалённых файлов: '+mib(r.logicalRemovedBytes)+'.');
  if(r.state==='removed'||r.state==='already_removed')lines.push('Все четыре архивных пути отсутствуют. Архив остаётся закрытым.');
  if(r.allocatedBefore!==null&&r.allocatedAfter!==null)lines.push('Блоки проверенных файлов до/после: '+mib(r.allocatedBefore)+' / '+mib(r.allocatedAfter)+'. Это не счётчик квоты Amvera.');
 }
 if(r.state==='already')lines.push('Повторная операция не требуется: текущее состояние уже соответствует запросу.');
 else if(reasons[r.state])lines.push(reasons[r.state]);
 lines.push('Только явные команды владельца. Архив остаётся закрытым. /diskplan compact verify — проверить архив; /diskplan compact restore — восстановить независимые копии.');
 return lines.join('\n');
}
async function runCompaction(action,authorize,code){
 if(scanActive)return {state:'busy'};
 if(!allow()||!authorize())return {state:'blocked'};
 return withScanSlot(()=>require('./persistent-disk-duplicate-archive.cjs').runDuplicateArchive(root(),{
  action,code,source:path.resolve(require('./db').DB_PATH),allow,authorize}));
}

async function runPreview(identity,authorize){
 if(scanActive)return {state:'busy'};
 if(!allow()||!authorize())return {state:'blocked'};
 return withScanSlot(()=>require('./max-owner-jpeg-preview.cjs').previewDuplicateJpeg(root(),{
  source:path.resolve(require('./db').DB_PATH),chatId:identity.chatId,allow,authorize}));
}
async function handleMaxOwnerDiskInventory(message,command,reply,{database,run=runner,runRefs=refsRunner,runHashes=hashesRunner,runMedia=runMediaVerification,compact=runCompaction,preview=runPreview,status=readInspectionStatus,readAccess=maxOwnerReadAccess(database)}={}){
  // Exact read-only allowlist. Archive, preview and restore retain their
  // existing synchronous checks before each sensitive operation.
  const readOnly=/^\/diskplan(?:\s+(?:status|qr|refs(?:\s+hash)?|media(?:\s+(?:products|salons))?))?$/i.test(command);
  const identity=readOnly?await readAccess.identify(message):maxOwnerIdentity(message,database);
  if(!identity)return {ok:false,denied:true};
  const authorize=()=>mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database);
  if(/^\/diskplan photo$/i.test(command)){
   const r=await preview(identity,authorize);
   if(!authorize())return {ok:false,denied:true};
   if(r.state==='sent')return {ok:true};
   const reasons={busy:'Уже выполняется замер или архивирование.',blocked:'Защитный допуск закрыт либо бот не настроен.',
    group_unconfirmed:'Не подтверждена прежняя группа из четырёх одинаковых JPEG. Файл не отправлен.',
    delivery_unconfirmed:'MAX не подтвердил доставку. Проверьте личный чат перед повтором.'};
   await reply(identity.chatId,reasons[r.state]||'Не удалось подтвердить просмотр фотографии. Файлы не изменены.');
   return {ok:false};
  }
  const action=/^\/diskplan compact(?:\s+(verify|restore))?$/i.exec(command);
  const archive=/^\/diskplan archive(?:\s+remove\s+([a-f0-9]{24}))?$/i.exec(command);
  const media=/^\/diskplan media(?:\s+(products|salons))?$/i.exec(command);
  const text=media?renderMediaVerification(await runMedia(media[1]?.toLowerCase()||'all')):
    archive?renderCompaction(await compact(archive[1]?'remove':'archive',authorize,archive[1]?.toLowerCase())):
    action?renderCompaction(await compact(action[1]?.toLowerCase()||'compact',authorize)):
    /^\/diskplan refs hash$/i.test(command)?renderUploadReferences(await runHashes()):
    /^\/diskplan refs$/i.test(command)?renderUploadReferences(await runRefs()):
    /^\/diskplan$/i.test(command)?renderInventory(await run()):
    /^\/diskplan status$/i.test(command)?'ХвостМаркет · допуск к инвентаризации\n'+renderReadiness(status()):
      /^\/diskplan qr$/i.test(command)?'QR-аналитика на Amvera отключена. Статистика — только в Яндекс Метрике.':
      'Команды: /diskplan — замер, /diskplan refs — назначение JPEG/WebP, /diskplan refs hash — сверка совпадающих размеров, /diskplan media — сверка SHA-256 известных облачных фото (только чтение), /diskplan archive — закрытый архив без изменения файлов, затем удаление по коду архива; /diskplan compact — уплотнение, /diskplan photo — получить один исходный JPEG в личный MAX, /diskplan status — причина допуска без замера.';
  if(readOnly?!(await readAccess.recheck(message,identity)):!authorize())return {ok:false,denied:true};
  await reply(identity.chatId,text);
  return {ok:true};
}
module.exports={handleMaxOwnerDiskInventory,renderInventory,renderReadiness,renderUploadReferences,renderMediaVerification,renderCompaction};
