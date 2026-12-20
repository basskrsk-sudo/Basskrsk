'use strict';
// On-demand integration pilot. This journal is NOT a real payout ledger.
// No checkout hooks, scheduled jobs, real wallets, commissions or balance writes.
const {randomUUID}=require('node:crypto');
const {netOrder,planCommission}=require('./commission-refunds');
const {createPilot,allowedChat}=require('./yookassa-payout-pilot');
const TABLE='sandbox_order_payouts';
const ROLES=['partner','owner'];
const LABEL={partner:'Грумер',owner:'Владелец салона'};
const MAX=10000;
const idPattern=/^po-[a-zA-Z0-9-]{10,80}$/;
const errorCode=e=>typeof e?.code==='string'&&/^[a-z0-9_]{1,100}$/.test(e.code)?e.code:'sandbox_error';
const ORDER_FIELDS='id,display_number,status,total,refund_status,refunded_amount,partner_id,point_id,commission_rate';
function selectOrder(db,selector,latest=false){
  if(!selector&&latest)return db.prepare('SELECT '+ORDER_FIELDS+
    " FROM orders WHERE status='paid' ORDER BY id DESC LIMIT 1").get();
  const raw=String(selector||'').trim();
  const match=raw.match(/^[ХX][МM]-(\d{1,12})$/iu);
  if(match){
    const id=Number(match[1]);
    if(!Number.isSafeInteger(id)||id<1)return null;
    return db.prepare('SELECT '+ORDER_FIELDS+' FROM orders WHERE display_number=?')
      .get('ХМ-'+String(id).padStart(5,'0'));
  }
  if(!/^[1-9]\d{0,14}$/.test(raw))return null;
  return db.prepare('SELECT '+ORDER_FIELDS+' FROM orders WHERE id=?').get(Number(raw));
}
const selectorFor=o=>o.display_number||String(o.id);
function planFor(db,order,{onlyOptedIn=false}={}){
  const sale=netOrder(order);
  const partner=order.partner_id==null?null:db.prepare(
    'SELECT id,active,commission_rate FROM partners WHERE id=?').get(order.partner_id);
  const owners=order.point_id?db.prepare(
    'SELECT id,active,commission_rate FROM salon_owners WHERE point_id=? AND active=1 ORDER BY id DESC LIMIT 2')
    .all(order.point_id):[];
  return {order,net:sale.total,roles:ROLES.map(role=>{
    const recipient=role==='partner'?partner:owners.length===1?owners[0]:null;
    const table=role==='partner'?'partner_payout_items':'owner_payout_items';
    const recorded=db.prepare('SELECT commission_amount FROM '+table+' WHERE order_id=?').get(order.id);
    const rate=role==='partner'?(order.commission_rate??recipient?.commission_rate):recipient?.commission_rate;
    const validRate=typeof rate==='number'&&Number.isFinite(rate)&&rate>=0&&rate<=1;
    const amount=validRate?netOrder({...order,commission_rate:rate}).commission_amount:0;
    const row={role,recipient_id:recipient?.id??null,rate:validRate?rate:null,amount,state:'eligible'};
    if(order.status!=='paid')row.state='not_paid';
    else if(recorded){row.state='already_paid';row.amount=Number(recorded.commission_amount);}
    else if(order.refund_status==='refunded'||Number(order.refunded_amount)>0)row.state='refund_review';
    else if(role==='owner'&&owners.length>1)row.state='multiple_owners';
    else if(!recipient||Number(recipient.active)!==1)row.state='no_active_recipient';
    else if(onlyOptedIn&&!require('./payout-mode-preferences').optedIn(db,role,recipient.id))row.state='accumulate';
    else if(!validRate)row.state='invalid_rate';
    else if(amount<1)row.state='zero';
    else if(!Number.isSafeInteger(amount)||amount>MAX)row.state='outside_pilot_limit';
    else {
      const plan=planCommission(db,role,recipient.id,[{...sale,commission_rate:rate,commission_amount:amount}]);
      // Do not simulate recovery of old debt or offsets one order at a time.
      // Those cases must be reconciled in the existing real payout flow.
      if(plan.review.length||plan.debt>0||plan.amount!==amount)row.state='refund_debt_review';
    }
    return row;
  })};
}
function tableExists(db){
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE);
}
function ensureJournal(db){
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    order_id INTEGER NOT NULL,role TEXT NOT NULL CHECK(role IN ('partner','owner')),
    recipient_id INTEGER NOT NULL,amount INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 10000),
    operation_id TEXT NOT NULL UNIQUE,gateway_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('submitting','pending','succeeded','canceled','unknown')),
    provider_id TEXT UNIQUE,reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(order_id,role))`);
}
function readJournal(db,id){
  return tableExists(db)?db.prepare('SELECT * FROM '+TABLE+' WHERE order_id=? ORDER BY role').all(id):[];
}
function claim(db,orderId,role,gatewayId,options){
  // No network request while holding the SQLite write lock.
  db.exec('BEGIN IMMEDIATE');
  try{
    const order=selectOrder(db,String(orderId));
    const current=order&&planFor(db,order,options).roles.find(r=>r.role===role);
    let result=null;
    if(current?.state==='eligible'){
      const op=randomUUID().replace(/-/g,'');
      const inserted=db.prepare('INSERT OR IGNORE INTO '+TABLE+
        " (order_id,role,recipient_id,amount,operation_id,gateway_id,state) VALUES(?,?,?,?,?,?,'submitting')")
        .run(orderId,role,current.recipient_id,current.amount,op,gatewayId);
      if(inserted.changes===1)result={order_id:orderId,role,recipient_id:current.recipient_id,
        amount:current.amount,operation_id:op,gateway_id:gatewayId,state:'submitting'};
    }
    db.exec('COMMIT');
    return result;
  }catch(e){try{db.exec('ROLLBACK');}catch(_){}throw e;}
}
function saveResult(db,row,result){
  if(!['pending','succeeded','canceled'].includes(result?.status)||!idPattern.test(String(result?.id||''))||
    (row.provider_id&&row.provider_id!==result.id))throw Error('invalid_sandbox_result');
  const reason=typeof result.reason==='string'&&/^[a-z_]{1,60}$/.test(result.reason)?result.reason:null;
  const changed=db.prepare('UPDATE '+TABLE+
    " SET state=?,provider_id=?,reason=?,updated_at=CURRENT_TIMESTAMP WHERE operation_id=? AND state IN ('submitting','unknown','pending') AND (provider_id IS NULL OR provider_id=?)")
    .run(result.status,result.id,reason,row.operation_id,result.id);
  if(changed.changes!==1)throw Error('sandbox_state_changed');
}
function markUnknown(db,row,e){
  db.prepare('UPDATE '+TABLE+
    " SET state='unknown',reason=?,updated_at=CURRENT_TIMESTAMP WHERE operation_id=? AND state='submitting'")
    .run(errorCode(e),row.operation_id);
}
function checkedGateway(pilot){
  const id=String(pilot.gatewayId||'');
  if(!/^\d{1,24}$/.test(id))throw Object.assign(Error('not_configured'),{code:'not_configured'});
  return id;
}
async function runOrderTest(db,order,pilot,options={}){
  if(options.onlyOptedIn&&!planFor(db,order,options).roles.some(r=>r.state==='eligible'&&!readJournal(db,order.id).some(x=>x.role===r.role)))return readJournal(db,order.id);
  await pilot.check(); // no journal creation or claims if credentials fail
  const gateway=checkedGateway(pilot);
  ensureJournal(db);
  for(const role of ROLES){
    if(readJournal(db,order.id).some(r=>r.role===role))continue;
    const row=claim(db,order.id,role,gateway,options);
    if(!row)continue;
    // The durable claim is committed BEFORE POST. On ambiguous failure or
    // restart, never create a second payout, even after idempotence expires.
    try{
      const result=await pilot.runOrder({amount:row.amount,operationId:row.operation_id});
      saveResult(db,row,result);
    }catch(e){
      try{markUnknown(db,row,e);}catch(_){/* submitting remains a durable barrier */}
    }
  }
  return readJournal(db,order.id);
}
async function refreshOrderTest(db,order,pilot,{role,providerId}={}){
  const rows=readJournal(db,order.id);
  const gateway=checkedGateway(pilot);
  const explicit=role!=null||providerId!=null;
  if(explicit&&(!ROLES.includes(role)||!idPattern.test(String(providerId||''))))
    throw Object.assign(Error('invalid_status_arguments'),{code:'invalid_status_arguments'});
  const selected=explicit?rows.filter(r=>r.role===role):rows;
  if(explicit&&!selected.length)throw Object.assign(Error('no_test_attempt'),{code:'no_test_attempt'});
  const warnings=[];
  for(const row of selected){
    if(row.gateway_id!==gateway){warnings.push(LABEL[row.role]+': другой тестовый шлюз');continue;}
    if(explicit&&row.provider_id&&row.provider_id!==providerId){
      warnings.push(LABEL[row.role]+': ID не совпадает с журналом');continue;
    }
    if(['succeeded','canceled'].includes(row.state))continue;
    const id=explicit?providerId:row.provider_id;
    if(!id)continue;
    try{
      const result=await pilot.orderStatus({amount:row.amount,operationId:row.operation_id,id});
      saveResult(db,row,result);
    }catch(e){warnings.push(LABEL[row.role]+': '+errorCode(e));}
  }
  return {rows:readJournal(db,order.id),warnings};
}
const REASONS={eligible:'готово к тесту',not_paid:'заказ не оплачен',already_paid:'уже учтено в реальных выплатах',
  refund_review:'возврат — ручная проверка',multiple_owners:'несколько активных владельцев — ручная проверка',
  no_active_recipient:'нет активного получателя',invalid_rate:'некорректная ставка',
  accumulate:'выбрано накопление — автотест не выполняется',zero:'сумма меньше 1 ₽',outside_pilot_limit:'выше лимита пилота',refund_debt_review:'есть корректировки по возвратам — ручная проверка'};
const STATES={succeeded:'успешно (succeeded)',canceled:'отменено (canceled)',pending:'в обработке (pending)',
  submitting:'результат не установлен',unknown:'результат не установлен'};
function format(plan,rows=[],warnings=[]){
  const code=selectorFor(plan.order);
  const lines=['🧪 ХвостМаркет — тест выплат по заказу '+code,
    'Выручка после возвратов: '+plan.net+' ₽',''];
  for(const role of plan.roles){
    const row=rows.find(r=>r.role===role.role);
    lines.push(LABEL[role.role]+': '+(role.rate==null?'':(role.rate*100).toLocaleString('ru-RU',{maximumFractionDigits:2})+'% · ')+
      role.amount+' ₽ — '+REASONS[role.state]);
    if(row){
      lines.push('  Тест: '+row.amount+' ₽ · '+STATES[row.state]+(row.provider_id?'\n  ID: '+row.provider_id:''));
      if(row.reason&&row.reason!=='unknown')lines.push('  Причина: '+row.reason);
      if(!row.provider_id)lines.push('  Операция: '+row.operation_id+'\n  Повторная отправка заблокирована. Сверьте операцию в тестовом шлюзе.');
    }
  }
  if(warnings.length)lines.push('',...warnings);
  if(!rows.length&&plan.roles.some(r=>r.state==='eligible'))
    lines.push('','Запуск: /payoutorder '+code);
  else if(rows.some(r=>!['succeeded','canceled'].includes(r.state)))
    lines.push('','Статус: /payoutorderstatus '+code,
      'Если ID неизвестен: найдите выплату в тестовом шлюзе по операции и укажите /payoutorderstatus '+code+' partner|owner po-ID.');
  lines.push('','Только официальный тестовый кошелёк. Реальные выплаты, задолженность и остатки не изменяются. Менеджер не участвует.');
  return lines.join('\n');
}
let busy=false;
async function handleOrderCommand({action,selector,role,providerId,chatId,senderId,chatType,isSuperAdmin,
  dbFactory=()=>require('./db'),pilotFactory=createPilot,onlyOptedIn=false}){
  if(!allowedChat({chatId,senderId,chatType,isSuperAdmin}))return {status:'forbidden'};
  if(!['preview','order','orderstatus'].includes(action))return {status:'forbidden'};
  if(busy)return {status:'busy',message:'Тест выплат уже выполняется.'};
  if((action!=='preview'&&!selector)||(action!=='orderstatus'&&(role||providerId))||
    (action==='orderstatus'&&((!role)!==(!providerId))))
    return {status:'help',message:'Формат: /payoutpreview [номер заказа], /payoutorder номер, /payoutorderstatus номер [partner|owner po-ID].'};
  busy=true;
  try{
    const db=dbFactory(),order=selectOrder(db,selector,action==='preview');
    if(!order)return {status:'not_found',message:'Заказ не найден. Укажите номер ХМ-00000 или числовой ID.'};
    const options={onlyOptedIn};
    const plan=planFor(db,order,options);
    if(action==='preview')return {status:'ok',message:format(plan,readJournal(db,order.id))};
    if(action==='order'){
      // Do not even connect to YooKassa if no new eligible role remains.
      const existing=readJournal(db,order.id);
      if(!plan.roles.some(r=>r.state==='eligible'&&!existing.some(x=>x.role===r.role)))
        return {status:'ok',message:format(plan,existing)};
      const rows=await runOrderTest(db,order,pilotFactory(),options);
      return {status:'ok',message:format(planFor(db,selectOrder(db,String(order.id))||order,options),rows)};
    }
    const existing=readJournal(db,order.id);
    if(!existing.length)return {status:'ok',message:format(plan,[])};
    const {rows,warnings}=await refreshOrderTest(db,order,pilotFactory(),{role,providerId});
    return {status:'ok',message:format(plan,rows,warnings)};
  }catch(e){
    return {status:'error',message:'⚠️ Тест по заказу не подтверждён: '+errorCode(e)+
      '. Реальные выплаты не выполнялись. Проверьте тестовый журнал через /payoutorderstatus.'};
  }finally{busy=false;}
}
module.exports={selectOrder,planFor,ensureJournal,readJournal,runOrderTest,refreshOrderTest,handleOrderCommand};
