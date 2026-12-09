'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
// Older Amvera overrides must not silently restore the 15-minute policy.
process.env.RESERVATION_TTL_MINUTES='15';
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-one-minute-stock-'));
process.env.DATA_DIR=directory;
const db=require('./db');
const {getBonesBalance,consumeReservedBones,releaseReservedBones,spendBones,awardBones}=require('./bones');
const {
  RESERVATION_TTL_MINUTES,newReservationExpiry,withImmediateTransaction,
  reserveForOrder,releaseOrderReservation,consumeOrderReservation,
} = require('./reservations');

db.prepare('INSERT INTO products(id,slug,name,category,icon,desc,comp,active) VALUES (1,?,?,?,?,?,?,1)')
  .run('reservation-1m-lung','Лёгкое','treats','🐾','Лакомство','[]');
db.prepare('INSERT INTO product_variants(id,product_id,weight,price) VALUES(1,1,?,?)')
  .run('50 г',250);
db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)')
  .run('reservation-1m-point','Салон Тест','Красноярск','🐾');
db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(1,?,2)')
  .run('reservation-1m-point');

let seq=0;
function createReservedOrder(bonesCustomerId=null,bonesAmount=0,phone='79139990001') {
  return withImmediateTransaction(()=>{
    const info=db.prepare(
      "INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,"+
      "status,reservation_status,reservation_expires_at,inventory_source_type,inventory_source_id,bones_used) "+
      "VALUES(?,?,?,?,?,?,?,?,'pending','active',?,'point',?,?)"
    ).run('ORDER-ONE-MIN-'+(++seq),'Клиент',phone,
      'Салон Тест','reservation-1m-point',250,250-bonesAmount,'sbp',
      newReservationExpiry(),'reservation-1m-point',bonesAmount);
    const id=Number(info.lastInsertRowid);
    db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,?,0)')
      .run(id,1,'Лёгкое','50 г',250,1);
    reserveForOrder(id,{type:'point',id:'reservation-1m-point'},[
      {variantId:1,name:'Лёгкое',weight:'50 г',price:250,qty:1}
    ],bonesCustomerId,bonesAmount);
    return id;
  });
}
function qty(){
  return db.prepare('SELECT qty FROM stock WHERE variant_id=1 AND point_id=?')
    .get('reservation-1m-point').qty;
}
test('exactly one-minute reserve regardless of legacy production override',()=>{
  assert.equal(RESERVATION_TTL_MINUTES,1);
  const now=Date.now();
  const end=Date.parse(newReservationExpiry().replace(' ','T')+'Z');
  assert.ok(end-now>58000&&end-now<=60000,
    'expires in one minute (SQLite has one-second precision)');
});
test('confirmed canceled payment releases stock exactly once',()=>{
  const id=createReservedOrder();
  assert.equal(qty(),1);
  const result=releaseOrderReservation(id,'failed','YooKassa canceled payment');
  assert.equal(result.released,true);
  assert.equal(qty(),2);
  const order=db.prepare('SELECT status,reservation_status FROM orders WHERE id=?').get(id);
  assert.deepEqual({...order},{status:'failed',reservation_status:'released'});
  assert.equal(releaseOrderReservation(id).released,false);
  assert.equal(qty(),2,'no double stock restoration');
});
test('paid order consumes stock rather than releasing it',()=>{
  const id=createReservedOrder();
  assert.equal(qty(),1);
  assert.equal(consumeOrderReservation(id).consumed,true);
  assert.equal(qty(),1);
  const row=db.prepare('SELECT status,reservation_status FROM orders WHERE id=?').get(id);
  assert.deepEqual({...row},{status:'paid',reservation_status:'consumed'});
  assert.equal(releaseOrderReservation(id).released,false,'paid stock stays sold');
  assert.equal(qty(),1);
});

