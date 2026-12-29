'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {query,readUsage,render,createHandler}=require('./feature-usage-audit');
function fixture(db){
 db.exec(`CREATE TABLE orders(fulfillment_type TEXT,needs_delivery INTEGER,status TEXT,created_at TEXT,inventory_source_type TEXT,reservation_status TEXT,total INTEGER,refund_status TEXT,refunded_amount INTEGER);
 CREATE TABLE warehouse_stock(variant_id INTEGER,qty INTEGER);
 CREATE TABLE warehouse_keepers(active INTEGER);
 CREATE TABLE stock_movements(status TEXT);
 CREATE TABLE restock_requests(status TEXT);
 CREATE TABLE warehouse_receipts(received_at TEXT);
 CREATE TABLE gift_stock_transfers(delivered_at TEXT);
 CREATE TABLE gift_campaigns(variant_id INTEGER,active INTEGER);
 CREATE TABLE gift_batches(id INTEGER,ends_on TEXT);
 CREATE TABLE gift_codes(batch_id INTEGER,redeemed_at TEXT,revoked_at TEXT);
 CREATE TABLE customers(bones_balance INTEGER,winback_sent_at TEXT,pet_name TEXT,pet_birthday TEXT,pet_breed TEXT,pet_size TEXT,pet_notes TEXT);
 CREATE TABLE bone_transactions(type TEXT,amount INTEGER,created_at TEXT);
 CREATE TABLE meeting_tasks(status TEXT,updated_at TEXT);
 INSERT INTO orders VALUES('home_delivery',0,'paid',datetime('now'),'warehouse','consumed',300,'refunded',100),
 ('pickup',1,'pending',datetime('now'),'warehouse','active',400,'none',0),('pickup',0,'paid',datetime('now'),'point','consumed',200,'none',0),
 ('home_delivery',0,'failed',datetime('now'),'warehouse','released',200,'none',0);
 INSERT INTO warehouse_stock VALUES(1,7),(2,3),(3,-1),(4,0);
 INSERT INTO warehouse_keepers VALUES(1),(0);
 INSERT INTO stock_movements VALUES('pending'),('approved');
 INSERT INTO restock_requests VALUES('pending');
 INSERT INTO warehouse_receipts VALUES(datetime('now'));
 INSERT INTO gift_stock_transfers VALUES(datetime('now'));
 INSERT INTO gift_campaigns VALUES(2,0);
 INSERT INTO gift_batches VALUES(1,date('now','+10 days')),(2,date('now','-10 days'));
 INSERT INTO gift_codes VALUES(1,NULL,NULL),(1,datetime('now'),NULL),(1,NULL,datetime('now')),(2,NULL,NULL);
 INSERT INTO customers VALUES(25,NULL,'Private pet',NULL,NULL,NULL,NULL),(0,datetime('now'),NULL,NULL,NULL,NULL,NULL);
 INSERT INTO bone_transactions VALUES('spend',-15,datetime('now')),('winback',20,datetime('now')),('reserve',-5,datetime('now'));
 INSERT INTO meeting_tasks VALUES('done',datetime('now')),('new',datetime('now'));`);
}
test('real aggregate queries include legacy delivery flags, refunds, reserves and outstanding obligations',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  fixture(db);db.exec('PRAGMA query_only=ON');
  const r=query(db);
  a.deepEqual(r.orders,{allPaid:2,recentPaid:2,deliveryAll:3,deliveryPaid:1,deliveryRecent:1,deliveryPending:1,warehousePending:1,deliveryNet:200});
  a.deepEqual(r.warehouse,{positiveRows:2,units:10,negativeRows:1,keepers:1,keeperHistory:2,pendingMovements:1,pendingLegacyRequests:1,recentReceipts:1,recentGiftTransfers:1,giftUnits:3});
  a.deepEqual(r.gifts,{activeCampaigns:0,issued:4,redeemed:1,recentRedeemed:1,outstanding:1});
  a.deepEqual(r.loyalty,{positiveCustomers:1,balance:25,spent:1,recentSpent:1,spentAmount:15,winbackRewards:1,recentWinback:1,currentWinbackMarkers:1});
  a.deepEqual(r.customers,{allCustomers:2,petProfiles:1,petBirthdays:0});
  a.deepEqual(r.tasks,{total:2,open:1,recentUpdated:2});
  a.doesNotMatch(render(r),/Private pet/);
 }finally{db.close();}
});
test('dedicated worker reads without modifying the source and rejects incomplete schemas',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-usage-'));
 const file=path.join(dir,'source.db');
 try{
  const db=new DatabaseSync(file);fixture(db);db.close();
  const before=fs.readFileSync(file);
  const r=await readUsage(file);a.equal(r.orders.deliveryPaid,1);
  a.deepEqual(fs.readFileSync(file),before);
  await a.rejects(readUsage(path.join(dir,'missing.db')));
  a.equal(fs.existsSync(path.join(dir,'missing.db')),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('only authorized personal owner requests run; guard, single flight and revocation prevent disclosure',async()=>{
 const replies=[],who={chatId:'1',userId:'2',adminId:'3'};
 const reply=async(id,text)=>replies.push({id,text});
 let allowed=false,stillAuthorized=true,reads=0,now=1000,resolve;
 const handler=createHandler({identity:m=>m==='owner'?who:null,authorized:()=>stillAuthorized,
  allow:()=>allowed,source:()=>'/fake',read:()=>{reads++;return new Promise(r=>resolve=r);},clock:()=>now});
 a.deepEqual(await handler('other',reply),{denied:true});a.equal(reads,0);a.equal(replies.length,0);
 await handler('owner',reply);a.match(replies.at(-1).text,/допуск/);a.equal(reads,0);
 allowed=true;const pending=handler('owner',reply);await new Promise(setImmediate);a.equal(reads,1);
 await handler('owner',reply);a.match(replies.at(-1).text,/уже выполняется/);a.equal(reads,1);
 const db=new DatabaseSync(':memory:');fixture(db);const r=query(db);db.close();
 stillAuthorized=false;resolve(r);a.deepEqual(await pending,{denied:true});a.equal(replies.length,2);
 stillAuthorized=true;await handler('owner',reply);a.match(replies.at(-1).text,/не чаще/);
 now+=60001;const next=handler('owner',reply);await new Promise(setImmediate);resolve(r);await next;
 a.match(replies.at(-1).text,/аудит использования функций/);a.equal(reads,2);
});
test('MAX command uses the existing owner access check and does not add a timer or public API',()=>{
 const bot=fs.readFileSync(path.join(__dirname,'max-bot.js'),'utf8');
 a.match(bot,/if\(\/\^\\\/usageaudit\$\/i\.test\(cleaned\)\)/);
 a.match(bot,/require\('\.\/feature-usage-audit'\)\.handle\(update\.message,sendMaxMessage\)/);
 a.match(bot,/if\(hasOwnerTools\)lines\.push\('', '\/usageaudit/);
 const source=fs.readFileSync(path.join(__dirname,'feature-usage-audit.js'),'utf8');
 a.match(source,/readOnly:true/);a.doesNotMatch(source,/setInterval|router\.(?:get|post|put|delete)\(/);
});

test('usage audit reads committed permissions through the shared asynchronous access path, including refusal and revocation before reply',async()=>{
 const {createMaxOwnerReader}=require('./report-access-reader.cjs');
 const {createMaxOwnerReadAccess}=require('./report-access');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-usage-access-'));
 const file=path.join(dir,'source.db');
 const db=new DatabaseSync(file);
 try{
  db.exec("PRAGMA journal_mode=WAL;CREATE TABLE admins(id INTEGER PRIMARY KEY,role TEXT,active INTEGER,max_chat_id TEXT);INSERT INTO admins VALUES(1,'super',1,'12345'),(2,'admin',1,'22222')");
  fixture(db);
  const readOwner=createMaxOwnerReader();
  const readAccess=createMaxOwnerReadAccess(chatId=>readOwner(file,chatId));
  const msg=(chat='12345',type='dialog')=>({recipient:{chat_id:chat,chat_type:type},sender:{user_id:'98765',is_bot:false}});
  const replies=[],reply=async(chat,text)=>replies.push({chat,text});
  let allowed=false,now=1000,reads=0,revoke=false;
  const handler=createHandler({readAccess,allow:()=>allowed,source:()=>file,clock:()=>now,read:async source=>{
   reads++;
   const report=await readUsage(source);
   if(revoke)db.exec("UPDATE admins SET active=0 WHERE id=1");
   return report;
  }});
  a.deepEqual(await handler(msg('22222'),reply),{denied:true});
  a.deepEqual(await handler(msg('12345','chat'),reply),{denied:true});
  a.equal(reads,0);a.equal(replies.length,0);
  a.deepEqual(await handler(msg(),reply),{ok:true});
  a.match(replies[0].text,/допуск/);a.equal(reads,0);
  allowed=true;
  a.deepEqual(await handler(msg(),reply),{ok:true});
  a.match(replies[1].text,/аудит использования функций/);
  a.equal(reads,1);
  now+=60001;revoke=true;
  a.deepEqual(await handler(msg(),reply),{denied:true});
  a.equal(reads,2);a.equal(replies.length,2);
  a.deepEqual(await handler(msg(),reply),{denied:true});
  a.equal(reads,2);
 }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
