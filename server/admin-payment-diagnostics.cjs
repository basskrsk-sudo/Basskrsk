'use strict';
// On-demand, read-only investigation. Never call order status reconciliation:
// that path may finalize payments or release reservations. No raw gateway
// body, customer information, bank URL, confirmation token or secret leaves.
const db=require('./db');
const gateway=require('./yookassa');
const {requireSuperAdmin}=require('./routes-auth');
const {sendJson}=require('./http-utils');
const {cancellationReason}=require('./online-payment-reconcile');
const PAYMENT_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digits=v=>typeof v==='string'&&/^[0-9]{1,32}$/.test(v)?v:null;
const token=v=>typeof v==='string'&&v.length<=64&&/^[a-z][a-z0-9_]*$/.test(v)?v:null;
const bool=v=>typeof v==='boolean'?v:null;
function date(v){
 if(typeof v!=='string'||v.length>40)return null;
 const normalized=/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v)?v.replace(' ','T')+'Z':v;
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(normalized))return null;
 const ms=Date.parse(normalized);
 return Number.isFinite(ms)?new Date(ms).toISOString():null;
}
function amount(v){
 if(typeof v!=='string'||!/^\d{1,12}\.\d{2}$/.test(v))return null;
 return Number(v);
}
function safeReason(reason){
 return token(reason)&&cancellationReason({status:'canceled',cancellation_details:{reason}}).endsWith('('+reason+')')?reason:null;
}
function localSnapshot(row){
 return {order_number:row.display_number||row.order_code,created_at:date(row.created_at),
  total:Number.isFinite(row.total)?row.total:null,status:token(row.status),
  payment_method:token(row.payment_method),reservation_status:token(row.reservation_status),
  reservation_expires_at:date(row.reservation_expires_at),
  advisor_choice:row.is_partner_self_order?'groomer_self_order':row.partner_id?'groomer':
    row.commission_rate===0?'self':'unattributed',
  commission_percent:Number.isFinite(row.commission_rate)?Math.round(row.commission_rate*10000)/100:null,
  // Do not echo arbitrary malformed stored values, which may contain secrets.
  payment_id:typeof row.yookassa_payment_id==='string'&&PAYMENT_ID.test(row.yookassa_payment_id)?row.yookassa_payment_id:null};
}
function historicalAlert(row){
 if(!row)return null;
 const m=typeof row.reason==='string'&&/^ЮKassa подтвердила отмену платежа \(([a-z0-9_]+)\)$/.exec(row.reason);
 const reason=m?safeReason(m[1]):null;
 return reason?{cancellation_reason:reason,recorded_at:date(row.created_at)}:null;
}
function providerResult(order,payment){
 const checks={id:payment?.id===order.yookassa_payment_id,
  order_code:payment?.metadata?.order_code===order.order_code,
  amount:payment?.amount?.currency==='RUB'&&amount(payment.amount.value)!==null&&
    amount(payment.amount.value)===order.total};
 if(!Object.values(checks).every(Boolean))return {state:'mismatch',checks};
 const states=['pending','waiting_for_capture','succeeded','canceled'];
 const status=states.includes(payment.status)?payment.status:null;
 if(!status)return {state:'unavailable'};
 let hasUrl=false;
 try{
  const url=new URL(payment.confirmation?.confirmation_url);
  hasUrl=url.protocol==='https:'&&!url.username&&!url.password;
 }catch{}
 return {state:'verified',checks,provider:{
  account_id:digits(payment.recipient?.account_id),gateway_id:digits(payment.recipient?.gateway_id),
  status,paid:bool(payment.paid),test:bool(payment.test),amount:amount(payment.amount.value),currency:'RUB',
  created_at:date(payment.created_at),captured_at:date(payment.captured_at),
  method:token(payment.payment_method?.type),
  cancellation_reason:status==='canceled'?safeReason(payment.cancellation_details?.reason):null,
  cancellation_party:status==='canceled'&&['yoo_money','payment_network','merchant'].includes(payment.cancellation_details?.party)?
    payment.cancellation_details.party:null,
  confirmation_url_present:hasUrl}};
}
function registerOrderPaymentDiagnostics(router){
 // A single optional in-flight provider read per server process, no queue.
 let busy=false;
 const activeAdmin=id=>!!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(id);
 router.get('/api/orders/:id/payment-diagnostics',async(req,res,ctx)=>{
  res.setHeader('Cache-Control','private, no-store');
  const admin=requireSuperAdmin(req,res,ctx);
  if(!admin)return;
  if(!activeAdmin(admin.id))return sendJson(res,403,{error:'Доступ отключён'});
  const raw=ctx.params.id,id=Number(raw);
  if(typeof raw!=='string'||!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(id))
   return sendJson(res,400,{error:'Неверный номер заказа'});
  if(busy)return sendJson(res,429,{error:'Уже выполняется диагностика. Повторите после её завершения.'});
  const order=db.prepare('SELECT id,order_code,display_number,created_at,total,status,payment_method,partner_id,'+
    'commission_rate,is_partner_self_order,reservation_status,reservation_expires_at,yookassa_payment_id FROM orders WHERE id=?').get(id);
  if(!order)return sendJson(res,404,{error:'Заказ не найден'});
  const log=db.prepare("SELECT reason,created_at FROM unpaid_order_alert_log WHERE order_id=? AND alert_type='failed'").get(id);
  const base={local:localSnapshot(order),configured_shop_id:gateway.diagnosticShopId(),historical_alert:historicalAlert(log),
   provider_http_status:null,checked_at:new Date().toISOString()};
  if(!order.yookassa_payment_id)return sendJson(res,200,{...base,state:'no_payment_id'});
  if(!base.local.payment_id)return sendJson(res,200,{...base,state:'invalid_payment_id'});
  if(!gateway.isConfigured())return sendJson(res,200,{...base,state:'not_configured'});
  let result={state:'unavailable'},httpStatus=null;
  busy=true;
  try{
   const response=await gateway.getPaymentForDiagnostics(base.local.payment_id);
   if(Number.isInteger(response.http_status)&&response.http_status>=100&&response.http_status<=599)httpStatus=response.http_status;
   if(httpStatus===404)result={state:'not_found'};
   else if(httpStatus===401||httpStatus===403)result={state:'denied'};
   else if(httpStatus===200&&response.payment&&typeof response.payment==='object')result=providerResult(order,response.payment);
  }catch{/* Read failure is not proof of missing/canceled payment. */}
  finally{busy=false;}
  if(!activeAdmin(admin.id))return sendJson(res,403,{error:'Доступ отключён'});
  return sendJson(res,200,{...base,...result,provider_http_status:httpStatus,checked_at:new Date().toISOString()});
 });
}
module.exports={registerOrderPaymentDiagnostics};
