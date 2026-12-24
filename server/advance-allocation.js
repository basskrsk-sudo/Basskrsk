'use strict';
// Pure allocation primitive. Not wired to payment or payout flows yet.
// All amounts are integer rubles, consistent with existing commission rounding.
function amount(n){if(!Number.isSafeInteger(n)||n<0)throw new RangeError('invalid_amount');return n;}
function allocate({enabled=false,balance=0,commission=0}={}){
  amount(balance);amount(commission);
  if(typeof enabled!=='boolean')throw new TypeError('invalid_enabled');
  const covered=enabled?Math.min(balance,commission):0;
  return {covered,payable:commission-covered,balance:balance-covered};
}
// Refund reverses the cash portion first; only the previously covered
// portion can restore the advance. Caller must persist cumulative reversal.
function reverse({covered,payable,refundedCommission}){
  amount(covered);amount(payable);amount(refundedCommission);
  if(!Number.isSafeInteger(covered+payable)||refundedCommission>covered+payable)throw new RangeError('invalid_refund');
  const cash=Math.min(payable,refundedCommission);
  return {cashCorrection:cash,restoreAdvance:refundedCommission-cash};
}
module.exports={allocate,reverse};
