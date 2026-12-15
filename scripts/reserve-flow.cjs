'use strict';
const {paidEvent,attemptEvent}=require('./reserve-event-journal.cjs');
// Orchestrates durable event capture and notification. A notification failure
// never changes the payment result. Durable delivery is opt-in until cloud acceptance.
function createReserveFlow({store,notify,outbox,fetchPayment,expectedTest,expectedSource='hvostmarket_emergency_v2',reportError=()=>{}}){
  if(typeof expectedTest!=='boolean')throw Error('Explicit payment environment required');
  async function capture(event,kind,message,receiptOptions={}){
    try{
      if(outbox)return await outbox.capture(event,kind,message,receiptOptions);
      if(receiptOptions.request||receiptOptions.proof||receiptOptions.contact)throw Error('Private contact requires durable outbox');
      if(!await store.insertIfAbsent(event.key,event))return {recorded:false,duplicate:true};
      let notified=false;
      try{notified=await notify(kind,message)===true;}catch{reportError('notification_failed');}
      if(!notified)reportError('notification_not_delivered');
      return {recorded:true,notified};
    }catch{reportError('journal_failed');return {recorded:false,duplicate:false};}
  }
  return {
    async attempt(code,order,request,contact){return capture(attemptEvent(code,order),'attempt',{...order,code},{request,contact});},
    async confirm(paymentId){
      if(!/^[a-zA-Z0-9-]{10,100}$/.test(paymentId||''))throw Error('Invalid payment ID');
      const payment=await fetchPayment(paymentId);
      if(payment.id!==paymentId)throw Error('Payment ID mismatch');
      const event=paidEvent(payment,expectedTest,expectedSource);
      if(!event)return {confirmed:false};
      const proof=payment.metadata?.receipt_request;
      const receiptRegistration=['succeeded','pending','canceled'].includes(payment.receipt_registration)?payment.receipt_registration:null;
      const result=await capture(event,'paid',{point:event.pointId,advisor:event.partnerId,items:JSON.stringify(event.items),amount:event.amount,code:event.order},{proof,receiptRegistration});
      return {confirmed:true,...result};
    }
  };
}
module.exports={createReserveFlow};
