'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {openLedger}=require('./partner-deposit-ledger');
test('deposit is opt-in, scoped to point and role, and idempotent',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec('CREATE TABLE points(id INTEGER PRIMARY KEY); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id INTEGER); CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id INTEGER); INSERT INTO points VALUES(1),(2); INSERT INTO partners VALUES(1,1); INSERT INTO salon_owners VALUES(1,1)');
 const ledger=openLedger(db);
 const advance={operationId:'advance-1',point:1,role:'partner',recipient:1,kopecks:100000,actor:1};
 assert.equal(ledger.enabled(1),false);
 assert.throws(()=>ledger.recordAdvance(advance),/disabled/);
 ledger.setEnabled(1,true);
 assert.equal(ledger.enabled(2),false);
 assert.equal(ledger.recordAdvance(advance),true);
 assert.equal(ledger.recordAdvance(advance),false);
 assert.throws(()=>ledger.recordAdvance({...advance,kopecks:1}),/conflict/);
 assert.equal(ledger.balance(1,'partner',1),100000);
 assert.equal(ledger.balance(1,'owner',1),0);
 assert.throws(()=>ledger.balance(2,'partner',1),/not in point/);
 ledger.setEnabled(1,false);
 assert.equal(ledger.balance(1,'partner',1),100000);
 assert.throws(()=>ledger.recordAdvance({...advance,operationId:'advance-2'}),/disabled/);
 }finally{db.close();}
});

test('settlement and payout transaction roll back together',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec('CREATE TABLE points(id INTEGER PRIMARY KEY); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id INTEGER); INSERT INTO points VALUES(1); INSERT INTO partners VALUES(1,1)');
 const ledger=openLedger(db);
 const {consumeAdvance,assertNoOutstandingAdvance}=require('./partner-deposit-ledger');
 ledger.setEnabled(1,true);
 ledger.recordAdvance({operationId:'a',point:1,role:'partner',recipient:1,kopecks:10000,actor:1});
 assert.throws(()=>assertNoOutstandingAdvance(db,'partner',1),/депозит/);
 const offset={point:1,role:'partner',recipient:1,kopecks:6000,actor:1,payoutId:1};
 db.exec('BEGIN IMMEDIATE');
 consumeAdvance(db,offset);
 assert.equal(ledger.balance(1,'partner',1),4000);
 assert.throws(()=>consumeAdvance(db,{...offset,payoutId:2}),/Insufficient/);
 db.exec('ROLLBACK');
 assert.equal(ledger.balance(1,'partner',1),10000);
 db.exec('BEGIN IMMEDIATE');
 consumeAdvance(db,{...offset,kopecks:10000});
 db.exec('COMMIT');
 assert.equal(ledger.balance(1,'partner',1),0);
 assert.doesNotThrow(()=>assertNoOutstandingAdvance(db,'partner',1));
 }finally{db.close();}
});
