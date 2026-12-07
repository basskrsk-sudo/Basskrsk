'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {salePartnerReward}=require('./partner-club-sale-reward');
function fixture(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE partners(id INTEGER PRIMARY KEY,commission_rate REAL); INSERT INTO partners VALUES(3,0.2);"+
    "CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,point_id TEXT,active INTEGER,commission_rate REAL); INSERT INTO salon_owners VALUES(1,'p',1,0.05),(2,'p',0,0.9);"+
    "CREATE TABLE partner_payout_items(order_id INTEGER UNIQUE,commission_amount INTEGER);"+
    "CREATE TABLE owner_payout_items(order_id INTEGER UNIQUE,commission_amount INTEGER);");
  const order={id:1,status:'paid',point_id:'p',partner_id:3,total:250,commission_rate:0.15};
  return {db,order};
}
test('uses saved groomer rate, active owner rate, and separately rounds each commission',t=>{
  const {db,order}=fixture(t);
  assert.equal(salePartnerReward(db,order),51); // 38 + 13, not rounded combined 50
  assert.equal(salePartnerReward(db,{...order,commission_rate:null}),63); // legacy fallback
  assert.equal(salePartnerReward(db,{...order,commission_rate:0}),13);
  assert.equal(salePartnerReward(db,{...order,partner_id:null}),13);
  assert.equal(salePartnerReward(db,{...order,point_id:null,partner_id:null}),0);
  assert.equal(salePartnerReward(db,{...order,status:'pending'}),0);
});
test('existing recorded commission is respected and is not added a second time',t=>{
  const {db,order}=fixture(t);
  db.exec('INSERT INTO partner_payout_items VALUES(1,42); INSERT INTO owner_payout_items VALUES(1,11)');
  assert.equal(salePartnerReward(db,order),53);
});
