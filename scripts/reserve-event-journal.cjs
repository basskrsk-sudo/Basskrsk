'use strict';
// Storage-independent reconciliation contract. The adapter must implement atomic
// insert-if-absent and conditional updates using durable storage, not memory.
function paidEvent(payment,expectedTest,expectedSource="hvostmarket_emergency_v2"){
  if(expectedSource!=="hvostmarket_emergency_v2"&&!(expectedTest===true&&expectedSource==="hvostmarket_emergency_staging_v1"))throw Error("Invalid payment source");
  if(payment?.metadata?.source!==expectedSource||payment.test!==expectedTest||payment.status!=="succeeded"||payment.paid!==true)return null;
  if(!/^[a-zA-Z0-9-]{10,100}$/.test(payment.id||"")||!/^EM-[a-f0-9]{32}$/.test(payment.metadata.emergency_order||"")||payment.amount?.currency!=="RUB"||!/^\d+\.\d{2}$/.test(payment.amount.value||"")||Number(payment.amount.value)<=0)throw Error("Invalid reserve payment");
  if(payment.refunded_amount&&Number(payment.refunded_amount.value)!==0)return null;
  return {key:"paid:"+payment.id,paymentId:payment.id,order:payment.metadata.emergency_order,pointId:payment.metadata.point_id,partnerId:payment.metadata.partner_id||null,advisorSource:payment.metadata.advisor_source||null,amount:payment.amount.value,items:JSON.parse(payment.metadata.items),catalogVersion:payment.metadata.catalog_version};
}
async function recordPaid(store,payment,expectedTest){
  const event=paidEvent(payment,expectedTest);
  if(!event)return false;
  return store.insertIfAbsent(event.key,event);
}
function attemptEvent(code,order){
  if(!/^EM-[a-f0-9]{32}$/.test(code))throw Error("Invalid reserve order");
  return {key:"attempt:"+code,order:code,point:order.point,advisor:order.advisor,items:order.items,amount:order.amount};
}
// Strict provider-side validation for a manually reconciled live reserve payment.
// Never use checkout prices from the current catalog to reinterpret a past sale.
function reconcilePayment(payment,{shop,order,paymentId}){
  if(shop!=='1409606'||String(payment?.recipient?.account_id||'')!==shop||
     payment?.metadata?.emergency_order!==order||
     (paymentId!==undefined&&payment.id!==paymentId))throw Error('payment_identity');
  const event=paidEvent(payment,false);
  if(!event)throw Error('not_eligible');
  if(payment.refunded_amount&&(payment.refunded_amount.currency!=='RUB'||payment.refunded_amount.value!=='0.00'))throw Error('not_eligible');
  const validId=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(s);
  if(!validId(event.pointId)||(event.partnerId!==null&&(typeof event.partnerId!=='string'||!/^\d{1,20}$/.test(event.partnerId)))||
     (event.advisorSource!==null&&!validId(event.advisorSource))||
     typeof event.catalogVersion!=='string'||!/^[a-f0-9]{24}$/.test(event.catalogVersion))throw Error('invalid_metadata');
  if(!Array.isArray(event.items)||event.items.length<1||event.items.length>5)throw Error('invalid_items');
  const seen=new Set();let total=0;
  for(const item of event.items){
    if(!Array.isArray(item)||item.length!==3||!validId(item[0])||seen.has(item[0])||
       !Number.isSafeInteger(item[1])||item[1]<1||item[1]>20||
       !Number.isSafeInteger(item[2])||item[2]<1||item[2]>2000000)throw Error('invalid_items');
    seen.add(item[0]);total+=item[1]*item[2];
  }
  if(total<100||total>2000000||(total/100).toFixed(2)!==event.amount)throw Error('amount_mismatch');
  if(typeof payment.created_at!=='string'||!Number.isFinite(Date.parse(payment.created_at)))throw Error('invalid_timestamp');
  const receipt=['pending','succeeded','canceled'].includes(payment.receipt_registration)?payment.receipt_registration:null;
  const preview={...event,createdAt:new Date(payment.created_at).toISOString(),receiptRegistration:receipt};
  const fingerprint=require('node:crypto').createHash('sha256').update(JSON.stringify(preview)).digest('hex');
  return {event,preview,fingerprint};
}
// Only search a bounded time range and exact emergency order. Never return
// unrelated main-store transactions, raw provider objects or customer data.
function validateReconcileRange(from,to){
  if(typeof from!=='string'||typeof to!=='string'||
     !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(to))throw Error('invalid_range');
  const start=Date.parse(from),end=Date.parse(to);
  if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end||end-start>86400000||end>Date.now()+60000||
     new Date(start).toISOString().replace('.000Z','Z')!==from||new Date(end).toISOString().replace('.000Z','Z')!==to)throw Error('invalid_range');
  return {start,end};
}
async function findReservePayment(get,{order,from,to}){
  if(typeof order!=='string'||!/^EM-[a-f0-9]{32}$/.test(order))throw Error('invalid_range');
  const {start,end}=validateReconcileRange(from,to);
  const q=new URLSearchParams({'created_at.gte':from,'created_at.lt':to,status:'succeeded',limit:'100'});
  const matches=new Map(),cursors=new Set();
  for(let i=0;i<2;i++){
    const page=await get('/payments?'+q.toString());
    if(page?.type!=='list'||!Array.isArray(page.items)||page.items.length>100)throw Error('provider_response');
    for(const p of page.items){
      if(p?.metadata?.source!=='hvostmarket_emergency_v2'||p.metadata.emergency_order!==order||p.test!==false)continue;
      if(typeof p.id!=='string'||! /^[a-zA-Z0-9-]{10,100}$/.test(p.id))throw Error('provider_response');
      if(!Number.isFinite(Date.parse(p.created_at))||Date.parse(p.created_at)<start||Date.parse(p.created_at)>=end)throw Error('provider_response');
      matches.set(p.id,p.id);
    }
    const next=page.next_cursor;
    if(next===undefined||next===null||next===''){
      if(matches.size===0)throw Error('not_found');
      if(matches.size!==1)throw Error('multiple_payments');
      return [...matches.keys()][0];
    }
    if(typeof next!=='string'||next.length>512||cursors.has(next))throw Error('provider_response');
    cursors.add(next);q.set('cursor',next);
  }
  throw Error('range_too_large');
}
// Operator discovery, not authorization to restore. The authenticated listing
// is a snapshot by payment creation time; a fresh exact-order preview and
// fingerprint confirmation are still required before any journal mutation.
// Never return raw provider objects, contact data or unrelated purchases.
const MAX_RESERVE_REPORT=20;
async function listReservePayments(get,{shop,from,to}){
  if(shop!=='1409606')throw Error('payment_identity');
  const {start,end}=validateReconcileRange(from,to);
  const q=new URLSearchParams({'created_at.gte':from,'created_at.lt':to,status:'succeeded',limit:'100'});
  const entries=[],ids=new Set(),cursors=new Set(),orders=new Map();
  for(let pageNo=0;pageNo<2;pageNo++){
    const page=await get('/payments?'+q.toString());
    if(page?.type!=='list'||!Array.isArray(page.items)||page.items.length>100)throw Error('provider_response');
    for(const p of page.items){
      if(p?.metadata?.source!=='hvostmarket_emergency_v2'||p.test===true)continue;
      if(typeof p.id!=='string'||! /^[a-zA-Z0-9-]{10,100}$/.test(p.id)||ids.has(p.id))throw Error('provider_response');
      const time=Date.parse(p.created_at);
      if(!Number.isFinite(time)||time<start||time>=end)throw Error('provider_response');
      if(entries.length>=MAX_RESERVE_REPORT)throw Error('range_too_large');
      ids.add(p.id);
      const order=typeof p.metadata.emergency_order==='string'&&/^EM-[a-f0-9]{32}$/.test(p.metadata.emergency_order)?p.metadata.emergency_order:null;
      const row={paymentId:p.id,order,createdAt:new Date(time).toISOString(),eligible:false,reason:null};
      if(order)orders.set(order,(orders.get(order)||0)+1);
      try{
        if(!order)throw Error('invalid_metadata');
        const {preview}=reconcilePayment(p,{shop,order,paymentId:p.id});
        Object.assign(row,{eligible:true,amount:preview.amount,pointId:preview.pointId,partnerId:preview.partnerId,receiptRegistration:preview.receiptRegistration});
      }catch(e){
        const safe=['payment_identity','not_eligible','invalid_metadata','invalid_items','amount_mismatch','invalid_timestamp'];
        row.reason=safe.includes(e?.message)?e.message:'invalid_payment';
      }
      entries.push(row);
    }
    const next=page.next_cursor;
    if(next===undefined||next===null||next===''){
      return entries.map(row=>{
        const multiplePayments=!!row.order&&orders.get(row.order)>1;
        return {...row,multiplePayments,eligible:row.eligible&&!multiplePayments,
          reason:row.reason||(multiplePayments?'multiple_payments':null)};
      }).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.paymentId.localeCompare(b.paymentId));
    }
    if(typeof next!=='string'||next.length>512||cursors.has(next))throw Error('provider_response');
    cursors.add(next);q.set('cursor',next);
  }
  // An incomplete page set must never look like an empty or complete report.
  throw Error('range_too_large');
}
module.exports={paidEvent,recordPaid,attemptEvent,reconcilePayment,findReservePayment,listReservePayments,validateReconcileRange};