function ledger(id){
  return db.prepare('SELECT amount,type FROM bone_transactions WHERE order_id=? ORDER BY id').all(id).map(row=>({...row}));
}
function customer(phone,amount){
  const id=Number(db.prepare('INSERT INTO customers(phone) VALUES(?)').run(phone).lastInsertRowid);
  withImmediateTransaction(()=>awardBones(id,amount,'gift','Test balance'));
  return id;
}
function assertIndexed(sql,params,index){
  const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...params);
  assert.ok(plan.some(row=>row.detail.includes('SEARCH')&&row.detail.includes(index)),JSON.stringify(plan));
  assert.ok(!plan.some(row=>row.detail.includes('SCAN bone_transactions')||row.detail.includes('USE TEMP B-TREE')),JSON.stringify(plan));
}
test('active reservation transitions and recent customer history use targeted indexes',()=>{
  const customerId=customer('79139990002',100);
  const other=customer('79139990003',100);
  withImmediateTransaction(()=>{
    const insert=db.prepare("INSERT INTO bone_transactions(customer_id,amount,type) VALUES(?,1,'gift')");
    for(let i=0;i<300;i++)insert.run(other);
    db.prepare('UPDATE customers SET bones_balance=bones_balance+300 WHERE id=?').run(other);
  });
  const sql="SELECT id FROM bone_transactions WHERE order_id=? AND type='reserve' ORDER BY id DESC LIMIT 1";
  assertIndexed(sql,[1],'idx_bone_transactions_active_reserve');
  assertIndexed("UPDATE bone_transactions SET type='spend' WHERE id=("+sql+") AND type='reserve' RETURNING amount",[1],'idx_bone_transactions_active_reserve');
  assertIndexed('SELECT amount,type,description,created_at FROM bone_transactions WHERE customer_id=? ORDER BY id DESC LIMIT 50',[customerId],'idx_bone_transactions_customer_latest');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bone_transactions WHERE customer_id=?').get(customerId).n,1);
});
test('cancellation restores reserved bones exactly once and rollback preserves the ledger',()=>{
  const phone='79139990004',id=customer(phone,50);
  const before=qty(),order=createReservedOrder(id,25,phone);
  assert.equal(getBonesBalance(id),25);
  assert.deepEqual(ledger(order),[{amount:-25,type:'reserve'}]);
  assert.throws(()=>withImmediateTransaction(()=>{
    assert.equal(releaseReservedBones(order),25);
    assert.equal(getBonesBalance(id),50);
    throw Error('rollback test');
  }),/rollback test/);
  assert.equal(getBonesBalance(id),25);
  assert.deepEqual(ledger(order),[{amount:-25,type:'reserve'}]);
  assert.equal(releaseOrderReservation(order,'failed','Canceled').released,true);
  assert.equal(qty(),before);
  assert.equal(getBonesBalance(id),50);
  assert.deepEqual(ledger(order),[{amount:-25,type:'reserve_released'},{amount:25,type:'release'}]);
  assert.equal(releaseOrderReservation(order).released,false);
  assert.equal(withImmediateTransaction(()=>releaseReservedBones(order)),0);
  assert.equal(withImmediateTransaction(()=>consumeReservedBones(order)),0);
  assert.equal(getBonesBalance(id),50);
  assert.equal(ledger(order).length,2);
});
test('verified payment consumes the reserve once without debiting the balance again',()=>{
  const phone='79139990005',id=customer(phone,50);
  const before=qty(),order=createReservedOrder(id,20,phone);
  assert.equal(getBonesBalance(id),30);
  assert.throws(()=>withImmediateTransaction(()=>{
    assert.equal(consumeReservedBones(order),20);
    throw Error('rollback test');
  }),/rollback test/);
  assert.deepEqual(ledger(order),[{amount:-20,type:'reserve'}]);
  assert.equal(consumeOrderReservation(order).consumed,true);
  assert.equal(qty(),before-1);
  assert.equal(getBonesBalance(id),30);
  assert.deepEqual(ledger(order),[{amount:-20,type:'spend'}]);
  assert.equal(consumeOrderReservation(order).consumed,false);
  assert.equal(releaseOrderReservation(order).released,false);
  assert.equal(withImmediateTransaction(()=>consumeReservedBones(order)),0);
  assert.equal(withImmediateTransaction(()=>releaseReservedBones(order)),0);
  assert.equal(getBonesBalance(id),30);
  assert.equal(ledger(order).length,1);
});
test('insufficient bones roll back the entire stock/order reservation, legacy partial spend is unchanged',()=>{
  db.prepare('UPDATE stock SET qty=2 WHERE variant_id=1 AND point_id=?').run('reservation-1m-point');
  const phone='79139990006',id=customer(phone,5);
  const before=qty(),orders=db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  assert.throws(()=>createReservedOrder(id,10,phone),e=>e.code==='BONES_UNAVAILABLE');
  assert.equal(qty(),before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,orders);
  assert.equal(getBonesBalance(id),5);
  assert.equal(withImmediateTransaction(()=>spendBones(id,10,null,'Legacy checkout')),5);
  assert.equal(getBonesBalance(id),0);
  assert.equal(withImmediateTransaction(()=>spendBones(id,1,null,'Legacy checkout')),0);
  assert.deepEqual(db.prepare('SELECT amount,type FROM bone_transactions WHERE customer_id=? ORDER BY id').all(id).map(row=>({...row})),[{amount:5,type:'gift'},{amount:-5,type:'spend'}]);
});

