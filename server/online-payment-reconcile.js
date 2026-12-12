'use strict';

// Ordinary internet payments (capture=true) may stay pending until the
// buyer/provider completes or cancels them. The standard online cancel API
// is for waiting_for_capture, not for pending. Offline payment APIs differ.
// https://yookassa.ru/developers/payment-acceptance/getting-started/payment-process
async function reconcileExpiredOnlinePayment(gateway,payment,expectedId) {
  if(typeof expectedId!=='string'||!expectedId||payment?.id!==expectedId)
    throw Error('Несовпадение ID платежа при сверке');
  if(payment.status!=='waiting_for_capture')return payment;
  const result=await gateway.cancelPayment(expectedId);
  if(result?.id!==expectedId)throw Error('Несовпадение ID платежа после отмены');
  return result;
}

// This is only a throttle for the background provider read, not a payment
// status cache, expiry extension, new timer, or a stock release decision.
// Webhooks and customer-initiated checks never consult it.
const FIRST_RECHECK_MS=60000;
const MAX_RECHECK_MS=300000;
const MAX_ENTRIES=256;
function createPaymentRecheckBackoff({now=Date.now,maxEntries=MAX_ENTRIES}={}) {
  if(!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>MAX_ENTRIES)
    throw new RangeError('Invalid payment recheck capacity');
  const entries=new Map();
  function due(orderId,paymentId){
    const value=entries.get(orderId),time=now();
    return !value||value.paymentId!==paymentId||time<value.at||time>=value.at+value.delay;
  }
  function defer(orderId,paymentId){
    const old=entries.get(orderId),at=now();
    const delay=old&&old.paymentId===paymentId&&at>=old.at?
      Math.min(MAX_RECHECK_MS,old.delay*2):FIRST_RECHECK_MS;
    entries.delete(orderId);
    entries.set(orderId,{paymentId,at,delay});
    if(entries.size>maxEntries)entries.delete(entries.keys().next().value);
    return delay;
  }
  function clear(orderId){entries.delete(orderId);}
  return {due,defer,clear};
}

// Only a bounded list of public provider reason codes; never log raw
// response bodies, customer data, payment URLs or arbitrary descriptions.
const CANCELLATION_CODES=new Set([
  'expired_on_confirmation','expired_on_capture','canceled_by_merchant',
  'permission_revoked','insufficient_funds','general_decline','fraud_suspected',
  '3d_secure_failed','card_expired','invalid_card_number','invalid_csc',
  'issuer_unavailable','payment_method_limit_exceeded','payment_method_restricted',
  'payment_method_not_available','internal_timeout','call_issuer',
  'country_forbidden','identification_required','deal_expired'
]);
function cancellationReason(payment,fallback='ЮKassa подтвердила отмену платежа'){
  const code=payment?.status==='canceled'&&payment.cancellation_details?.reason;
  return CANCELLATION_CODES.has(code)?fallback+' ('+code+')':fallback;
}
module.exports={reconcileExpiredOnlinePayment,createPaymentRecheckBackoff,cancellationReason,
  FIRST_RECHECK_MS,MAX_RECHECK_MS,MAX_ENTRIES};
