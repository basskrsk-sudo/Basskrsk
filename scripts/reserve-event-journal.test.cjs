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

test('period discovery lists only real reserve candidates and flags invalid and repeated orders without revealing contact data',async()=>{
 const {listReservePayments}=require('./reserve-event-journal.cjs');
 const from='2025-01-01T00:00:00Z',to='2025-01-02T00:00:00Z',shop='1409606';
 const p={...payment,test:false,recipient:{account_id:shop},created_at:'2025-01-01T12:00:00Z',receipt_registration:'succeeded',
   metadata:{...payment.metadata,catalog_version:'a'.repeat(24)},customer:{email:'private@example.com'}};
 const repeat={...p,id:'payment-duplicate-123'};
 const missing={...p,id:'payment-missing-123',metadata:{...p.metadata,emergency_order:'EM-'+'b'.repeat(32)}};
 const refund={...p,id:'payment-refund-123',refunded_amount:{currency:'RUB',value:'1.00'},metadata:{...p.metadata,emergency_order:'EM-'+'c'.repeat(32)}};
 const invalid={...p,id:'payment-invalid-123',metadata:{...p.metadata,emergency_order:'private@example.com'}};
 const calls=[];
 const rows=await listReservePayments(async path=>{
   calls.push(path);
   const q=new URLSearchParams(path.split('?')[1]);assert.equal(q.get('status'),'succeeded');assert.equal(q.get('created_at.gte'),from);
   return q.has('cursor')?{type:'list',items:[repeat,missing,refund,invalid]}:
     {type:'list',items:[p,{...p,test:true},{...p,metadata:{source:'main'}}],next_cursor:'page2'};
 },{shop,from,to});
 assert.equal(calls.length,2);assert.equal(rows.length,5);
 assert.equal(rows.find(r=>r.paymentId===missing.id).eligible,true);
 assert.equal(rows.find(r=>r.paymentId===missing.id).amount,'250.00');
 for(const id of [p.id,repeat.id]){
   const row=rows.find(r=>r.paymentId===id);assert.equal(row.multiplePayments,true);assert.equal(row.eligible,false);assert.equal(row.reason,'multiple_payments');
 }
 assert.equal(rows.find(r=>r.paymentId===refund.id).reason,'not_eligible');
 assert.equal(rows.find(r=>r.paymentId===invalid.id).order,null);
 assert.equal(rows.find(r=>r.paymentId===invalid.id).reason,'invalid_metadata');
 assert.ok(!JSON.stringify(rows).includes('private@example.com'));
});
test('period discovery rejects incomplete, malformed or oversized reports instead of silently truncating',async()=>{
 const {listReservePayments}=require('./reserve-event-journal.cjs');
 const params={shop:'1409606',from:'2025-01-01T00:00:00Z',to:'2025-01-02T00:00:00Z'};
 const p={...payment,test:false,recipient:{account_id:params.shop},created_at:'2025-01-01T12:00:00Z',metadata:{...payment.metadata,catalog_version:'a'.repeat(24)}};
 let calls=0;
 await assert.rejects(listReservePayments(async()=>{calls++;return {type:'list',items:[],next_cursor:'page'+calls};},params),/range_too_large/);
 assert.equal(calls,2);
 await assert.rejects(listReservePayments(async()=>({type:'list',items:[p,p]}),params),/provider_response/);
 await assert.rejects(listReservePayments(async()=>({type:'list',items:[{...p,created_at:'2024-01-01T00:00:00Z'}]}),params),/provider_response/);
 await assert.rejects(listReservePayments(async()=>({type:'list',items:Array.from({length:21},(_,i)=>({...p,id:'payment-report-'+i}))}),params),/range_too_large/);
 await assert.rejects(listReservePayments(async()=>{throw Error('unexpected');},{...params,to:'2025-01-03T00:00:00Z'}),/invalid_range/);
 assert.deepEqual(await listReservePayments(async()=>({type:'list',items:[]}),params),[]);
});