test('cancellation batches repeated stock lines and rolls back a failed restoration',()=>{
  db.prepare('UPDATE stock SET qty=3 WHERE variant_id=1 AND point_id=?').run('reservation-1m-point');
  const id=createReservedOrder();
  // Simulate a second recorded line reserved by the same order.
  db.prepare('UPDATE stock SET qty=qty-1 WHERE variant_id=1 AND point_id=?').run('reservation-1m-point');
  db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,?,0)').run(id,1,'Lung','50 g',250,1);
  assert.equal(qty(),1);
  db.exec("CREATE TRIGGER reject_batch BEFORE INSERT ON stock BEGIN SELECT RAISE(ABORT,'restore failed'); END");
  try{
    assert.throws(()=>releaseOrderReservation(id),/restore failed/);
    assert.equal(qty(),1);
    assert.equal(db.prepare('SELECT reservation_status FROM orders WHERE id=?').get(id).reservation_status,'active');
  }finally{db.exec('DROP TRIGGER reject_batch');}
  const orig=db.prepare,sql=[];
  db.prepare=function(q){sql.push(q);return orig.call(this,q);};
  let result;
  try{result=releaseOrderReservation(id);}finally{db.prepare=orig;}
  assert.equal(result.released,true);
  assert.equal(result.order.reservation_status,'released');
  assert.equal(qty(),3);
  assert.equal(sql.filter(q=>q.startsWith('INSERT INTO stock (')).length,1);
  assert.equal(sql.filter(q=>q==='SELECT * FROM orders WHERE id = ?').length,1);
  assert.equal(releaseOrderReservation(id).released,false);
  assert.equal(qty(),3);
});
test('payment returns updated order and rolls back if accounting fails',()=>{
  const id=createReservedOrder();
  assert.throws(()=>consumeOrderReservation(id,{onPaid(row){assert.equal(row.status,'paid');throw Error('rollback accounting');}}),/rollback accounting/);
  assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(id).status,'pending');
  let calls=0;
  const result=consumeOrderReservation(id,{onPaid(row){calls++;assert.equal(row.reservation_status,'consumed');return true;}});
  assert.equal(result.order.status,'paid');
  assert.equal(result.afterPaid,true);
  assert.equal(consumeOrderReservation(id).consumed,false);
  assert.equal(calls,1);
});
test.after(()=>{
  try{db.close()}catch(_){}
  fs.rmSync(directory,{force:true,recursive:true});
});
