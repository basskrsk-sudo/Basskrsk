'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {project}=require('./advance-payout-projection');
test('cash due excludes advance and respects cumulative refunds',()=>{
 const order={id:1,commission_amount:150};
 const a={order_id:1,commission:150,covered:100,refunded:0};
 assert.equal(project(order,a).commission_amount,50);
 assert.equal(project(order,{...a,refunded:30}).commission_amount,20);
 assert.equal(project(order,{...a,refunded:80}).commission_amount,0);
 assert.equal(project(order,{...a,refunded:150}).advance_covered,0);
 assert.equal(project(order,null),order);
 assert.throws(()=>project(order,{...a,order_id:2}));
});

test('projection fetches only requested orders and preserves other recipients',()=>{
 const {DatabaseSync}=require('node:sqlite');
 const db=new DatabaseSync(':memory:');
 require('./advance-ledger').initialize(db);
 db.exec("INSERT INTO partner_advance_accounts(role,recipient_id) VALUES('partner',7),('partner',8); INSERT INTO partner_advance_allocations(role,order_id,recipient_id,commission,covered) VALUES('partner',1,7,150,100),('partner',2,8,150,100);");
 const orders=Array.from({length:130},(_,i)=>({id:i+1,commission_amount:150}));
 const result=require('./advance-payout-projection').projectOrders(db,'partner',7,orders);
 assert.equal(result[0].commission_amount,50);
 assert.equal(result[1].commission_amount,150);
 assert.equal(result[129].commission_amount,150);
 assert.deepEqual(require('./advance-payout-projection').previewCashDue(db,'partner',7,orders),{cash:19400,covered:100});
 db.close();
});
