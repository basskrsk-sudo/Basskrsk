'use strict';
// On-demand aggregate audit. No background scan, schema change, personal
// data export or access to the primary SQLite connection for statistics.
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const {waitForWorkerResult}=require('./worker-result-lifecycle');
const {maxOwnerReadAccess}=require('./report-access');
const {NET_PAID_REVENUE_SQL}=require('./net-paid-revenue');
const RECENT="datetime('now','-30 days')";
function query(database){
  const read=sql=>Object.fromEntries(Object.entries(database.prepare(sql).get()).map(([k,v])=>{
    if(!Number.isSafeInteger(v)||v<0)throw Error('invalid aggregate');
    return [k,v];
  }));
  const count=(table,where='1=1')=>"(SELECT COUNT(*) FROM "+table+" WHERE "+where+")";
  const sum=(table,column,where='1=1')=>"(SELECT COALESCE(SUM("+column+"),0) FROM "+table+" WHERE "+where+")";
  const delivery="(fulfillment_type='home_delivery' OR needs_delivery=1)";
  const paid="status='paid'";
  const pending="status NOT IN ('paid','failed','cancelled','canceled')";
  const recent="created_at>="+RECENT;
  const measures={
    orders:read("SELECT "+count('orders',paid)+" AS allPaid, "+
      count('orders',paid+" AND "+recent)+" AS recentPaid, "+
      count('orders',delivery)+" AS deliveryAll, "+
      count('orders',delivery+" AND "+paid)+" AS deliveryPaid, "+
      count('orders',delivery+" AND "+paid+" AND "+recent)+" AS deliveryRecent, "+
      count('orders',delivery+" AND "+pending)+" AS deliveryPending, "+
      count('orders',"inventory_source_type='warehouse' AND (reservation_status='active' OR "+pending+")")+" AS warehousePending, "+
      sum('orders',NET_PAID_REVENUE_SQL,delivery+" AND "+paid)+" AS deliveryNet"),
    warehouse:read("SELECT "+count('warehouse_stock','qty>0')+" AS positiveRows, "+
      sum('warehouse_stock','qty','qty>0')+" AS units, "+
      count('warehouse_stock','qty<0')+" AS negativeRows, "+
      count('warehouse_keepers','active=1')+" AS keepers, "+
      count('warehouse_keepers')+" AS keeperHistory, "+
      count('stock_movements',"status='pending'")+" AS pendingMovements, "+
      count('restock_requests',"status='pending'")+" AS pendingLegacyRequests, "+
      count('warehouse_receipts',"received_at>="+RECENT)+" AS recentReceipts, "+
      count('gift_stock_transfers',"delivered_at>="+RECENT)+" AS recentGiftTransfers, "+
      sum('warehouse_stock','qty',"qty>0 AND variant_id IN (SELECT variant_id FROM gift_campaigns)")+" AS giftUnits"),
    gifts:read("SELECT "+count('gift_campaigns','active=1')+" AS activeCampaigns, "+
      count('gift_codes')+" AS issued, "+
      count('gift_codes','redeemed_at IS NOT NULL')+" AS redeemed, "+
      count('gift_codes',"redeemed_at>="+RECENT)+" AS recentRedeemed, "+
      count('gift_codes gc',"gc.redeemed_at IS NULL AND gc.revoked_at IS NULL AND EXISTS (SELECT 1 FROM gift_batches b WHERE b.id=gc.batch_id AND b.ends_on>=date('now','+7 hours'))")+" AS outstanding"),
    loyalty:read("SELECT "+count('customers','bones_balance>0')+" AS positiveCustomers, "+
      sum('customers','bones_balance','bones_balance>0')+" AS balance, "+
      count('bone_transactions',"type='spend' AND amount<0")+" AS spent, "+
      count('bone_transactions',"type='spend' AND amount<0 AND "+recent)+" AS recentSpent, "+
      sum('bone_transactions','-amount',"type='spend' AND amount<0")+" AS spentAmount, "+
      count('bone_transactions',"type='winback' AND amount>0")+" AS winbackRewards, "+
      count('bone_transactions',"type='winback' AND amount>0 AND "+recent)+" AS recentWinback, "+
      count('customers','winback_sent_at IS NOT NULL')+" AS currentWinbackMarkers"),
    customers:read("SELECT "+count('customers')+" AS allCustomers, "+
      count('customers',["pet_name","pet_birthday","pet_breed","pet_size","pet_notes"].map(c=>"TRIM(COALESCE("+c+",''))<>''").join(' OR '))+" AS petProfiles, "+
      count('customers',"TRIM(COALESCE(pet_birthday,''))<>''")+" AS petBirthdays"),
    tasks:read("SELECT "+count('meeting_tasks')+" AS total, "+
      count('meeting_tasks',"status NOT IN ('done','cancelled','canceled')")+" AS open, "+
      count('meeting_tasks',"updated_at>="+RECENT)+" AS recentUpdated"),
  };
  return measures;
}
if(!isMainThread&&workerData?.kind==='feature-usage-audit'){
  let db,result;
  try{
    if(typeof workerData.source!=='string'||!workerData.source)throw Error('missing source');
    const {DatabaseSync}=require('node:sqlite');
    db=new DatabaseSync(workerData.source,{readOnly:true});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
    result={ok:true,report:query(db)};
    db.exec('COMMIT');
  }catch{result={ok:false};}
  finally{try{db?.close();}catch{result={ok:false};}}
  parentPort.postMessage(result);
}
function readUsage(source,{WorkerClass=Worker,timeoutMs=8000}={}){
  if(typeof source!=='string'||!source)return Promise.reject(Error('missing source'));
  let worker;
  try{
    worker=new WorkerClass(__filename,{workerData:{kind:'feature-usage-audit',source},resourceLimits:{maxOldGenerationSizeMb:32}});
  }catch(error){return Promise.reject(error);}
  return waitForWorkerResult(worker,{
    timeoutMs,
    decode(message){
      const r=message?.report;
      if(message?.ok!==true||!r||!['orders','warehouse','gifts','loyalty','customers','tasks'].every(k=>
        r[k]&&Object.values(r[k]).length>0&&Object.values(r[k]).every(v=>Number.isSafeInteger(v)&&v>=0)))throw Error('incomplete usage audit');
      return r;
    },
    timeoutError:()=>Error('usage audit timeout'),
    exitError:()=>Error('usage audit stopped'),
    errorMessage:()=>Error('usage audit failed'),
  });
}
function render(r){
  const o=r.orders,w=r.warehouse,g=r.gifts,l=r.loyalty,c=r.customers,t=r.tasks;
  const fmt=n=>n.toLocaleString('ru-RU');
  return [
    'ХвостМаркет · аудит использования функций',
    'За всё время / последние 30 суток. Только агрегаты SQLite; ни одной записи не изменено.',
    '',
    '🚚 Доставка: всего '+o.deliveryAll+'; оплачено '+o.deliveryPaid+' / '+o.deliveryRecent+'; незавершённых '+o.deliveryPending+'. Чистая оплаченная выручка '+fmt(o.deliveryNet)+' ₽. Всего оплаченных заказов сети '+o.allPaid+' / '+o.recentPaid+'.',
    '📦 Старый склад: '+w.positiveRows+' положительных позиций, '+w.units+' шт. (в т.ч. подарки '+w.giftUnits+' шт.); отрицательных позиций '+w.negativeRows+'. Активных кладовщиков '+w.keepers+' из '+w.keeperHistory+'. Незавершённых перемещений '+w.pendingMovements+', старых заявок '+w.pendingLegacyRequests+', заказов/резервов склада '+o.warehousePending+'. Приходов за 30 суток '+w.recentReceipts+', передач подарков '+w.recentGiftTransfers+'.',
    '🎁 Подарки: активных акций '+g.activeCampaigns+'; карточек выпущено '+g.issued+', получено '+g.redeemed+' / '+g.recentRedeemed+', неиспользованных неистёкших '+g.outstanding+' (включая будущие и отключённые акции).',
    '🦴 Косточки: списаний '+l.spent+' / '+l.recentSpent+', списано '+fmt(l.spentAmount)+'; положительные балансы у '+l.positiveCustomers+' клиентов на '+fmt(l.balance)+'.',
    '🔔 Win-back: начислений '+l.winbackRewards+' / '+l.recentWinback+', текущих отметок отправки '+l.currentWinbackMarkers+'. Это не доказательство доставки всех сообщений.',
    '🐕 Питомцы: заполнено '+c.petProfiles+' из '+c.allCustomers+' анкет, указано дней рождения '+c.petBirthdays+'.',
    '📋 Поручения: всего '+t.total+', открытых '+t.open+', обновлено за 30 суток '+t.recentUpdated+'. Канал работы (сайт/MAX/Telegram) по этим данным не различается.',
    '',
    'Нулевые показатели не подтверждают отсутствие посещений, внешних ссылок и незарегистрированных действий. Избранное в браузере здесь не измеряется. Историю и обязательства не удалять по одному замеру.',
    'С уважением, команда ХвостМаркет'
  ].join('\n');
}
function createHandler({
  readAccess=maxOwnerReadAccess(),
  identity=message=>readAccess.identify(message),
  authorized=(chatId,userId,who,message)=>readAccess.recheck(message,who),
  allow=()=>require('./site-health').canInspectPersistentStorage(),
  source=()=>require('./db').DB_PATH,read=readUsage,clock=Date.now,
}={}){
  let busy=false,last=null;
  return async(message,reply)=>{
    const who=await identity(message);
    if(!who)return {denied:true};
    const send=async text=>{
      if(!await authorized(who.chatId,who.userId,who,message))return {denied:true};
      await reply(who.chatId,text);return {ok:true};
    };
    if(busy)return send('Аудит уже выполняется. Повторный запуск не нужен.');
    if(last!==null&&clock()-last<60000)return send('Повторный аудит доступен не чаще одного раза в минуту.');
    if(!allow())return send('Аудит пока недоступен: защитный допуск SQLite /data закрыт. Проверьте /diskplan status. Новых замеров не запускали.');
    busy=true;last=clock();
    let result;
    try{result=await read(source());}
    catch{return send('Не удалось получить полный аудит SQLite. Нулевые значения не подставлены, ничего не изменено.');}
    finally{busy=false;}
    return send(render(result));
  };
}
const handle=createHandler();
module.exports={query,readUsage,render,createHandler,handle};
