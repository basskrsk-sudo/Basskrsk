'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-refund-commission-'));
const db=require('./db');
const {netOrder,planCommission,corrections}=require('./commission-refunds');
const {getUnpaidOrders,createPartnerPayout}=require('./partner-payouts');
const {getOwnerUnpaidOrders,createOwnerPayout}=require('./owner-payouts');
const {getManagerPayableOrders,createManagerCommissionPayout}=require('./manager-payouts');
const manager=Number(db.prepare('INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES(?,?,?,?,?)').run('MR-REF','mr-ref','hash','Manager','79990001001').lastInsertRowid);
db.prepare('INSERT INTO points(id,name,addr,icon,manager_id) VALUES(?,?,?,?,?)').run('refund-test','Salon','Address','X',manager);
const partner=Number(db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)').run('G-REF','g-ref','hash','Groomer','79990001002','refund-test','Salon',0.2).lastInsertRowid);
const owner=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)').run('o-ref','hash','Owner','79990001003','refund-test',0.05).lastInsertRowid);
const admin={id:1,login:'admin'};
const roles=[['partner',partner,getUnpaidOrders,createPartnerPayout,200,80,120],['owner',owner,getOwnerUnpaidOrders,createOwnerPayout,50,20,30],['manager',manager,getManagerPayableOrders,createManagerCommissionPayout,70,28,42]];
function sale(code,total,returned=0){return Number(db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount) VALUES(?,?,?,?,?,?,?,?,?,'paid',?,?,?)").run(code,'Client','79990000001','Salon','refund-test',partner,total,total,'sbp',0.2,returned?'refunded':'none',returned).lastInsertRowid);}
test('net amounts, full return, legacy status and rounding',()=>{
 assert.equal(netOrder({total:500,refunded_amount:100,refund_status:'refunded',commission_rate:.15}).commission_amount,60);
 assert.equal(netOrder({total:500,refund_status:'refunded',commission_rate:.15}).commission_amount,0);
 assert.equal(netOrder({total:90,commission_rate:.15}).commission_amount,14);
});
test('all three ledgers recover prior commission once, using original rates and immutable reports',()=>{
 const old=sale('ORIGINAL',1000);
 for(const [role,id,read,pay,gross] of roles){const result=pay(id,admin);assert.equal(result.amount,gross);}
 db.prepare("UPDATE orders SET refund_status='refunded',refunded_amount=400 WHERE id=?").run(old);
 const partial=sale('PARTIAL',1000,400);
 const full=sale('FULL',500,500);
 for(const [role,id,read,pay,gross,loss,net] of roles){
  const {due}=corrections(db,role,id);assert.equal(due.length,1);assert.equal(due[0].amount,loss);
  const result=pay(id,admin);assert.equal(result.amount,net-loss);
  const report=JSON.parse(db.prepare('SELECT snapshot_json FROM payout_reports WHERE id=?').get(result.report_id).snapshot_json);
  assert.equal(report.refund_adjustment_total,loss);assert.equal(report.payout_amount,net-loss);
  assert.ok(report.items.some(x=>x.order_code==='PARTIAL'&&x.base===600));
  assert.ok(!report.items.some(x=>x.order_code==='FULL'));
  assert.equal(corrections(db,role,id).due.length,0);
 }
 sale('NEXT',1000);
 for(const [role,id,read,pay,gross] of roles)assert.equal(pay(id,admin).amount,gross,'no repeat offset');
 db.prepare("UPDATE orders SET refunded_amount=1000 WHERE id=?").run(old);
 sale('SMALL',100);
 for(const [role,id,read,pay,gross,loss,net] of roles){
  const plan=planCommission(db,role,id,read(id));assert.equal(plan.debt,net);
  assert.equal(plan.amount,0);assert.equal(plan.carried,net);
  assert.throws(()=>pay(id,admin),{code:'NOTHING_TO_PAY'});
 }
});
test('unknown historical partial rate is not guessed; full refund uses the paid commission',()=>{
 const legacy=sale('LEGACY-REFUND',1000,400);
 const id=Number(db.prepare('INSERT INTO owner_payouts(owner_id,owner_name,amount,orders_count) VALUES(?,?,?,1)').run(owner,'Owner',50).lastInsertRowid);
 db.prepare('INSERT INTO owner_payout_items(payout_id,order_id,order_code,commission_amount) VALUES(?,?,?,?)').run(id,legacy,'LEGACY-REFUND',50);
 const first=corrections(db,'owner',owner);
 assert.ok(first.review.some(x=>x.order_code==='LEGACY-REFUND'));
 assert.ok(!first.due.some(x=>x.order_code==='LEGACY-REFUND'));
 db.prepare('UPDATE orders SET refunded_amount=1000 WHERE id=?').run(legacy);
 const second=corrections(db,'owner',owner);
 assert.ok(!second.review.some(x=>x.order_code==='LEGACY-REFUND'));
 assert.equal(second.due.find(x=>x.order_code==='LEGACY-REFUND').amount,50);
});

/* Isolated SQLite performance fixtures; production accounting is untouched. */
function refundHistoryFixture(t){
 const {DatabaseSync}=require('node:sqlite');
 const history=new DatabaseSync(':memory:');
 t.after(()=>history.close());
 history.exec(`
 CREATE TABLE points(id TEXT PRIMARY KEY,manager_id INTEGER);
 CREATE TABLE partners(id INTEGER PRIMARY KEY,commission_rate REAL);
 CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT,commission_rate REAL);
 CREATE TABLE manager_points(id INTEGER PRIMARY KEY,manager_id INTEGER,point_id TEXT,point_name TEXT,commission_rate REAL,bonus_paid INTEGER DEFAULT 0,bonus_manager_amount INTEGER,referred_owner_id INTEGER,referred_owner_amount INTEGER,referred_groomer_id INTEGER,referred_groomer_amount INTEGER,bonus_accrued_at TEXT,referral_bonus_accrued_at TEXT);
 CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT UNIQUE,total REAL,commission_rate REAL,partner_id INTEGER,point_id TEXT,status TEXT,refund_status TEXT,refunded_amount REAL);
 CREATE TABLE partner_payouts(id INTEGER PRIMARY KEY,partner_id INTEGER);
 CREATE TABLE owner_payouts(id INTEGER PRIMARY KEY,owner_id INTEGER);
 CREATE TABLE manager_commission_payouts(id INTEGER PRIMARY KEY,manager_id INTEGER);
 CREATE TABLE partner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
 CREATE TABLE owner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
 CREATE TABLE manager_commission_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL,commission_rate REAL);
 CREATE TABLE payout_reports(id INTEGER PRIMARY KEY,role TEXT,payout_id INTEGER,snapshot_json TEXT,UNIQUE(role,payout_id));
 CREATE TABLE referral_bonus_payouts(id INTEGER PRIMARY KEY,role TEXT,manager_point_id INTEGER,recipient_id INTEGER,amount INTEGER,paid_at TEXT,UNIQUE(role,manager_point_id));
 CREATE TABLE manager_launch_bonus_payouts(id INTEGER PRIMARY KEY,manager_point_id INTEGER UNIQUE,manager_id INTEGER,amount INTEGER,paid_at TEXT);
 INSERT INTO points VALUES('a',1);
 INSERT INTO partners VALUES(1,0.15);
 INSERT INTO salon_owners VALUES(1,'a',0.05);
 INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate) VALUES(1,1,'a','Salon',0.07);
 `);
 require('./commission-refunds').initializeRefundOffsets(history);
 return history;
}

test('many refund rows read only the required snapshots once and preserve exact historical matching',t=>{
 const history=refundHistoryFixture(t);
 const insertOrder=history.prepare("INSERT INTO orders VALUES(?,?,250,0.99,1,'a','paid','refunded',?)");
 const insertPayout=history.prepare('INSERT OR IGNORE INTO partner_payouts VALUES(?,1)');
 const insertItem=history.prepare('INSERT INTO partner_payout_items VALUES(?,?,?,?,38)');
 const snapshots=new Map();
 for(let i=1;i<=270;i++){
  const payoutId=i<=130?1:i-129;
  insertOrder.run(i,'REF-'+i,[2,270].includes(i)?250:100);
  insertPayout.run(payoutId);
  insertItem.run(i,payoutId,i,'REF-'+i);
  if(!snapshots.has(payoutId))snapshots.set(payoutId,[]);
  const items=snapshots.get(payoutId);
  if(i===6)continue;
  items.push({order_code:'REF-'+i,amount:39,rate:0.99});
  if(i===3)continue;
  items.push({order_code:'REF-'+i,amount:'38',rate:i===4?null:i===7?-0.15:0.15});
  items.push({order_code:'REF-'+i,amount:38,rate:0.99});
 }
 const insertSnapshot=history.prepare("INSERT INTO payout_reports(role,payout_id,snapshot_json) VALUES('partner',?,?)");
 for(const [id,items] of snapshots){
  if(id===139)continue; // No historical report for REF-268.
  insertSnapshot.run(id,id===140?'invalid JSON':JSON.stringify({items}));
 }
 history.prepare("INSERT INTO payout_reports(role,payout_id,snapshot_json) VALUES('owner',1,?)").run(JSON.stringify({items:[{order_code:'REF-1',amount:38,rate:0.99}]}));
 history.exec("INSERT INTO commission_refund_offsets(role,recipient_id,original_item_id,original_payout_id,order_code,payout_id,amount,refunded_amount) VALUES('partner',1,5,1,'REF-5',9999,5,100)");
 const batches=[],loaded=[];
 const counted={prepare(sql){
  if(/AS original_payout_id/.test(sql))assert.doesNotMatch(sql,/snapshot_json/);
  const stmt=history.prepare(sql);
  if(/SELECT payout_id,snapshot_json FROM payout_reports/.test(sql))return {
   *iterate(role,...ids){
    assert.equal(role,'partner');
    batches.push(ids);
    for(const row of stmt.iterate(role,...ids)){loaded.push(row.payout_id);yield row;}
   }
  };
  return stmt;
 }};
 const result=corrections(counted,'partner',1);
 assert.equal(batches.length,3);
 assert.ok(batches.every(ids=>ids.length<=64));
 assert.equal(new Set(batches.flat()).size,batches.flat().length);
 assert.ok(!batches.flat().includes(141),'full refunds do not need a historical rate');
 assert.equal(new Set(loaded).size,loaded.length);
 const review=[3,4,6,7,268,269];
 assert.deepEqual(result.review.map(row=>row.item_id),review);
 assert.deepEqual(result.due.map(row=>row.item_id),Array.from({length:270},(_,i)=>i+1).filter(id=>!review.includes(id)));
 for(const row of result.due){
  const full=[2,270].includes(row.item_id);
  assert.equal(row.corrected_commission,full?0:23);
  assert.equal(row.amount,full?38:row.item_id===5?10:15);
 }
 assert.deepEqual(corrections(history,'partner',[1]),result);
});

test('lifetime earnings iterate unpaid orders and retain exact per-order rounding, offsets and bonuses for every role',t=>{
 const history=refundHistoryFixture(t);
 history.exec(`
 INSERT INTO orders VALUES
 (1,'PAID',250,0.99,1,'a','paid','refunded',100),
 (2,'ROUND',90,0.15,1,'a','paid','none',0),
 (3,'RATE',101,0.18,1,'a','paid','none',0),
 (4,'FULL',250,0.15,1,'a','paid','refunded',250),
 (5,'PENDING',9999,0.15,1,'a','pending','none',0),
 (6,'REFERRAL-ONLY',1000,0.15,NULL,'ref','paid','none',0);
 INSERT INTO partner_payouts VALUES(1,1);
 INSERT INTO owner_payouts VALUES(1,1);
 INSERT INTO manager_commission_payouts VALUES(1,1);
 INSERT INTO partner_payout_items VALUES(1,1,1,'PAID',38);
 INSERT INTO owner_payout_items VALUES(1,1,1,'PAID',13);
 INSERT INTO manager_commission_payout_items VALUES(1,1,1,'PAID',18,0.07);
 UPDATE manager_points SET bonus_paid=1,bonus_manager_amount=2000,referred_owner_id=1,referred_owner_amount=1000,referred_groomer_id=1,referred_groomer_amount=1000 WHERE id=1;
 INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate,bonus_paid,bonus_manager_amount,referred_owner_id,referred_owner_amount,referred_groomer_id,referred_groomer_amount)
 VALUES(2,1,'ref','Referral',0.07,1,1000,1,1000,1,1000);
 INSERT INTO manager_launch_bonus_payouts VALUES(1,1,1,2000,'2026-11-15');
 INSERT INTO referral_bonus_payouts VALUES(1,'partner',1,1,1000,'2026-11-15'),(2,'owner',1,1,1000,'2026-11-15');
 `);
 const save=history.prepare('INSERT INTO payout_reports(role,payout_id,snapshot_json) VALUES(?,1,?)');
 save.run('partner',JSON.stringify({items:[{order_code:'PAID',amount:38,rate:0.15}]}));
 save.run('owner',JSON.stringify({items:[{order_code:'PAID',amount:13,rate:0.05}]}));
 const offset=history.prepare("INSERT INTO commission_refund_offsets(role,recipient_id,original_item_id,original_payout_id,order_code,payout_id,amount,refunded_amount) VALUES(?,1,1,1,'PAID',99,?,100)");
 offset.run('partner',5);offset.run('owner',2);offset.run('manager',3);
 let iterated=0,snapshotReads=0;
 const counted={prepare(sql){
  const stmt=history.prepare(sql);
  if(/SELECT o\.total,o\.refund_status,o\.refunded_amount/.test(sql))return {
   iterate(id){iterated++;return stmt.iterate(id);}
  };
  if(/SELECT payout_id,snapshot_json FROM payout_reports/.test(sql)){snapshotReads++;}
  return stmt;
 }};
 const {calculateLifetimeEarnings}=require('./payout-report-lifetime');
 assert.equal(calculateLifetimeEarnings(counted,'partner',1),23+14+18+2000);
 assert.equal(calculateLifetimeEarnings(counted,'owner',1),8+5+5+2000);
 assert.equal(calculateLifetimeEarnings(counted,'manager',1),11+6+7+3000);
 assert.equal(iterated,3);
 assert.equal(snapshotReads,2,'manager uses the rate stored in its payout ledger');
 assert.equal(calculateLifetimeEarnings(counted,'invalid',1),null);
 assert.equal(calculateLifetimeEarnings(counted,'owner',0),null);
});

test('single-recipient referral revenue is grouped in bounded batches with the same held and payable bonuses',t=>{
 const history=refundHistoryFixture(t);
 const point=history.prepare("INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate,referred_owner_id,referred_owner_amount,referred_groomer_id,referred_groomer_amount) VALUES(?,1,?, ?,0.07,1,1000,1,1000)");
 const order=history.prepare("INSERT INTO orders VALUES(?,?,?,0.15,NULL,?,'paid',?,?)");
 for(let i=1;i<=130;i++){
  point.run(i+1,'ref-'+i,'Referral '+i);
  if(i===5)continue;
  const total=i===1?999:i===2?1200:i===4?1300:1000;
  order.run(i,'BONUS-'+i,total,'ref-'+i,[2,3,4].includes(i)?'refunded':'none',i===2?201:i===4?300:0);
 }
 point.run(132,'ref-6','Repeated point');
 point.run(133,null,'Historical point without ID');
 point.run(134,'ref-1','Already transferred');
 history.exec("INSERT INTO referral_bonus_payouts VALUES(1,'partner',134,1,1000,'2026-11-15'),(2,'owner',134,1,1000,'2026-11-15')");
 const {getBonuses,getPendingBonusesBatch}=require('./report-bonuses');
 for(const role of ['partner','owner']){
  const queries=[];
  const counted={prepare(sql){
   const stmt=history.prepare(sql);
   if(/SELECT point_id,COALESCE\(SUM/.test(sql))return {all(...ids){queries.push(ids);return stmt.all(...ids);}};
   assert.doesNotMatch(sql,/WHERE point_id=\? AND status='paid'/);
   return stmt;
  }};
  const result=getBonuses(counted,role,1);
  assert.equal(queries.length,3);
  assert.ok(queries.every(ids=>ids.length<=64));
  assert.equal(new Set(queries.flat()).size,130);
  assert.equal(queries.flat().length,130);
  assert.deepEqual(result.held.map(row=>row.manager_point_id),[2,3,4,6]);
  assert.equal(result.pending.length,128);
  assert.equal(result.paid.length,1);
  assert.equal(result.paid[0].manager_point_id,134);
  assert.ok(result.pending.some(row=>row.manager_point_id===5),'exact threshold after refund remains payable');
  assert.deepEqual(getPendingBonusesBatch(history,role,[1]).get(1),result.pending.map(row=>({...row})));
 }
});

test.after(()=>{db.close();fs.rmSync(process.env.DATA_DIR,{recursive:true,force:true});});
