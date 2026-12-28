'use strict';
const {openLedger,poolState}=require('./partner-deposit-ledger');
const {preview,previewPerson,settlePerson}=require('./deposit-settlement-plan');
const {readUnpaidSummaries}=require('./payout-read-batches');
const fail=message=>Object.assign(new Error(message),{statusCode:400,publicMessage:true});
function pointId(value){if(typeof value!=='string'||!value.length||value.length>160)throw fail('Выберите точку');return value;}
function account(body){if(!['partner','owner'].includes(body.role)||!Number.isSafeInteger(body.recipient)||body.recipient<=0)throw fail('Выберите получателя');return [body.role,body.recipient,pointId(body.point)];}
function overview(db,body){
 const ledger=openLedger(db);
 const points=db.prepare('SELECT p.id,p.name,p.active,COALESCE(d.enabled,0) enabled FROM points p LEFT JOIN partner_deposit_points d ON d.point_id=p.id WHERE (p.active=1 AND COALESCE(p.is_hub,0)=0) OR d.enabled=1 OR EXISTS(SELECT 1 FROM partner_deposit_entries e WHERE e.point_id=p.id) ORDER BY p.name,p.id').all();
 if(!body.point)return {points};
 const point=pointId(body.point);
 if(!points.some(p=>p.id===point))throw fail('Точка не найдена');
 const accounts=[];
 for(const [role,table] of [['partner','partners'],['owner','salon_owners']]){
  const rows=db.prepare('SELECT id,full_name,active FROM '+table+' WHERE point_id=? ORDER BY full_name,id').all(point);
  const totals=readUnpaidSummaries(db,role,rows.map(r=>r.id));
  for(const row of rows)accounts.push({role,id:row.id,name:row.full_name,active:row.active,balance_kopecks:ledger.balance(point,role,row.id),pending_amount:totals.get(row.id).amount});
 }
 const history=db.prepare(`SELECT e.operation_id,e.role,e.account_id,e.amount_kopecks,e.created_at,v.reason,v.source_id,EXISTS(SELECT 1 FROM partner_deposit_entries r WHERE r.operation_id='reverse:'||substr(e.operation_id,8)) AS reversed FROM partner_deposit_entries e LEFT JOIN partner_deposit_voids v ON v.operation_id=e.operation_id WHERE e.point_id=? ORDER BY e.rowid DESC LIMIT 50`).all(point);
 // An older active offset must remain reversible even if newer operations
 // pushed it out of the recent history.
 const older=db.prepare("SELECT e.operation_id,e.role,e.account_id,e.amount_kopecks,e.created_at,0 reversed FROM partner_deposit_entries e WHERE e.point_id=? AND e.operation_id LIKE 'offset:%' AND NOT EXISTS(SELECT 1 FROM partner_deposit_entries r WHERE r.operation_id='reverse:'||substr(e.operation_id,8)) ORDER BY e.rowid DESC").all(point);
 const known=new Set(history.map(x=>x.operation_id));
 for(const x of older)if(!known.has(x.operation_id))history.push(x);
 const advances=require('./deposit-advance-voids').advances(db,point);
 const people=[],seen=new Set();
 for(const a of accounts){
  const pool=poolState(db,point,a.role,a.id),key=pool.link_id?'link:'+pool.link_id:a.role+':'+a.id;
  if(seen.has(key))continue;seen.add(key);
  const members=pool.members.map(m=>accounts.find(x=>x.role===m.role&&x.id===m.id));
  const complete=members.every(Boolean);
  people.push({...a,key,roles:pool.members,linked:!!pool.link_id,complete,balance_kopecks:pool.balance,pending_amount:members.filter(Boolean).reduce((n,m)=>n+m.pending_amount,0)});
 }
 return {points,accounts,people,history,advances,auto_recovery:require('./automatic-deposit-queue').summary(db,point),enabled:ledger.enabled(point),auto:db.prepare('SELECT enabled FROM partner_deposit_auto WHERE point_id=?').get(point)?.enabled===1};
}
function execute(db,body,adminId){
 body=body||{};
 const admin=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(adminId);
 if(!admin)throw Object.assign(new Error('Требуется суперадминистратор'),{statusCode:403,publicMessage:true});
 const tickets=require('./max-deposit-transfer-tickets');
 if(body.action==='overview')return {...overview(db,body),transfer:tickets.current(db,admin.id)};
 const ledger=openLedger(db);
 if(['transfer_prepare','transfer_commit','transfer_cancel','transfer_ack'].includes(body.action))return tickets.execute(db,ledger,body,admin.id);
 if(['void_preview','void_commit'].includes(body.action)){
  if(tickets.current(db,admin.id))throw fail('Сначала завершите предыдущую операцию с авансом.');
  return require('./deposit-advance-voids').execute(db,ledger,body,admin.id);
 }
 if(body.action==='auto_review_ack'){
  const point=pointId(body.point);
  if(body.confirmed!==true||!Number.isSafeInteger(body.order_id)||body.order_id<=0)throw fail('Подтвердите ручную сверку заказа');
  if(!require('./automatic-deposit-queue').acknowledge(db,point,body.order_id,admin.id))throw fail('Запись сверки не найдена или уже закрыта');
  return {ok:true};
 }
 if(body.action==='mode'){
  if(typeof body.enabled!=='boolean')throw fail('Укажите режим');
  const point=pointId(body.point);ledger.setEnabled(point,body.enabled);
  if(!body.enabled)db.prepare('UPDATE partner_deposit_auto SET enabled=0 WHERE point_id=?').run(point);
  return {ok:true};
 }
 if(body.action==='auto_mode'){
  const point=pointId(body.point);
  if(typeof body.enabled!=='boolean'||body.confirmed!==true||!ledger.enabled(point))throw fail('Сначала включите депозит точки и подтвердите автозачёт');
  db.prepare('INSERT INTO partner_deposit_auto(point_id,actor_id,enabled) VALUES(?,?,?) ON CONFLICT(point_id) DO UPDATE SET actor_id=excluded.actor_id,enabled=excluded.enabled').run(point,admin.id,Number(body.enabled));
  return {ok:true};
 }
 if(body.action==='link_person'){
  const point=pointId(body.point);
  if(body.confirmed!==true||!Number.isSafeInteger(body.partner_id)||body.partner_id<=0||!Number.isSafeInteger(body.owner_id)||body.owner_id<=0)throw fail('Подтвердите, что обе роли принадлежат одному человеку');
  return {ok:true,linked:ledger.linkPerson(point,body.partner_id,body.owner_id,admin.id)};
 }
 if(body.action==='person_preview'){const [role,id,point]=account(body);return previewPerson(db,point,role,id);}
 if(body.action==='person_settle'){
  const [role,id,point]=account(body);
  if(body.confirmed!==true||typeof body.token!=='string'||! /^[a-f0-9]{64}$/.test(body.token)||db!==require('./db'))throw fail('Подтвердите актуальный расчёт');
  return settlePerson(db,point,role,id,body.token,admin.id);
 }
 if(body.action==='credit'){
  if(tickets.current(db,admin.id))throw fail('Сначала завершите операцию в обновлённом центре расчётов.');
  const [role,recipient,point]=account(body);
  if(body.confirmed!==true||typeof body.transfer_id!=='string'||! /^[a-zA-Z0-9:_-]{1,80}$/.test(body.transfer_id)||!Number.isSafeInteger(body.kopecks)||body.kopecks<=0||body.kopecks>999999999)throw fail('Укажите подтверждённый перевод, сумму и его уникальный ID');
  return {ok:true,inserted:ledger.recordAdvance({operationId:'advance:'+body.transfer_id,point,role,recipient,kopecks:body.kopecks,actor:admin.id})};
 }
 if(body.action==='repayment'){
  if(tickets.current(db,admin.id))throw fail('Сначала завершите операцию в обновлённом центре расчётов.');
  const [role,recipient,point]=account(body);
  if(body.confirmed!==true||typeof body.transfer_id!=='string'||! /^[a-zA-Z0-9:_-]{1,80}$/.test(body.transfer_id)||!Number.isSafeInteger(body.kopecks)||body.kopecks<=0||body.kopecks>999999999)throw fail('Укажите подтверждённый возврат аванса, сумму и его уникальный ID');
  return {ok:true,inserted:ledger.recordRepayment({operationId:'repayment:'+body.transfer_id,point,role,recipient,kopecks:body.kopecks,actor:admin.id})};
 }
 if(body.action==='preview'){const [role,id,point]=account(body);return preview(db,role,id,point);}
 if(body.action==='settle'){
  const [role,id,point]=account(body);
  if(body.confirmed!==true||typeof body.token!=='string'||! /^[a-f0-9]{64}$/.test(body.token))throw fail('Сначала получите расчёт и подтвердите зачёт');
  if(db!==require('./db'))throw fail('Недоступная база расчётов');
  const payout=role==='partner'?require('./partner-payouts').settlePartnerDeposit(id,admin,point,body.token):require('./owner-payouts').settleOwnerDeposit(id,admin,point,body.token);
  return {ok:true,payout_id:payout.id,amount:payout.amount};
 }
 if(body.action==='reverse'){
  const [role,id,point]=account(body);
  if(body.confirmed!==true||!Number.isSafeInteger(body.payout_id)||body.payout_id<=0||!Number.isSafeInteger(body.expected_amount)||body.expected_amount<=0)throw fail('Подтвердите отмену зачёта');
  const entry=db.prepare('SELECT point_id,account_id FROM partner_deposit_entries WHERE operation_id=?').get('offset:'+role+':'+body.payout_id);
  if(!entry||entry.point_id!==point||entry.account_id!==id)throw fail('Зачёт не относится к выбранному получателю');
  return require('./payout-cancellations').cancelPayout(db,{role,payout_id:body.payout_id,expected_amount:body.expected_amount,reason:body.reason,confirm_not_transferred:true},admin.id,{depositReversal:true});
 }
 throw fail('Неизвестная операция');
}
module.exports={execute};
