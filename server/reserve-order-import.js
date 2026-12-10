'use strict';
// Exact-ID reconciliation: the reserve journal is an index, not proof of settlement.
// Re-fetch the live payment from YooKassa; never create or refund a payment here.
const {createHash}=require('node:crypto');
const {reconcilePayment,validateReconcileRange}=require('../scripts/reserve-event-journal.cjs');
const {assignDisplayNumber}=require('./order-display-number');
const {verifyRecoveryPayment}=require('./order-recovery');
function fail(message,statusCode=409){throw Object.assign(Error(message),{statusCode});}
function positiveId(raw){
  if(typeof raw!=='string'||!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(Number(raw)))fail('Некорректный ID товара или грумера');
  return Number(raw);
}
function noDuplicate(db,event){
  if(db.prepare('SELECT id FROM orders WHERE order_code=? OR yookassa_payment_id=?').get(event.order,event.paymentId)||
     db.prepare('SELECT id FROM order_recovery_log WHERE order_code=? OR payment_id=?').get(event.order,event.paymentId))
    fail('Заказ или платёж уже учтён');
}
function buildPreview(db,payment,paymentId){
  let validated;
  try{validated=reconcilePayment(payment,{shop:'1409606',order:payment?.metadata?.emergency_order,paymentId});}
  catch{fail('Платёж не соответствует действующей резервной продаже или требует отдельной сверки');}
  const {preview:event,fingerprint:providerFingerprint}=validated;
  noDuplicate(db,event);
  if(event.receiptRegistration==='canceled')fail('Чек отменён: требуется отдельная сверка');
  if(Date.parse(event.createdAt)>Date.now())fail('Некорректная дата продажи');
  const point=db.prepare('SELECT id,name,addr FROM points WHERE id=?').get(event.pointId);
  if(!point)fail('Исходная точка отсутствует в базе');
  const partnerId=event.partnerId===null?null:positiveId(event.partnerId);
  const partner=partnerId===null?null:db.prepare('SELECT id,full_name,point_id,commission_rate FROM partners WHERE id=?').get(partnerId);
  if(partnerId!==null&&(!partner||partner.point_id!==point.id))fail('Исходный грумер не связан с точкой: требуется сверка');
  if(partnerId!==null&&!['selected','auto','auto_single','auto_owner_link','auto_owner_phone'].includes(event.advisorSource))fail('Неизвестный источник выбора грумера');
  // Older reserve payments may not identify an advisor. Preserve that fact;
  // never infer a recipient from the current roster or pay someone by default.
  const attributionNeedsReview=partnerId===null&&!['self','none'].includes(event.advisorSource);
  const items=event.items.map(([rawId,qty,cents])=>{
    const id=positiveId(rawId);
    // Primary-store monetary columns are whole rubles. Do not silently round.
    if(cents%100!==0)fail('Цена с копейками требует отдельной сверки');
    const v=db.prepare('SELECT v.id,v.weight,p.name FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=?').get(id);
    if(!v)fail('Исходная фасовка отсутствует в базе');
    const stock=db.prepare('SELECT qty FROM stock WHERE point_id=? AND variant_id=?').get(point.id,id);
    return {variant_id:id,name:v.name,weight:v.weight,qty,price:cents/100,stock:stock?.qty??0};
  });
  const total=Number(event.amount);
  if(!Number.isSafeInteger(total)||items.reduce((s,i)=>s+i.price*i.qty,0)!==total)fail('Сумма не совпадает с составом продажи');
  const preview={payment_id:event.paymentId,order_code:event.order,created_at:event.createdAt,receipt_registration:event.receiptRegistration,
    point,partner,advisor_source:event.advisorSource,attribution_needs_review:attributionNeedsReview,catalog_version:event.catalogVersion,total,items,
    stock_sufficient:items.every(i=>i.stock>=i.qty),provider_fingerprint:providerFingerprint};
  return {...preview,fingerprint:createHash('sha256').update(JSON.stringify(preview)).digest('hex')};
}
async function previewReserveImport(db,gateway,paymentId){
  if(typeof paymentId!=='string')fail('Укажите ID платежа',400);
  const p=await verifyRecoveryPayment(db,gateway,paymentId);
  return {...buildPreview(db,p,paymentId),read_only:true};
}
const MAX_BATCH=5;
const PAYMENT_ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function activeAdmin(db,admin){
  if(!admin||!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(admin.id))fail('Доступ отключён',403);
}
function exactIds(ids){
  if(!Array.isArray(ids)||ids.length<1||ids.length>MAX_BATCH||ids.some(id=>typeof id!=='string'||!PAYMENT_ID.test(id))||new Set(ids.map(id=>id.toLowerCase())).size!==ids.length)
    fail('Выберите от 1 до 5 разных платежей',400);
  return ids;
}
async function discoverReserveOrders(db,gateway,body){
  if(!body||Object.keys(body).sort().join(',')!=='from,to')fail('Укажите период до 24 часов',400);
  try{validateReconcileRange(body.from,body.to);}catch{fail('Укажите завершённый период до 24 часов в UTC',400);}
  if(Date.parse(body.to)>Date.now())fail('Укажите завершённый период',400);
  if(!gateway.isConfigured()||typeof gateway.listReservePaymentCandidates!=='function')fail('ЮKassa не настроена',503);
  let rows;
  try{rows=await gateway.listReservePaymentCandidates(body);}
  catch(e){if(e?.message==='range_too_large')fail('Слишком много платежей: сократите период',400);fail('Не удалось полностью проверить период в ЮKassa',502);}
  if(!Array.isArray(rows)||rows.length>20)fail('Неполный ответ ЮKassa',502);
  const orders=db.prepare('SELECT order_code,yookassa_payment_id,status FROM orders WHERE order_code=? OR yookassa_payment_id=?');
  const logs=db.prepare('SELECT order_code,payment_id FROM order_recovery_log WHERE order_code=? OR payment_id=?');
  const results=rows.map(row=>{
    if(!row||typeof row.paymentId!=='string'||typeof row.eligible!=='boolean'||(row.order!==null&&typeof row.order!=='string'))fail('Некорректный ответ сверки',502);
    const os=orders.all(row.order,row.paymentId),ls=logs.all(row.order,row.paymentId);
    const exact=os.length===1&&os[0].order_code===row.order&&os[0].yookassa_payment_id===row.paymentId&&os[0].status==='paid'&&ls.every(l=>l.order_code===row.order&&l.payment_id===row.paymentId);
    const state=!row.eligible||row.receiptRegistration==='canceled'?'review_required':exact?'already_imported':os.length||ls.length?'conflict':'candidate';
    return {paymentId:row.paymentId,order:row.order,createdAt:row.createdAt,amount:row.amount??null,pointId:row.pointId??null,partnerId:row.partnerId??null,receiptRegistration:row.receiptRegistration??null,reason:row.reason??null,state};
  });
  return {read_only:true,from:body.from,to:body.to,rows:results};
}
async function previewReserveOrders(db,gateway,ids){
  exactIds(ids);
  const payments=await Promise.all(ids.map(id=>verifyRecoveryPayment(db,gateway,id)));
  const previews=payments.map((p,i)=>({...buildPreview(db,p,ids[i]),read_only:true}));
  if(new Set(previews.map(p=>p.order_code)).size!==previews.length)fail('Несколько платежей одного заказа требуют отдельной сверки');
  return previews;
}
function validateImport(body){
  if(!body||!['commission_percent,fingerprint,inventory_mode,payment_id','commission_percent,confirm_unattributed,fingerprint,inventory_mode,payment_id'].includes(Object.keys(body).sort().join(','))||
     (Object.hasOwn(body,'confirm_unattributed')&&typeof body.confirm_unattributed!=='boolean')||
     typeof body.payment_id!=='string'||typeof body.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(body.fingerprint)||
     !['deduct','already_accounted'].includes(body.inventory_mode)||
     typeof body.commission_percent!=='number'||!Number.isFinite(body.commission_percent)||body.commission_percent<0||body.commission_percent>100)
    fail('Подтвердите ID, отпечаток, историческую ставку и режим остатков',400);
}
function validateDecision(p,body){
    if(p.fingerprint!==body.fingerprint)fail('Данные изменились: повторите предварительную проверку');
    if(!p.partner&&body.commission_percent!==0)fail('Без грумера комиссия равна нулю',400);
    if(p.attribution_needs_review&&body.confirm_unattributed!==true)fail('Подтвердите импорт без назначения грумера',400);
    if(!p.attribution_needs_review&&body.confirm_unattributed===true)fail('Подтверждение отсутствующей атрибуции неприменимо',400);
    if(body.inventory_mode==='deduct'&&!p.stock_sufficient)fail('Недостаточно остатков: сначала проведите сверку');
}
function writeImport(db,p,body,admin){
    const createdAt=p.created_at.slice(0,19).replace('T',' ');
    // No phone was collected by reserve checkout. No fictional customer or loyalty balance.
    // Normal commission reports read paid orders. Other bonuses require separate review.
    const reason='Импорт подтверждённой резервной продажи'+(p.attribution_needs_review?' — грумер не установлен, комиссия не назначена':'');
    const result=db.prepare("INSERT INTO orders "+
      "(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,partner_name,"+
      "subtotal,discount,total,payment_method,commission_rate,is_partner_self_order,bones_used,"+
      "status,reservation_status,inventory_source_type,inventory_source_id,yookassa_payment_id,created_at,comment) "+
      "VALUES (?,?,'',?,?,?,?,?,0,?,'yookassa',?,0,0,'paid','consumed','point',?,?,?,?)")
      .run(p.order_code,'Резервная покупка',p.point.name+(p.point.addr?' — '+p.point.addr:''),p.point.id,p.partner?.id??null,
        p.partner?.full_name??null,p.total,p.total,body.commission_percent/100,p.point.id,p.payment_id,createdAt,reason);
    const id=Number(result.lastInsertRowid),display_number=assignDisplayNumber(db,id);
    for(const i of p.items){
      db.prepare('INSERT INTO order_items (order_id,variant_id,name,weight,price,qty) VALUES (?,?,?,?,?,?)')
        .run(id,i.variant_id,i.name,i.weight,i.price,i.qty);
      if(body.inventory_mode==='deduct'&&db.prepare('UPDATE stock SET qty=qty-? WHERE point_id=? AND variant_id=? AND qty>=?')
        .run(i.qty,p.point.id,i.variant_id,i.qty).changes!==1)fail('Остаток изменился: импорт отменён');
    }
    db.prepare('INSERT INTO order_recovery_log (order_id,order_code,payment_id,admin_id,admin_login,reason,snapshot) VALUES (?,?,?,?,?,?,?)')
      .run(id,p.order_code,p.payment_id,admin.id,admin.login||null,reason,JSON.stringify({source:'reserve',preview:p,inventory_mode:body.inventory_mode,commission_percent:body.commission_percent,confirmed_unattributed:body.confirm_unattributed===true}));
    return {id,display_number,order_code:p.order_code,payment_id:p.payment_id,total:p.total,created_at:createdAt,inventory_mode:body.inventory_mode};
}
async function importReserveOrders(db,gateway,bodies,admin){
  if(!Array.isArray(bodies)||bodies.length<1||bodies.length>MAX_BATCH)fail('Выберите от 1 до 5 продаж',400);
  for(const body of bodies)validateImport(body);
  const ids=exactIds(bodies.map(b=>b.payment_id));
  activeAdmin(db,admin);
  const payments=await Promise.all(ids.map(id=>verifyRecoveryPayment(db,gateway,id)));
  db.exec('BEGIN IMMEDIATE');
  try{
    activeAdmin(db,admin);
    const previews=payments.map((p,i)=>buildPreview(db,p,ids[i]));
    if(new Set(previews.map(p=>p.order_code)).size!==previews.length)fail('Несколько платежей одного заказа требуют отдельной сверки');
    // All fingerprints are checked against the same starting snapshot.
    // Conditional stock updates also guard aggregate deductions.
    previews.forEach((p,i)=>validateDecision(p,bodies[i]));
    const results=previews.map((p,i)=>writeImport(db,p,bodies[i],admin));
    db.exec('COMMIT');
    return results;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
async function importReserveOrder(db,gateway,body,admin){
  return (await importReserveOrders(db,gateway,[body],admin))[0];
}
module.exports={previewReserveImport,importReserveOrder,buildPreview,discoverReserveOrders,previewReserveOrders,importReserveOrders,MAX_BATCH};
