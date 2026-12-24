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
