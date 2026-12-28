'use strict';
const {createHash}=require('node:crypto');

// Only opaque order codes explicitly issued for a hosted redirect checkout
// can act as capabilities. Never expose a bank link via a short public number
// or the old predictable TG-<timestamp> / TMA-<timestamp>-<short> codes.
function redirectPaymentPath(order) {
  if(!order||order.payment_method!=='yookassa'||!order.payment_return_url)return null;
  const code=String(order.order_code||'');
  const match=/^(TG|TMA)-\d{13}-[a-f0-9]{16}$/.exec(code);
  if(!match)return null;
  try{
    const url=new URL(order.payment_return_url);
    if(!/^https?:$/.test(url.protocol)||url.username||url.password||
      url.searchParams.get('payment_return')!==code)return null;
    const path=url.pathname;
    if(match[1]==='TG'&&(path==='/'||/^\/p\/[-A-Za-z0-9._~%]+\/[-A-Za-z0-9._~%]+\/?$/.test(path)))return path;
    if(match[1]==='TMA'&&path==='/miniapp.html')return path;
  }catch(_){}
  return null;
}
function safeProviderUrl(value){
  try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password?u.href:null;}catch(_){return null;}
}
function paymentMatchesOrder(order,payment){
  return !!(payment&&payment.id&&payment.metadata?.order_code===order.order_code&&
    payment.amount?.currency==='RUB'&&Math.round(Number(payment.amount.value)*100)===Math.round(Number(order.total)*100)&&
    (!order.yookassa_payment_id||payment.id===order.yookassa_payment_id));
}
// A provider response is not a license to mutate an unrelated order. Preserve
// legacy embedded polling (exact linked ID), but require exact amount and
// metadata on hosted payments and on every previously unlinked callback.
function assertPaymentIdentity(order,payment,expectedId=order?.yookassa_payment_id){
  if(!order||typeof payment?.id!=='string'||!payment.id||
    (expectedId&&payment.id!==expectedId)||
    ((redirectPaymentPath(order)||!order.yookassa_payment_id)&&!paymentMatchesOrder(order,payment)))
    throw Error('Несовпадение платежа и заказа');
}

// A failed, released order may be retried only after the provider confirms
// cancellation in the explicit retry endpoint. The same predecessor always
// has one successor, including across tabs, devices and lost responses.
function retryPaymentCode(order){
  if(!redirectPaymentPath(order)||order.status!=='failed'||order.reservation_status!=='released'||!order.yookassa_payment_id)return null;
  return order.order_code.replace(/[a-f0-9]{16}$/,createHash('sha256').update('hm-payment-retry-v1:'+order.order_code).digest('hex').slice(0,16));
}
function retryCheckoutBody(order,items){
  const code=retryPaymentCode(order),path=redirectPaymentPath(order);
  if(!code||!Array.isArray(items)||!items.length||items.length>50||
    !Number.isSafeInteger(order.total)||order.total<1||!order.customer_phone||!order.pickup_point||
    !['pickup','home_delivery'].includes(order.fulfillment_type)||
    (order.fulfillment_type==='pickup'&&!order.point_id)||
    (order.fulfillment_type==='home_delivery'&&(!order.delivery_address||order.inventory_source_type!=='warehouse'||!order.inventory_source_id))||
    items.some(i=>i.is_custom||!Number.isSafeInteger(i.variant_id)||i.variant_id<1||!Number.isSafeInteger(i.qty)||i.qty<1||i.qty>99))return null;
  return {orderId:code,amount:order.total,method:order.payment_method,confirmationMode:'redirect',returnPath:path,
    customerPhone:order.customer_phone,customerEmail:order.customer_email,customerName:order.customer_name,
    customerLname:order.customer_lname,pickupPoint:order.pickup_point,pointId:order.point_id,
    partnerId:order.partner_id,advisorSelection:order.partner_id?null:'self',comment:order.comment,
    promoCode:order.promo_code,...(order.partner_benefit==='reward'?{personalBenefit:'reward'}:{}),referralCode:order.referral_code,bonesUsed:Number(order.bones_used||0),
    fulfillmentType:order.fulfillment_type,deliveryAddress:order.delivery_address,
    cityId:order.fulfillment_type==='home_delivery'?order.inventory_source_id:null,
    cartItems:items.map(i=>({variantId:i.variant_id,qty:i.qty}))};
}
// SQLite timestamps are UTC. Only an attached, active payment has a
// customer-facing payment deadline (not the initial stock hold).
function paymentTiming(order,now=Date.now()){
  const expiry=Date.parse(String(order?.reservation_expires_at||'').replace(' ','T')+'Z');
  const active=order?.status==='pending'&&order.reservation_status==='active'&&!!order.yookassa_payment_id;
  return {server_now_ms:now,payment_deadline_ms:active&&Number.isFinite(expiry)?expiry:null};
}
// The local timer is not a provider cancellation. Reopen only an exact,
// attached, still-pending payment with an intact stock reservation.
function pendingRedirectUrl(order,payment){
  if(!redirectPaymentPath(order)||order.status!=='pending'||order.reservation_status!=='active'||
    !order.yookassa_payment_id||!paymentMatchesOrder(order,payment)||payment.status!=='pending'||
    payment.paid===true||payment.confirmation?.type!=='redirect')return null;
  return safeProviderUrl(payment.confirmation.confirmation_url);
}
function redirectContinuation(order,payment,now=Date.now()){
  const path=redirectPaymentPath(order);
  if(!path)return {};
  const expiry=Date.parse(String(order.reservation_expires_at||'').replace(' ','T')+'Z');
  const active=order.status==='pending'&&order.reservation_status==='active'&&Number.isFinite(expiry)&&expiry>now;
  const expired=order.status==='pending'&&Number.isFinite(expiry)&&expiry<=now;
  const verifiedUrl=pendingRedirectUrl(order,payment);
  const url=active?verifiedUrl:null;
  return {return_path:path+'?payment_return='+encodeURIComponent(order.order_code),
    confirmation_url:url||null,reservation_expires_at:order.reservation_expires_at||null,
    reservation_expired:expired,
    // Keep the expired direct URL private; explicit resume must recheck it.
    ...(expired&&order.yookassa_payment_id?{can_resume_existing:!!verifiedUrl}:{}),
    can_recover:!!(active&&!order.yookassa_payment_id),retry_order_code:retryPaymentCode(order),...paymentTiming(order,now)};
}
// Report only server-observed problems for an existing active hosted order.
function hostedContinuationIssue(order,payment,continuation,failure=null,now=Date.now()){
  const timing=paymentTiming(order,now);
  if(!redirectPaymentPath(order)||!Number.isFinite(timing.payment_deadline_ms)||continuation?.confirmation_url||continuation?.can_resume_existing===true)return null;
  if(failure==='provider_not_configured'||failure==='provider_unavailable'||failure==='payment_mismatch')return failure;
  if(!payment)return 'provider_unavailable';
  if(!paymentMatchesOrder(order,payment))return 'payment_mismatch';
  if(payment.status!=='pending'||payment.paid===true)return null; // Terminal/other states are not missing pending links.
  return 'confirmation_missing';
}
module.exports={redirectPaymentPath,safeProviderUrl,paymentMatchesOrder,assertPaymentIdentity,pendingRedirectUrl,redirectContinuation,paymentTiming,hostedContinuationIssue,retryPaymentCode,retryCheckoutBody};
