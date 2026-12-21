'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {periods,validateOperationalReport}=require('./owner-operational-contract.cjs');
const {collectOperationalReport}=require('./owner-operational-data.cjs');
const now=new Date('2026-12-21T06:00:00.000Z');
function fixture(){
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE partners(id INTEGER PRIMARY KEY,commission_rate REAL); CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT,commission_rate REAL,active INTEGER); CREATE TABLE orders(id INTEGER PRIMARY KEY,point_id TEXT,partner_id INTEGER,commission_rate REAL,total REAL,status TEXT,created_at TEXT,refund_status TEXT,refunded_amount REAL); CREATE INDEX idx_orders_status_created ON orders(status,created_at,id); CREATE TABLE points(id TEXT PRIMARY KEY,active INTEGER,is_hub INTEGER); CREATE TABLE partner_payout_items(order_id INTEGER,commission_amount REAL); CREATE TABLE owner_payout_items(order_id INTEGER,commission_amount REAL); CREATE TABLE product_variants(id INTEGER PRIMARY KEY,price REAL,cost_price REAL); CREATE TABLE order_items(order_id INTEGER,variant_id INTEGER,qty INTEGER,price REAL); INSERT INTO points VALUES('a',1,0),('b',1,0),('c',1,0),('hub',1,1),('old',0,0); INSERT INTO orders VALUES(1,'a',NULL,NULL,2500,'paid','2026-12-13 17:00:00','refunded',500),(2,'a',NULL,NULL,100,'paid','2026-12-14 08:00:00','refunded',100),(3,'b',NULL,NULL,100,'paid','2026-12-15 10:00:00','none',0),(4,NULL,NULL,NULL,100,'paid','2026-12-18 10:00:00','none',0),(5,'b',NULL,NULL,100,'paid','2026-12-10 10:00:00','none',0),(6,'b',NULL,NULL,999,'pending','2026-12-15 10:00:00','none',0),(7,'b',NULL,NULL,777,'paid','2026-12-20 17:00:00','none',0),(8,'b',NULL,NULL,888,'paid','2026-12-21 06:00:00','none',0);");
  return db;
}
test('completed calendar windows use Krasnoyarsk across month boundaries',()=>{
  const p=periods(now);
  assert.deepEqual(p.week.current_period,{start:'2026-12-14',end:'2026-12-20'});
  assert.deepEqual(p.decade.current_period,{start:'2026-12-11',end:'2026-12-20'});
  assert.deepEqual(periods(new Date('2027-01-01T00:00:00Z')).decade.current_period,{start:'2026-12-21',end:'2026-12-31'});
  assert.deepEqual(periods(new Date('2027-03-01T00:00:00Z')).decade.current_period,{start:'2027-02-21',end:'2027-02-28'});
});
test('read-only aggregate reconciles refunds, excluded unpaid orders, boundary and 2000 RUB coverage',()=>{
  const db=fixture();
  try{
    db.exec('PRAGMA query_only=ON');
    const r=collectOperationalReport(db,now,{manager_commission_percent:0,acquiring_percent:0,logistics_percent:0});
    assert.deepEqual(r.week.current,{revenue:2200,orders:3,active_points:2,profit_with_point:903,unassigned_orders:1});
    assert.equal(r.week.previous.revenue,100);
    assert.equal(r.decade.current.revenue,2200);
    assert.equal(r.decade.previous.revenue,100);
    assert.deepEqual(r.coverage,{threshold_rub:2000,total:3,covered:1,below:2,zero:1});
    assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n,8);
    for(const change of [x=>x.week.current.phone='1234567890',x=>x.coverage.covered=5,x=>x.week.current_period.end='2026-12-21',x=>x.decade.current.orders=-1]){
      const x=structuredClone(r);change(x);assert.throws(()=>validateOperationalReport(x));
    }
  }finally{db.close();}
});
