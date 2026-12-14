'use strict';
// A synthetic quote for ONE actual stocked variant. Never creates orders,
// reserves inventory, touches customer data or calls a payment provider.
const {loadQrCartPreview}=require('./qr-fast-preview');
const {priceCatalogCart,calculateDeliveryFee,buildReceiptItems}=require('./order-pricing');
const {getFirstPurchasePromoPolicy}=require('./first-purchase-promo-policy');
const ok=()=>({status:'ok',code:'ok'});
const failed=code=>({status:'degraded',code});
function inspectCheckout(database){
  const row=database.prepare(
    'SELECT s.point_id,s.variant_id,s.qty FROM stock s '+
    'JOIN points t ON t.id=s.point_id JOIN product_variants v ON v.id=s.variant_id '+
    'JOIN products p ON p.id=v.product_id WHERE s.qty>=1 AND t.active=1 '+
    'AND COALESCE(t.is_hub,0)=0 AND v.active=1 AND p.active=1 AND p.archived_at IS NULL LIMIT 1'
  ).get();
  if(!row)return {status:'unverified',code:'no_stock'};
  // Run the same QR cart read and server pricing as checkout. Attribution,
  // identity, promo eligibility and provider calls are intentionally excluded.
  const preview=loadQrCartPreview(database,row.point_id,[row.variant_id],{includeGroomers:false});
  const item=preview?.items?.find(i=>i.variantId===row.variant_id);
  if(!item||item.available<1)return {status:'unverified',code:'sample_changed'};
  const qty=item.available>=2?2:1;
  let priced;
  try{priced=priceCatalogCart([{variantId:row.variant_id,qty}],database);}
  catch(error){
    if(['VARIANT_NOT_FOUND','VARIANT_INACTIVE'].includes(error?.code))
      return {status:'unverified',code:'sample_changed'};
    if(error?.code==='INVALID_CATALOG_PRICE'||error?.code==='INVALID_ORDER_TOTAL')
      return failed('invalid_price');
    throw error;
  }
  if(priced.items.length!==1||priced.items[0].variantId!==row.variant_id||
    priced.items[0].qty!==qty)return failed('pricing_mismatch');
  if(priced.items[0].price!==item.price)return {status:'unverified',code:'sample_changed'};
  if(priced.subtotal!==item.price*qty||!Number.isSafeInteger(priced.subtotal)||priced.subtotal<=0)
    return failed('pricing_mismatch');
  const fee=calculateDeliveryFee('pickup',priced.subtotal);
  if(fee!==0)return failed('pricing_mismatch');
  // Exercise fiscal receipt arithmetic both at full price and a synthetic
  // policy-rate discount; never validate or consume an actual promo code.
  const discount=Math.round(priced.subtotal*getFirstPurchasePromoPolicy().discountPercent/100);
  for(const amount of [priced.subtotal,priced.subtotal-discount]){
    if(amount<1)continue; // a zero total is not an allowed payment
    const receipt=buildReceiptItems(priced.items,amount,fee);
    const sum=receipt.reduce((total,line)=>total+Math.round(Number(line.amount.value)*100)*Number(line.quantity),0);
    if(sum!==amount*100)return failed('receipt_mismatch');
  }
  return ok();
}
const CHECKOUT_CODES=new Set(['ok','no_stock','sample_changed','invalid_price',
  'pricing_mismatch','receipt_mismatch','db_read_error','timeout','payment_not_configured']);
function publicCheckoutResult(value){
  if(value?.status==='ok'&&value.code==='ok')return ok();
  if(value?.status==='unverified'&&['no_stock','sample_changed'].includes(value.code))
    return {status:'unverified',code:value.code};
  if(value?.status==='degraded'&&CHECKOUT_CODES.has(value.code)&&value.code!=='ok')
    return failed(value.code);
  return failed('db_read_error');
}
// Bound diagnostic work during a QR gateway outage: callers may fall back to
// this endpoint concurrently. This caches only the synthetic health verdict,
// never prices, stock, checkout data or actual payment decisions. 15s is
// shorter than a minute sample; do not extend it to the failover interval.
const CHECKOUT_CACHE_MS=15000;
// A timeout is not a definitive checkout result. The cloud observer confirms
// an uncertain observation after 3s. Keep a short cooldown, but allow a new
// bounded read once that window ends. The underlying single-flight slot still
// belongs to the actual in-flight work, not the caller's timeout.
const CHECKOUT_TIMEOUT_CACHE_MS=3000;
function createCheckoutHealthProbe({run,isPaymentConfigured,now=Date.now,
  timeoutMs=2500,cacheMs=CHECKOUT_CACHE_MS}){
  const {createBoundedProbe}=require('./health-probe-runner');
  const counts={requests:0,cache_hits:0,shared_requests:0,worker_starts:0,unconfigured_requests:0,timeout_results:0};
  const bounded=createBoundedProbe((...args)=>{counts.worker_starts++;return run(...args);},{timeoutMs});
  let cached=null,at=0,inFlight=null;
  const check=async()=>{
    counts.requests++;
    if(!isPaymentConfigured()){
      counts.unconfigured_requests++;
      // A cached healthy verdict must not mask a configuration failure or
      // survive a configuration failure followed by restoration.
      cached=null;
      return failed('payment_not_configured');
    }
    const t=now();
    const ttl=cached?.code==='timeout'?Math.min(cacheMs,CHECKOUT_TIMEOUT_CACHE_MS):cacheMs;
    if(cached&&t>=at&&t-at<ttl){counts.cache_hits++;return {...cached};}
    if(inFlight){counts.shared_requests++;return inFlight;}
    inFlight=(async()=>{
      const result=await bounded();
      if(result.timedOut)counts.timeout_results++;
      cached=result.timedOut?failed('timeout'):
        result.failed?failed('db_read_error'):publicCheckoutResult(result.value);
      at=now();
      return {...cached};
    })().finally(()=>{inFlight=null;});
    return inFlight;
  };
  // Admin-only, process-local counters, no SQLite, files, timers or labels
  // supplied by callers. Count actual starts inside the bounded runner,
  // not repeated waits on a stuck native operation.
  check.snapshot=()=>({...counts,cache_ms:cacheMs,timeout_cache_ms:Math.min(cacheMs,CHECKOUT_TIMEOUT_CACHE_MS),
    cached_age_ms:cached?Math.max(0,now()-at):null,
    last_code:cached?.code??null});
  return check;
}
module.exports={inspectCheckout,publicCheckoutResult,createCheckoutHealthProbe,CHECKOUT_CACHE_MS,CHECKOUT_TIMEOUT_CACHE_MS};
