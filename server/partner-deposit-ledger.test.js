'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {openLedger}=require('./partner-deposit-ledger');
test('deposit is opt-in, scoped to point and role, and idempotent',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec(`CREATE TABLE points(id TEXT PRIMARY KEY); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id TEXT); CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT); INSERT INTO points VALUES('salon-one'),('salon-two'); INSERT INTO partners VALUES(1,'salon-one'); INSERT INTO salon_owners VALUES(1,'salon-one')`);
 const ledger=openLedger(db);
 const advance={operationId:'advance-1',point:'salon-one',role:'partner',recipient:1,kopecks:100000,actor:1};
 assert.equal(ledger.enabled('salon-one'),false);
 assert.throws(()=>ledger.recordAdvance(advance),/disabled/);
 ledger.setEnabled('salon-one',true);
 assert.equal(ledger.enabled('salon-two'),false);
 assert.equal(ledger.recordAdvance(advance),true);
 assert.equal(ledger.recordAdvance(advance),false);
 assert.throws(()=>ledger.recordAdvance({...advance,kopecks:1}),/conflict/);
 assert.equal(ledger.balance('salon-one','partner',1),100000);
 assert.equal(ledger.balance('salon-one','owner',1),0);
 assert.throws(()=>ledger.balance('salon-two','partner',1),/not in point/);
 ledger.setEnabled('salon-one',false);
 assert.equal(ledger.balance('salon-one','partner',1),100000);
 assert.throws(()=>ledger.recordAdvance({...advance,operationId:'advance-2'}),/disabled/);
 }finally{db.close();}
});

test('settlement and payout transaction roll back together',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec(`CREATE TABLE points(id TEXT PRIMARY KEY); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id TEXT); INSERT INTO points VALUES('salon-one'); INSERT INTO partners VALUES(1,'salon-one')`);
 const ledger=openLedger(db);
 const {consumeAdvance,assertNoOutstandingAdvance}=require('./partner-deposit-ledger');
 ledger.setEnabled('salon-one',true);
 ledger.recordAdvance({operationId:'a',point:'salon-one',role:'partner',recipient:1,kopecks:10000,actor:1});
 assert.throws(()=>assertNoOutstandingAdvance(db,'partner',1),{code:'DEPOSIT_SETTLEMENT_REQUIRED',statusCode:409,publicMessage:true});
 const offset={point:'salon-one',role:'partner',recipient:1,kopecks:6000,actor:1,payoutId:1};
 db.exec('BEGIN IMMEDIATE');
 consumeAdvance(db,offset);
 assert.equal(ledger.balance('salon-one','partner',1),4000);
 assert.throws(()=>consumeAdvance(db,{...offset,payoutId:2}),/Insufficient/);
 db.exec('ROLLBACK');
 assert.equal(ledger.balance('salon-one','partner',1),10000);
 db.exec('BEGIN IMMEDIATE');
 consumeAdvance(db,{...offset,kopecks:10000});
 db.exec('COMMIT');
 assert.equal(ledger.balance('salon-one','partner',1),0);
 assert.doesNotThrow(()=>assertNoOutstandingAdvance(db,'partner',1));
 }finally{db.close();}
});
