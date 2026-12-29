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

test('audit correction is source capped, shared, atomic and idempotent',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec("CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,addr TEXT,active INTEGER,is_hub INTEGER); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id TEXT,point_name TEXT); CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT); CREATE TABLE admins(id INTEGER PRIMARY KEY,login TEXT,active INTEGER,role TEXT); INSERT INTO points VALUES('a','Old','Addr',1,0),('b','Other','Addr',1,0); INSERT INTO partners VALUES(1,'a','Old'),(2,'b','Other'); INSERT INTO salon_owners VALUES(1,'a'); INSERT INTO admins VALUES(1,'super',1,'super'),(2,'ordinary',1,'admin')");
 const ledger=openLedger(db),voids=require('./deposit-advance-voids'),names=require('./max-point-names');
 ledger.setEnabled('a',true);ledger.linkPerson('a',1,1,1);
 ledger.recordAdvance({operationId:'advance:one',point:'a',role:'partner',recipient:1,kopecks:300000,actor:1});
 const b={point:'a',role:'owner',recipient:1,source_id:'advance:one',kopecks:100000,reason:'Wrong amount'};
 const q=voids.execute(db,ledger,{action:'void_preview',...b},1);
 assert.equal(q.remaining_kopecks,200000);
 const req={action:'void_commit',...b,token:q.token,confirmed:true};
 assert.throws(()=>voids.execute(db,ledger,{...req,confirmed:false},1));
 assert.equal(voids.execute(db,ledger,req,1).already,false);
 assert.equal(voids.execute(db,ledger,req,1).already,true);
 assert.throws(()=>voids.execute(db,ledger,{...req,reason:'Changed'},1));
 assert.equal(ledger.balance('a','partner',1),200000);
 assert.equal(ledger.balance('a','owner',1),200000);
 assert.equal(voids.advances(db,'a')[0].remaining_kopecks,200000);
 assert.throws(()=>voids.execute(db,ledger,{action:'void_preview',...b,kopecks:200001},1));
 const q2=voids.execute(db,ledger,{action:'void_preview',...b,kopecks:200000},1);
 ledger.recordRepayment({operationId:'repayment:other',point:'a',role:'owner',recipient:1,kopecks:10000,actor:1});
 assert.throws(()=>voids.execute(db,ledger,{...req,kopecks:200000,token:q2.token},1));
 assert.equal(ledger.balance('a','owner',1),190000);
 const a={action:'rename_point',point:'a',expected_name:'Old',name:' New  name ',confirmed:true};
 assert.throws(()=>names.execute(db,a,2),{statusCode:403});
 assert.throws(()=>names.execute(db,{...a,expected_name:'Stale'},1),{statusCode:409});
 assert.equal(names.execute(db,a,1).name,'New name');
 assert.equal(names.execute(db,a,1).changed,false);
 assert.equal(db.prepare("SELECT name FROM points WHERE id='a'").get().name,'New name');
 assert.equal(db.prepare("SELECT point_name FROM partners WHERE id=1").get().point_name,'New name');
 assert.equal(db.prepare("SELECT point_name FROM partners WHERE id=2").get().point_name,'Other');
 assert.equal(db.prepare('SELECT count(*) n FROM point_name_changes').get().n,1);
 assert.equal(ledger.balance('a','owner',1),190000);
 const q3=voids.execute(db,ledger,{action:'void_preview',...b,kopecks:190000},1);
 voids.execute(db,ledger,{...req,kopecks:190000,token:q3.token},1);
 assert.equal(ledger.balance('a','owner',1),0);
 assert.equal(db.prepare("SELECT amount_kopecks FROM partner_deposit_entries WHERE operation_id='advance:one'").get().amount_kopecks,300000);
 assert.equal(db.prepare('SELECT count(*) n FROM partner_deposit_voids').get().n,2);
 }finally{db.close();}
});

test('MAX deposit status and history use committed read-only data, including shared balances',async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'max-deposit-read-')),source=path.join(dir,'test.db');
 const db=new DatabaseSync(source);
 try{
  const {readMaxDepositPage}=require('./max-payout-reader.cjs');
  const {formatRead}=require('./max-deposit-report');
  db.exec("CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT); CREATE TABLE partners(id INTEGER PRIMARY KEY,point_id TEXT); CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT); INSERT INTO points VALUES('a','Тестовая точка'); INSERT INTO partners VALUES(1,'a'); INSERT INTO salon_owners VALUES(2,'a');");
  const status={kind:'status',point:'a',page:1};
  const empty=await readMaxDepositPage(source,status);
  assert.equal(empty.status,'ok');assert.match(empty.text,/не инициализирован/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'partner_deposit_%'").get().n,0);
  const ledger=openLedger(db);
  ledger.setEnabled('a',true);ledger.linkPerson('a',1,2,1);
  ledger.recordAdvance({operationId:'advance:a',point:'a',role:'partner',recipient:1,kopecks:300000,actor:1});
  ledger.recordAdvance({operationId:'advance:b',point:'a',role:'owner',recipient:2,kopecks:50000,actor:1});
  ledger.recordRepayment({operationId:'repayment:a',point:'a',role:'owner',recipient:2,kopecks:10000,actor:1});
  const expected=formatRead(db,status),actual=await readMaxDepositPage(source,status);
  assert.deepEqual(actual,{status:'ok',text:expected});
  assert.match(actual.text,/Грумер \+ владелец/);
  assert.match(actual.text,/3[\s\u00a0]400,00 ₽/);
  assert.equal(actual.text.split('Грумер + владелец').length,2);
  const history={kind:'history',point:'a',page:1};
  assert.deepEqual(await readMaxDepositPage(source,history),{status:'ok',text:formatRead(db,history)});
  ledger.setEnabled('a',false);
  assert.match((await readMaxDepositPage(source,status)).text,/выключен/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM partner_deposit_entries').get().n,3);
  assert.equal(ledger.balance('a','partner',1),340000);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test('MAX deposit read rechecks rights, rejects groups and closed storage, never initializes the ledger',async()=>{
 const {handle}=require('./max-deposit-report');
 const message={recipient:{chat_id:'123',chat_type:'dialog'},sender:{user_id:'456'}};
 let active=true,reads=0;
 const database={prepare:()=>({all:()=>active?[{id:1,role:'super'}]:[]})},sent=[];
 const send=async(id,t)=>sent.push(t),read=async()=>{reads++;active=false;return {status:'ok',text:'private balance'};};
 await handle({...message,recipient:{chat_id:'123',chat_type:'chat'}},'/deposit a',send,database,{read});
 assert.equal(reads,0);
 await handle(message,'/deposit a history',send,database,{allow:()=>false,read});
 assert.equal(reads,0);assert.match(sent[0],/допуск.*закрыт/);
 await handle(message,'/deposit a',send,database,{read});
 assert.equal(reads,1);assert.equal(sent.length,1);
 active=true;
 await handle(message,'/deposit a history',send,database,{read:async()=>({status:'busy'})});
 assert.match(sent[1],/финансовый отчёт/);
});
