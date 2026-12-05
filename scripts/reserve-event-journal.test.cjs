'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {paidEvent,recordPaid,attemptEvent}=require('./reserve-event-journal.cjs');
const payment={id:'payment-123456',test:true,status:'succeeded',paid:true,amount:{currency:'RUB',value:'250.00'},metadata:{source:'hvostmarket_emergency_v2',emergency_order:'EM-'+'a'.repeat(32),point_id:'p1',partner_id:'7',items:'[["10",1,25000]]'}};
test('only confirmed reserve payments, correct environment and no refunds',()=>{
 assert.equal(paidEvent(payment,true).partnerId,'7');
 assert.equal(paidEvent(payment,false),null);
 assert.equal(paidEvent({...payment,status:'pending'},true),null);
 assert.equal(paidEvent({...payment,refunded_amount:{value:'1.00'}},true),null);
 assert.equal(paidEvent({...payment,metadata:{source:'main'}},true),null);
});
test('repeated payment uses same durable key',async()=>{
 const rows=new Map();const store={async insertIfAbsent(k,v){if(rows.has(k))return false;rows.set(k,v);return true;}};
 assert.equal(await recordPaid(store,payment,true),true);
 assert.equal(await recordPaid(store,payment,true),false);
 assert.equal(rows.size,1);
});
test('attempt event excludes customer contact data',()=>{
 const e=attemptEvent(payment.metadata.emergency_order,{point:'Salon',email:'private@example.com',amount:'250.00'});
 assert.equal(e.email,undefined);
 assert.equal(e.key,'attempt:'+payment.metadata.emergency_order);
});
