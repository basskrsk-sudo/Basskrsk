'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-report-query-efficiency-'));
const db = require('./db');

const now = new Date('2026-11-12T12:00:00.000Z');
const products = [
  Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)")
    .run('report-fast-liver','Report Treat 1','treats','🐾','Unit test','[]').lastInsertRowid),
  Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES(?,?,?,?,?,?,1)")
    .run('report-fast-heart','Report Treat 2','treats','🐾','Unit test','[]').lastInsertRowid),
];
const variant = Number(db.prepare(
  'INSERT INTO product_variants(product_id,weight,price,cost_price,active) VALUES(?,?,?,?,1)'
).run(products[0],'50 г',250,90).lastInsertRowid);
const inactiveVariant = Number(db.prepare(
  'INSERT INTO product_variants(product_id,weight,price,cost_price,active) VALUES(?,?,?,?,0)'
).run(products[1],'100 г',500,190).lastInsertRowid);

for (let i=0; i<70; i++) {
  const id='report-fast-'+i;
  db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,0)')
    .run(id,'Report Point '+String(i).padStart(3,'0'),'Красноярск','🏪',i===69?0:1);
  if (i<69) {
    db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)')
      .run(variant,id,i%4);
    db.prepare('INSERT INTO stock(variant_id,point_id,qty) VALUES(?,?,?)')
      .run(inactiveVariant,id,12);
  }
}
function order(code, point, when, total, status='paid', refunded=0, phone='79998887766') {
  const id=db.prepare(
    'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,'+
    'subtotal,total,payment_method,status,refund_status,refunded_amount,created_at,commission_rate) '+
    'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(code,'Report customer',phone,'Report Point',point,total,total,
    'sbp',status,refunded>=total?'refunded':refunded?'partial':'none',
    refunded,when,0.15).lastInsertRowid;
  db.prepare('INSERT INTO order_items(order_id,name,weight,price,qty) VALUES(?,?,?,?,?)')
    .run(id,'Report Treat 1','50 г',total,1);
}
order('RPT-EARLY','report-fast-0','2026-10-29 09:00:00',200);
order('RPT-PREV','report-fast-1','2026-10-31 09:00:00',150);
order('RPT-CURRENT-1','report-fast-0','2026-11-03 09:00:00',300);
order('RPT-CURRENT-2','report-fast-1','2026-11-04 09:00:00',450,'paid',50);
order('RPT-REFUND','report-fast-1','2026-11-05 09:00:00',400,'paid',400);
order('RPT-PENDING','report-fast-2','2026-11-05 11:00:00',1000,'pending');
order('RPT-CURRENT-3','report-fast-3','2026-11-06 12:00:00',220,'paid',0,'79135553322');


test('business founder monthly sales are grouped in SQL without six full order loads', () => {
  const founderRoute=fs.readFileSync(path.join(__dirname,'routes-business-founders.js'),'utf8');
  const month=founderRoute.split('function monthHistory(now) {')[1]
    .split('function pointRanking(pointSales) {')[0];
  assert.match(month,/GROUP BY month/);
  assert.doesNotMatch(month,/ordersInRange\(/);
  assert.match(month,/strftime\('%Y-%m', created_at, '\+7 hours'\)/);
});


test('legacy point profit aggregates catalog costs in two reads without changing historical rules',()=>{
  const {computePointProfitSoFar}=require('./bonus-logic');
  const point='profit-batch-fixture';
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)').run(point,point,'Test','P');
  const insert=db.prepare('INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status,refund_status,refunded_amount,commission_rate) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  function add(code,total,method,status,refund,refunded,rate){
    return Number(insert.run(code,'Buyer','79998887766',point,point,total,total,method,status,refund,refunded,rate).lastInsertRowid);
  }
  const paid=add('PROFIT-BATCH-A',1000,'sbp','paid','none',0,0.10);
  const partial=add('PROFIT-BATCH-B',500,'card','paid','partial',100,null);
  const pending=add('PROFIT-BATCH-C',2000,'sbp','pending','none',0,0.15);
  const refunded=add('PROFIT-BATCH-D',1000,'sbp','paid','refunded',1000,0.15);
  const item=db.prepare('INSERT INTO order_items(order_id,variant_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,?,?)');
  item.run(paid,variant,'Report Treat 1','50 г',250,2,0);
  item.run(paid,inactiveVariant,'Report Treat 2','100 г',500,1,0);
  item.run(paid,null,'Report Treat 1','50 г',250,1,0);
  item.run(paid,null,'Unknown historical item','50 г',500,2,0);
  item.run(paid,variant,'Custom ignored','50 г',250,20,1);
  item.run(pending,variant,'Report Treat 1','50 г',250,20,0);
  item.run(refunded,variant,'Report Treat 1','50 г',250,20,0);
  // A partial refund with the older non-'refunded' status is treated as
  // gross by this legacy calculation. Keep its separate contract.
  item.run(partial,null,'Uncatalogued','1 шт.',500,1,0);
  const original=db.prepare,sql=[];
  db.prepare=function(q){sql.push(String(q));return Reflect.apply(original,this,[q]);};
  try{
    assert.equal(computePointProfitSoFar(point,0.15,0.07),740.5);
    assert.equal(sql.length,2,JSON.stringify(sql));
    assert.match(sql[1],/SUM\(oi.qty/);
    assert.doesNotMatch(sql[1],/oi.order_id IN/);
    original.call(db,'UPDATE product_variants SET cost_price=95 WHERE id=?').run(variant);
    sql.length=0;
    assert.equal(computePointProfitSoFar(point,0.15,0.07),725.5);
    assert.equal(sql.length,2);
    sql.length=0;
    assert.equal(computePointProfitSoFar('no-profit-fixture',0.15,0.07),0);
    assert.equal(sql.length,1);
  }finally{
    db.prepare=original;
    db.prepare('UPDATE product_variants SET cost_price=90 WHERE id=?').run(variant);
  }
});

