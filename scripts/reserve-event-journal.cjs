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
module.exports={paidEvent,recordPaid,attemptEvent};
