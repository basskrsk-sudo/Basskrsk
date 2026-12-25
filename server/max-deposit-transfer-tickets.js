'use strict';
// A durable, per-superadmin ticket. The server generates the operation ID.
// The ledger entry and recorded receipt are committed in the same SQLite
// transaction. Lost responses, reloads and simultaneous retries cannot add
// a second entry for the same ticket.
const {randomBytes}=require('node:crypto');
const fail=(message,statusCode=409)=>Object.assign(new Error(message),{statusCode,publicMessage:true});
function init(db){
 db.exec("CREATE TABLE IF NOT EXISTS max_deposit_transfer_tickets (token TEXT PRIMARY KEY,admin_id INTEGER NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('credit','repayment')),point_id TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('partner','owner')),account_id INTEGER NOT NULL,kopecks INTEGER NOT NULL CHECK(kopecks>0),state TEXT NOT NULL CHECK(state IN ('pending','recorded','acknowledged','cancelled')),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,recorded_at TEXT,closed_at TEXT);"+
 "CREATE UNIQUE INDEX IF NOT EXISTS max_deposit_transfer_open_idx ON max_deposit_transfer_tickets(admin_id) WHERE state IN ('pending','recorded');");
}
function atomic(db,fn){
 db.exec('BEGIN IMMEDIATE');
 try{const result=fn();db.exec('COMMIT');return result;}
 catch(e){db.exec('ROLLBACK');throw e;}
}
function active(db,adminId){
 init(db);
 return db.prepare("SELECT * FROM max_deposit_transfer_tickets WHERE admin_id=? AND state IN ('pending','recorded')").get(adminId)||null;
}
function profile(db,t){
 const table=t.role==='partner'?'partners':'salon_owners';
 return db.prepare('SELECT full_name,point_id FROM '+table+' WHERE id=?').get(t.account_id);
}
function view(db,t){
 if(!t)return null;
 return {token:t.token,kind:t.kind,point:t.point_id,role:t.role,recipient:t.account_id,kopecks:t.kopecks,state:t.state,
  name:profile(db,t)?.full_name||('Получатель #'+t.account_id),
  point_name:db.prepare('SELECT name FROM points WHERE id=?').get(t.point_id)?.name||t.point_id,created_at:t.created_at,recorded_at:t.recorded_at};
}
function current(db,adminId){return view(db,active(db,adminId));}
function validate(db,ledger,t){
 if(profile(db,t)?.point_id!==t.point_id)throw fail('Получатель больше не относится к выбранной точке. Проверьте данные.');
 if(t.kind==='credit'&&!ledger.enabled(t.point_id))throw fail('Депозитный режим выключен.');
 if(t.kind==='repayment'&&ledger.balance(t.point_id,t.role,t.account_id)<t.kopecks)throw fail('Возврат превышает остаток аванса.');
}
function execute(db,ledger,body,adminId){
 init(db);
 if(body.action==='transfer_prepare'){
  if(body.confirmed!==true||!['credit','repayment'].includes(body.kind)||!['partner','owner'].includes(body.role)||!Number.isSafeInteger(body.recipient)||body.recipient<=0||typeof body.point!=='string'||!body.point.length||body.point.length>160||!Number.isSafeInteger(body.kopecks)||body.kopecks<=0||body.kopecks>999999999)throw fail('Подтвердите фактическую операцию и корректную сумму.',400);
  const t={kind:body.kind,point_id:body.point,role:body.role,account_id:body.recipient,kopecks:body.kopecks};
  return atomic(db,()=>{
   const old=active(db,adminId);
   if(old){
    if(Object.keys(t).every(k=>old[k]===t[k]))return {transfer:view(db,old)};
    throw fail('Сначала завершите предыдущую операцию. Обновите данные.');
   }
   validate(db,ledger,t);
   const token=randomBytes(16).toString('hex');
   db.prepare("INSERT INTO max_deposit_transfer_tickets(token,admin_id,kind,point_id,role,account_id,kopecks,state) VALUES(?,?,?,?,?,?,?,'pending')").run(token,adminId,t.kind,t.point_id,t.role,t.account_id,t.kopecks);
   return {transfer:current(db,adminId)};
  });
 }
 if(typeof body.token!=='string'||!/^[a-f0-9]{32}$/.test(body.token))throw fail('Операция не найдена. Обновите данные.',400);
 return atomic(db,()=>{
  const t=db.prepare('SELECT * FROM max_deposit_transfer_tickets WHERE token=? AND admin_id=?').get(body.token,adminId);
  if(!t)throw fail('Операция не найдена.',404);
  if(body.action==='transfer_commit'){
   if(body.confirmed!==true)throw fail('Требуется подтверждение фактической операции.',400);
   if(t.state==='cancelled')throw fail('Операция отменена.');
   if(t.state==='recorded'||t.state==='acknowledged')return {ok:true,already:true,transfer:view(db,t)};
   validate(db,ledger,t);
   const kind=t.kind==='credit'?'advance':'repayment';
   const args={operationId:kind+':auto-'+t.token,point:t.point_id,role:t.role,recipient:t.account_id,kopecks:t.kopecks,actor:adminId};
   const inserted=t.kind==='credit'?ledger.recordAdvance(args,{inTransaction:true}):ledger.recordRepayment(args,{inTransaction:true});
   db.prepare("UPDATE max_deposit_transfer_tickets SET state='recorded',recorded_at=CURRENT_TIMESTAMP WHERE token=?").run(t.token);
   return {ok:true,already:!inserted,transfer:current(db,adminId)};
  }
  if(body.action==='transfer_cancel'){
   if(body.confirmed!==true)throw fail('Подтвердите отмену незаписанной операции.',400);
   if(t.state==='recorded'||t.state==='acknowledged')throw fail('Операция уже записана. Отмена черновика невозможна.');
   if(t.state==='pending')db.prepare("UPDATE max_deposit_transfer_tickets SET state='cancelled',closed_at=CURRENT_TIMESTAMP WHERE token=?").run(t.token);
   return {ok:true,transfer:current(db,adminId)};
  }
  if(body.action==='transfer_ack'){
   if(t.state!=='recorded'&&t.state!=='acknowledged')throw fail('Операция ещё не записана.');
   if(t.state==='recorded')db.prepare("UPDATE max_deposit_transfer_tickets SET state='acknowledged',closed_at=CURRENT_TIMESTAMP WHERE token=?").run(t.token);
   return {ok:true,transfer:current(db,adminId)};
  }
  throw fail('Неизвестная операция.',400);
 });
}
module.exports={execute,current};
