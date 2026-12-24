'use strict';
// Isolated ledger. Explicit initialization only; not called by production yet.
const {allocate,reverse}=require('./advance-allocation');
function initialize(db){
 db.exec(`CREATE TABLE IF NOT EXISTS partner_advance_accounts (
 role TEXT NOT NULL CHECK(role IN ('partner','owner')), recipient_id INTEGER NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)), balance INTEGER NOT NULL DEFAULT 0 CHECK(balance>=0),
 PRIMARY KEY(role,recipient_id));
 CREATE TABLE IF NOT EXISTS partner_advance_events (
 operation_id TEXT PRIMARY KEY, role TEXT NOT NULL, recipient_id INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('enable','disable','fund','allocate','restore')),
 amount INTEGER NOT NULL CHECK(amount>=0), actor_id INTEGER, reference TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(role,recipient_id) REFERENCES partner_advance_accounts(role,recipient_id));
 CREATE TABLE IF NOT EXISTS partner_advance_allocations (
 role TEXT NOT NULL, order_id INTEGER NOT NULL, recipient_id INTEGER NOT NULL,
 commission INTEGER NOT NULL CHECK(commission>=0), covered INTEGER NOT NULL CHECK(covered>=0 AND covered<=commission),
 refunded INTEGER NOT NULL DEFAULT 0 CHECK(refunded>=0 AND refunded<=commission),
 PRIMARY KEY(role,order_id), FOREIGN KEY(role,recipient_id) REFERENCES partner_advance_accounts(role,recipient_id));
 CREATE TABLE IF NOT EXISTS partner_advance_rates (role TEXT NOT NULL, order_id INTEGER NOT NULL, rate REAL NOT NULL CHECK(rate>=0 AND rate<=1), PRIMARY KEY(role,order_id));
 CREATE INDEX IF NOT EXISTS partner_advance_events_account ON partner_advance_events(role,recipient_id,created_at);`);
}
function key(role,id){if(!['partner','owner'].includes(role)||!Number.isSafeInteger(id)||id<=0)throw Error('invalid_recipient');}
function state(db,role,id){key(role,id);return db.prepare('SELECT enabled,balance FROM partner_advance_accounts WHERE role=? AND recipient_id=?').get(role,id)||{enabled:0,balance:0};}
function adminOperation(db,{role,id,actor,operation,kind,amount=0,reference}){
 key(role,id);
 if(!Number.isSafeInteger(actor)||!Number.isSafeInteger(amount)||amount<0||!['enable','disable','fund'].includes(kind)||typeof operation!=='string'||!/^[-a-zA-Z0-9_]{16,100}$/.test(operation)||typeof reference!=='string'||!reference.trim()||reference.length>200|| (kind==='fund'?amount===0:amount!==0))throw Error('invalid_operation');
 db.exec('BEGIN IMMEDIATE');
 try{
  if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(actor))throw Error('forbidden');
  const table=role==='partner'?'partners':'salon_owners';
  if(!db.prepare('SELECT id FROM '+table+' WHERE id=?').get(id))throw Error('recipient_missing');
  const prior=db.prepare('SELECT * FROM partner_advance_events WHERE operation_id=?').get(operation);
  if(prior){
   if(prior.role!==role||prior.recipient_id!==id||prior.actor_id!==actor||prior.kind!==kind||prior.amount!==amount||prior.reference!==reference)throw Error('operation_conflict');
  }else{
   db.prepare('INSERT OR IGNORE INTO partner_advance_accounts(role,recipient_id) VALUES(?,?)').run(role,id);
   const current=state(db,role,id);
   if(kind==='fund'&&(!current.enabled||!Number.isSafeInteger(current.balance+amount)))throw Error('fund_not_allowed');
   db.prepare('UPDATE partner_advance_accounts SET enabled=?,balance=? WHERE role=? AND recipient_id=?').run(kind==='enable'?1:kind==='disable'?0:current.enabled,current.balance+amount,role,id);
   db.prepare('INSERT INTO partner_advance_events(operation_id,role,recipient_id,kind,amount,actor_id,reference) VALUES(?,?,?,?,?,?,?)').run(operation,role,id,kind,amount,actor,reference);
  }
  const result=state(db,role,id);db.exec('COMMIT');return result;
 }catch(e){try{db.exec('ROLLBACK');}catch(_){}throw e;}
}
// Caller owns the transaction and must verify paid status, historical rate,
// activation cutoff, recipient and existing payout claims before calling.
function allocateInTransaction(db,{role,id,orderId,commission}){
 key(role,id);
 if(!Number.isSafeInteger(orderId)||orderId<=0)throw Error('invalid_order');
 const prior=db.prepare('SELECT * FROM partner_advance_allocations WHERE role=? AND order_id=?').get(role,orderId);
 if(prior){
  if(prior.recipient_id!==id||prior.commission!==commission)throw Error('allocation_conflict');
  return {covered:prior.covered,payable:prior.commission-prior.covered};
 }
 const current=state(db,role,id);
 const result=allocate({enabled:current.enabled===1,balance:current.balance,commission});
 // Freeze even zero coverage so a later top-up cannot retroactively cover this order.
 db.prepare('INSERT OR IGNORE INTO partner_advance_accounts(role,recipient_id) VALUES(?,?)').run(role,id);
 db.prepare('INSERT INTO partner_advance_allocations(role,order_id,recipient_id,commission,covered) VALUES(?,?,?,?,?)').run(role,orderId,id,commission,result.covered);
 if(result.covered>0)db.prepare('UPDATE partner_advance_accounts SET balance=? WHERE role=? AND recipient_id=?').run(result.balance,role,id);
 if(result.covered>0)db.prepare("INSERT INTO partner_advance_events(operation_id,role,recipient_id,kind,amount,reference) VALUES(?,?,?,'allocate',?,?)").run('sale:'+role+':'+orderId,role,id,result.covered,String(orderId));
 return {covered:result.covered,payable:result.payable};
}
// Cumulative refund commission, calculated using the frozen original rate
// by the caller. Cash correction is returned, never recorded as a transfer.
function refundInTransaction(db,{role,orderId,refundedCommission}){
 if(!['partner','owner'].includes(role)||!Number.isSafeInteger(orderId)||orderId<=0)throw Error('invalid_order');
 const row=db.prepare('SELECT * FROM partner_advance_allocations WHERE role=? AND order_id=?').get(role,orderId);
 if(!row)throw Error('allocation_missing');
 const args={covered:row.covered,payable:row.commission-row.covered};
 const before=reverse({...args,refundedCommission:row.refunded});
 const after=reverse({...args,refundedCommission});
 if(refundedCommission<row.refunded)throw Error('refund_regression');
 const restore=after.restoreAdvance-before.restoreAdvance;
 const cashCorrection=after.cashCorrection-before.cashCorrection;
 if(refundedCommission!==row.refunded){
  const current=state(db,role,row.recipient_id);
  if(!Number.isSafeInteger(current.balance+restore))throw Error('balance_overflow');
  db.prepare('UPDATE partner_advance_allocations SET refunded=? WHERE role=? AND order_id=?').run(refundedCommission,role,orderId);
  if(restore){
   db.prepare('UPDATE partner_advance_accounts SET balance=? WHERE role=? AND recipient_id=?').run(current.balance+restore,role,row.recipient_id);
   db.prepare("INSERT INTO partner_advance_events(operation_id,role,recipient_id,kind,amount,reference) VALUES(?,?,?,'restore',?,?)").run('refund:'+role+':'+orderId+':'+refundedCommission,role,row.recipient_id,restore,String(orderId));
  }
 }
 return {restoreAdvance:restore,cashCorrection,cumulativeCashCorrection:after.cashCorrection};
}
module.exports={initialize,state,adminOperation,allocateInTransaction,refundInTransaction};
