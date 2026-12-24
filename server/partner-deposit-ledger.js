'use strict';
// Isolated advance ledger. No checkout or payout flags are modified here.
// Caller must authenticate a super administrator before invoking mutations.
function openLedger(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_deposit_points (
      point_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
    );
    CREATE TABLE IF NOT EXISTS partner_deposit_entries (
      operation_id TEXT PRIMARY KEY,
      point_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('partner','owner')),
      account_id INTEGER NOT NULL,
      amount_kopecks INTEGER NOT NULL CHECK(amount_kopecks <> 0),
      actor_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS partner_deposit_account_idx
      ON partner_deposit_entries(point_id,role,account_id);
    CREATE INDEX IF NOT EXISTS partner_deposit_recipient_idx ON partner_deposit_entries(role,account_id,point_id);
  `);
  const pointId=p=>{if(typeof p!=='string'||! /^[^\s\x00-\x1f\x7f]{1,160}$/u.test(p))throw new Error('Invalid point ID');return p;};
  const id=n=>{if(!Number.isSafeInteger(n)||n<=0)throw new Error('Invalid ID');return n;};
  function enabled(point){
    return db.prepare('SELECT enabled FROM partner_deposit_points WHERE point_id=?').get(pointId(point))?.enabled===1;
  }
  function setEnabled(point,value){
    if(typeof value!=='boolean')throw new Error('Invalid mode');
    if(!db.prepare('SELECT id FROM points WHERE id=?').get(pointId(point)))throw new Error('Unknown point');
    db.prepare('INSERT INTO partner_deposit_points(point_id,enabled) VALUES(?,?) ON CONFLICT(point_id) DO UPDATE SET enabled=excluded.enabled').run(point,Number(value));
  }
  function account(point,role,recipient){
    pointId(point);id(recipient);
    const table=role==='partner'?'partners':role==='owner'?'salon_owners':null;
    if(!table)throw new Error('Invalid role');
    if(!db.prepare('SELECT id FROM '+table+' WHERE id=? AND point_id=?').get(recipient,point))throw new Error('Account not in point');
  }
  function balance(point,role,recipient){
    account(point,role,recipient);
    return db.prepare('SELECT COALESCE(SUM(amount_kopecks),0) AS balance FROM partner_deposit_entries WHERE point_id=? AND role=? AND account_id=?').get(point,role,recipient).balance;
  }
  // Record only confirmed advances. Offset integration must be atomic with
  // the existing payout bookkeeping; it is deliberately not exposed here.
  function recordAdvance({operationId,point,role,recipient,kopecks,actor}){
    if(typeof operationId!=='string'||! /^[a-zA-Z0-9:_-]{1,128}$/.test(operationId))throw new Error('Invalid operation');
    id(kopecks);id(actor);
    db.exec('BEGIN IMMEDIATE');
    try{
      const old=db.prepare('SELECT * FROM partner_deposit_entries WHERE operation_id=?').get(operationId);
      if(old){
        if(old.point_id!==point||old.role!==role||old.account_id!==recipient||old.amount_kopecks!==kopecks||old.actor_id!==actor)throw new Error('Operation conflict');
        db.exec('COMMIT');return false;
      }
      account(point,role,recipient);
      if(!enabled(point))throw new Error('Deposit disabled');
      if(!Number.isSafeInteger(balance(point,role,recipient)+kopecks))throw new Error('Balance overflow');
      db.prepare('INSERT INTO partner_deposit_entries(operation_id,point_id,role,account_id,amount_kopecks,actor_id) VALUES(?,?,?,?,?,?)').run(operationId,point,role,recipient,kopecks,actor);
      db.exec('COMMIT');return true;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // A real repayment by the partner can close a residual advance. Never
  // fabricate a repayment or treat this as a new outgoing bank transfer.
  function recordRepayment({operationId,point,role,recipient,kopecks,actor}){
    if(typeof operationId!=='string'||! /^repayment:[a-zA-Z0-9:_-]{1,80}$/.test(operationId))throw new Error('Invalid operation');
    id(kopecks);id(actor);
    db.exec('BEGIN IMMEDIATE');
    try{
      const old=db.prepare('SELECT * FROM partner_deposit_entries WHERE operation_id=?').get(operationId);
      if(old){
        if(old.point_id!==point||old.role!==role||old.account_id!==recipient||old.amount_kopecks!==-kopecks)throw new Error('Operation conflict');
        db.exec('COMMIT');return false;
      }
      account(point,role,recipient);
      if(balance(point,role,recipient)<kopecks)throw new Error('Repayment exceeds advance balance');
      db.prepare('INSERT INTO partner_deposit_entries(operation_id,point_id,role,account_id,amount_kopecks,actor_id) VALUES(?,?,?,?,?,?)').run(operationId,point,role,recipient,-kopecks,actor);
      db.exec('COMMIT');return true;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  return {enabled,setEnabled,balance,recordAdvance,recordRepayment};
}
// Fail closed for existing payout writers while an advance remains outstanding.
// Read only; do not create tables on the normal payout path.
function assertNoOutstandingAdvance(db,role,accountId){
  if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='partner_deposit_entries'").get())return;
  const row=db.prepare('SELECT point_id FROM partner_deposit_entries WHERE role=? AND account_id=? GROUP BY point_id HAVING SUM(amount_kopecks)>0 LIMIT 1').get(role,accountId);
  if(row){
    const error=new Error('Есть незачтённый депозит. Обычная выплата заблокирована до сверки.');
    error.code='DEPOSIT_SETTLEMENT_REQUIRED';
    error.statusCode=409;
    error.publicMessage=true;
    throw error;
  }
}
// Caller owns the same SQLite transaction as the payout and its items.
function consumeAdvance(db,{point,role,recipient,kopecks,actor,payoutId}){
  if(typeof point!=='string'||!point.length)throw new Error('Invalid point ID');
  for(const n of [recipient,kopecks,actor,payoutId])if(!Number.isSafeInteger(n)||n<=0)throw new Error('Invalid settlement');
  if(!['partner','owner'].includes(role))throw new Error('Invalid role');
  const row=db.prepare('SELECT COALESCE(SUM(amount_kopecks),0) AS balance FROM partner_deposit_entries WHERE point_id=? AND role=? AND account_id=?').get(point,role,recipient);
  if(row.balance<kopecks)throw new Error('Insufficient deposit for full settlement');
  db.prepare('INSERT INTO partner_deposit_entries(operation_id,point_id,role,account_id,amount_kopecks,actor_id) VALUES(?,?,?,?,?,?)').run('offset:'+role+':'+payoutId,point,role,recipient,-kopecks,actor);
}
// Called only inside the cancellation transaction. Preserve original debit.
function reverseAdvance(db,{role,payoutId,recipient,kopecks,actor}){
 if(!['partner','owner'].includes(role)||[payoutId,recipient,kopecks,actor].some(n=>!Number.isSafeInteger(n)||n<=0))throw new Error('Invalid reversal');
 const original=db.prepare('SELECT * FROM partner_deposit_entries WHERE operation_id=?').get('offset:'+role+':'+payoutId);
 if(!original||original.account_id!==recipient||original.role!==role||original.amount_kopecks!==-kopecks)throw new Error('Deposit reversal mismatch');
 const ledger=openLedger(db),balance=ledger.balance(original.point_id,role,recipient);
 if(!Number.isSafeInteger(balance+kopecks))throw new Error('Balance overflow');
 db.prepare('INSERT INTO partner_deposit_entries(operation_id,point_id,role,account_id,amount_kopecks,actor_id) VALUES(?,?,?,?,?,?)').run('reverse:'+role+':'+payoutId,original.point_id,role,recipient,kopecks,actor);
 return original;
}
module.exports={openLedger,assertNoOutstandingAdvance,consumeAdvance,reverseAdvance};
