'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {initializeReports}=require('./payout-reports');
const {getBonuses,getLifetimeBonusTotal}=require('./report-bonuses');
const {calculateLifetimeEarnings}=require('./payout-report-lifetime');
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,manager_id INTEGER);
    CREATE TABLE partners(id INTEGER PRIMARY KEY,full_name TEXT,partner_code TEXT,point_id TEXT,commission_rate REAL,inn TEXT);
    CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,full_name TEXT,owner_code TEXT,point_id TEXT,commission_rate REAL);
    CREATE TABLE managers(id INTEGER PRIMARY KEY,full_name TEXT,mgr_code TEXT,inn TEXT);
    CREATE TABLE manager_points(id INTEGER PRIMARY KEY,manager_id INTEGER,point_id TEXT,point_name TEXT,commission_rate REAL,bonus_paid INTEGER DEFAULT 0,bonus_manager_amount INTEGER,referred_owner_id INTEGER,referred_owner_amount INTEGER,referred_groomer_id INTEGER,referred_groomer_amount INTEGER,referral_bonus_accrued_at TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT UNIQUE,created_at TEXT,total REAL,commission_rate REAL,partner_id INTEGER,point_id TEXT,status TEXT,refund_status TEXT,refunded_amount REAL);
    CREATE TABLE order_items(id INTEGER PRIMARY KEY,order_id INTEGER,name TEXT,weight TEXT,qty INTEGER);
    CREATE INDEX idx_order_items_order ON order_items(order_id);
    CREATE TABLE partner_payouts(id INTEGER PRIMARY KEY,partner_id INTEGER);
    CREATE TABLE owner_payouts(id INTEGER PRIMARY KEY,owner_id INTEGER);
    CREATE TABLE manager_commission_payouts(id INTEGER PRIMARY KEY,manager_id INTEGER);
    CREATE TABLE partner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE owner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE manager_commission_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,point_name TEXT,point_id TEXT,commission_rate REAL,commission_amount REAL);
    CREATE TABLE manager_launch_bonus_payouts(id INTEGER PRIMARY KEY,manager_point_id INTEGER UNIQUE,manager_id INTEGER,paid_at TEXT,amount INTEGER);
    INSERT INTO points VALUES('a','Live salon',1);
    INSERT INTO partners VALUES(1,'Groomer','P1','a',0.15,'');
    INSERT INTO salon_owners VALUES(1,'Owner','O1','a',0.05);
    INSERT INTO managers VALUES(1,'Manager','M1','');
    INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate) VALUES(1,1,'a','Live salon',0.07);
  `);
  initializeReports(db);
  return db;
}

test('lifetime totals stream unpaid orders and paid bonus amounts without changing financial results',t=>{
  const db=fixture(t);
  const insert=db.prepare("INSERT INTO orders VALUES(?,?, '2026-11-15 12:00:00',?,?,?,?,?,?,?)");
  insert.run(1,'PAID-PARTIAL',1000,0.15,1,'a','paid','refunded',200);
  insert.run(2,'PAID-FULL',200,0.15,1,'a','paid','refunded',200);
  for(let n=0;n<250;n++){
    const id=3+n*4;
    insert.run(id,'U-'+id,250,0.15,1,'a','paid','none',0);
    insert.run(id+1,'U-'+(id+1),250,0.15,1,'a','paid','refunded',50);
    insert.run(id+2,'U-'+(id+2),250,0.15,1,'a','paid','refunded',0);
    insert.run(id+3,'U-'+(id+3),250,0.15,1,'a','pending','none',0);
  }
  insert.run(1003,'FALLBACK',250,null,1,'a','paid','none',0);
  insert.run(1004,'HELD-REVENUE',900,null,null,'hold','paid','none',0);
  db.exec("UPDATE manager_points SET bonus_paid=1,bonus_manager_amount=2000,referred_owner_id=1,referred_owner_amount=1000,referred_groomer_id=1,referred_groomer_amount=1000 WHERE id=1;");
  const managerPoint=db.prepare("INSERT INTO manager_points(id,manager_id,point_id,point_name,bonus_paid,bonus_manager_amount,referred_owner_id,referred_owner_amount,referred_groomer_id,referred_groomer_amount) VALUES(?,1,?,?,?, ?,1,?,1,?)");
  managerPoint.run(2,'hold','Held',0,2000,1000,1000);
  managerPoint.run(3,null,'Legacy',1,null,500,500);
  db.exec("INSERT INTO points VALUES('other','Other',2); INSERT INTO managers VALUES(2,'Other manager','M2',''); INSERT INTO partners VALUES(2,'Other groomer','P2','other',0.15,''); INSERT INTO salon_owners VALUES(2,'Other owner','O2','other',0.05); INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate) VALUES(4,2,'other','Other',0.07)");
  insert.run(1005,'OTHER',10000,0.9,2,'other','paid','none',0);
  const referral=db.prepare("INSERT INTO referral_bonus_payouts(role,manager_point_id,recipient_id,recipient_name,point_name,amount) VALUES(?,?,?,'Recipient','Archived',?)");
  const launch=db.prepare("INSERT INTO manager_launch_bonus_payouts(manager_point_id,manager_id,paid_at,amount) VALUES(?,?,'2026-11-01',?)");
  for(let n=0;n<400;n++){
    launch.run(1000+n,1,1000);
    for(const role of ['owner','partner'])referral.run(role,1000+n,1,1000);
  }
  launch.run(2000,2,90000);
  for(const role of ['owner','partner'])referral.run(role,2000,2,90000);
  for(const [role,rate,commission,expectedUnpaid,expectedPaidNet,expectedBonus] of [
    ['partner',0.15,150,17038,120,401500],
    ['owner',0.05,50,5763,40,401500],
    ['manager',0.07,70,8018,56,404000],
  ]){
    const table=role==='manager'?'manager_commission_payouts':role+'_payouts';
    const items=role==='manager'?'manager_commission_payout_items':role+'_payout_items';
    db.prepare('INSERT INTO '+table+'(id,'+role+'_id) VALUES(1,1)').run();
    const item=db.prepare('INSERT INTO '+items+'(payout_id,order_id,order_code,commission_amount'+(role==='manager'?',commission_rate':'')+') VALUES(1,?,?,?'+(role==='manager'?',?':'')+')');
    item.run(1,'PAID-PARTIAL',commission,...(role==='manager'?[rate]:[]));
    const fullCommission=Math.round(200*rate);
    item.run(2,'PAID-FULL',fullCommission,...(role==='manager'?[rate]:[]));
    db.prepare("INSERT INTO payout_reports(role,recipient_id,payout_id,snapshot_json) VALUES(?,1,1,?)")
      .run(role,JSON.stringify({items:[{order_code:'PAID-PARTIAL',amount:commission,rate},{order_code:'PAID-FULL',amount:fullCommission,rate}]}));
    db.prepare("INSERT INTO commission_refund_offsets(role,recipient_id,original_item_id,original_payout_id,order_code,payout_id,amount,refunded_amount) VALUES(?,1,1,1,'PAID-PARTIAL',9,5,200)").run(role);
    const old=getBonuses(db,role,1);
    assert.equal([...old.pending,...old.paid].reduce((sum,row)=>sum+Number(row.amount||0),0),expectedBonus);
    assert.equal(getLifetimeBonusTotal(db,role,1),expectedBonus);
    if(role!=='manager')assert.equal(old.held.length,1);
    const stats={unpaidIterators:0,bonusIterators:0,unpaidRows:0,bonusRows:0};
    const counted={prepare(sql){
      const statement=db.prepare(sql);
      const unpaid=sql.includes(' AS rate')&&sql.includes('i.id IS NULL');
      const bonus=/SELECT bp\.amount FROM (referral_bonus_payouts|manager_launch_bonus_payouts) bp/.test(sql);
      if(!unpaid&&!bonus){
        assert.doesNotMatch(sql,/SELECT bp\.\*/, 'lifetime calculation must not load full paid bonus history');
        return statement;
      }
      return {
        all(){assert.fail('historical rows must not be materialized');},
        *iterate(...args){
          stats[unpaid?'unpaidIterators':'bonusIterators']++;
          for(const row of statement.iterate(...args)){
            stats[unpaid?'unpaidRows':'bonusRows']++;
            if(bonus)assert.deepEqual(Object.keys(row),['amount']);
            yield row;
          }
        }
      };
    }};
    assert.equal(calculateLifetimeEarnings(counted,role,1),expectedUnpaid+expectedPaidNet+expectedBonus);
    assert.deepEqual(stats,{unpaidIterators:1,bonusIterators:1,unpaidRows:751,bonusRows:400});
    assert.equal(calculateLifetimeEarnings(db,role,999),0);
    db.prepare("UPDATE orders SET refunded_amount=250,refund_status='refunded' WHERE id=1003").run();
    assert.equal(calculateLifetimeEarnings(db,role,1),expectedUnpaid+expectedPaidNet+expectedBonus-Math.round(250*rate));
    db.prepare("UPDATE orders SET refunded_amount=0,refund_status='none' WHERE id=1003").run();
  }
  assert.equal(calculateLifetimeEarnings(db,'invalid',1),null);
  assert.equal(calculateLifetimeEarnings(db,'partner',0),null);
});
