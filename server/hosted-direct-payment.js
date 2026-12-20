'use strict';
// A short-lived RAM cache of the exact already attached payment, not a
// cache of final payment status. Never create a payment or store credentials.
const {redirectPaymentPath,redirectContinuation,paymentMatchesOrder}=require('./redirect-payment-capability');
const CODE=/^(TG|TMA)-\d{13}-[a-f0-9]{16}$/;
const MAX_ACTIVE=96;
const codeValid=code=>typeof code==='string'&&CODE.test(code);
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function directUrl(value){
  if(typeof value!=='string'||value.length>4096)return null;
  try{
    const u=new URL(value);
    return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&
      ['yoomoney.ru','yookassa.ru'].some(h=>u.hostname===h||u.hostname.endsWith('.'+h))?u.href:null;
  }catch(_){return null;}
}
function pagePath(code){return codeValid(code)?'/pay.html?order='+encodeURIComponent(code):'';}
function directPath(code){return codeValid(code)?'/api/redirect-payment/'+encodeURIComponent(code)+'/direct':'';}
function verifiedSeed(order,payment,now=Date.now()){
  if(!order||!codeValid(order.order_code)||!redirectPaymentPath(order)||!order.yookassa_payment_id||
    order.status!=='pending'||order.reservation_status!=='active'||!paymentMatchesOrder(order,payment)||
    payment.status!=='pending'||payment.paid===true)return null;
  const c=redirectContinuation(order,payment,now),url=directUrl(c.confirmation_url);
  if(!url||!Number.isFinite(c.payment_deadline_ms)||c.payment_deadline_ms<=now||
    !Number.isSafeInteger(order.total)||order.total<=0)return null;
  return {status:'pending',paid:false,order_code:order.order_code,display_number:order.display_number||null,
    amount:order.total,...c,confirmation_url:url};
}
function createHostedDirectCache({now=Date.now,limit=MAX_ACTIVE}={}){
  if(!Number.isInteger(limit)||limit<1||limit>MAX_ACTIVE)throw new RangeError('Invalid hosted cache bound');
  const links=new Map();const counts={remembered:0,hits:0,misses:0,evicted:0,native_pages:0,direct_pages:0};
  function prune(t){for(const [code,row] of links)if(row.deadline<=t)links.delete(code);}
  function forget(code){links.delete(code);}
  function has(code){prune(now());return codeValid(code)&&links.has(code);}
  function remember(order,payment){
    const t=now();prune(t);const seed=verifiedSeed(order,payment,t);
    if(!seed){if(order?.order_code)forget(order.order_code);return null;}
    const code=order.order_code;links.delete(code);
    while(links.size>=limit){links.delete(links.keys().next().value);counts.evicted++;}
    links.set(code,{id:payment.id,amount:payment.amount.value,deadline:seed.payment_deadline_ms,url:seed.confirmation_url});
    counts.remembered++;return seed;
  }
  function get(order){
    const t=now();prune(t);
    const code=order?.order_code,row=links.get(code);
    if(!row){counts.misses++;return null;}
    const payment={id:row.id,status:'pending',metadata:{order_code:code},amount:{value:row.amount,currency:'RUB'},confirmation:{type:'redirect',confirmation_url:row.url}};
    const seed=verifiedSeed(order,payment,t);
    if(!seed||seed.payment_deadline_ms!==row.deadline){forget(code);counts.misses++;return null;}
    counts.hits++;return seed;
  }
  function note(kind){if(kind==='native_pages'||kind==='direct_pages')counts[kind]++;}
  function snapshot(){prune(now());return {...counts,active:links.size,capacity:limit,retention:'process'};}
  return {has,remember,get,forget,note,snapshot};
}
const hostedDirectPayment=createHostedDirectCache();
// Only exact server-rendered fields. No executable interpolation.
function renderHandoff(template,code,seed){
  if(!codeValid(code))return template;
  const direct=escapeHtml(directPath(code));
  let html=template.replace('<!-- HM_DIRECT_PAGE -->','<a id="directPage" class="btn secondary" href="'+direct+'" rel="noreferrer"><small>Если оплата не открывается</small>Открыть запасную страницу оплаты ↗</a>');
  if(!seed||seed.order_code!==code||!directUrl(seed.confirmation_url)||seed.payment_deadline_ms<=seed.server_now_ms)return html;
  const url=escapeHtml(seed.confirmation_url);
  html=html.replace('id="payLink" class="btn primary" hidden','id="payLink" class="btn primary" href="'+url+'"')
    .replace('id="bankTab" class="btn secondary" hidden','id="bankTab" class="btn secondary" href="'+url+'"')
    .replace('id="directPage" class="btn secondary" href=','id="directPage" class="btn secondary" hidden href=')
    .replace('Проверяем заказ…','Заказ готов к оплате')
    .replace('<p id="orderNumber" class="small"></p>','<p id="orderNumber" class="small">Заказ '+escapeHtml(seed.display_number||code)+'</p>')
    .replace('<div id="amount" class="amount" hidden></div>','<div id="amount" class="amount">'+escapeHtml(seed.amount)+' ₽</div>')
    .replace('Подождите, пока мы получим статус от сервера.','Ссылка ведёт на этот же платёж ЮKassa. Не платите повторно, если деньги уже списаны.');
  const json=JSON.stringify(seed).replace(/</g,'\\u003c').replace(/&/g,'\\u0026');
  return html.replace('<!-- HM_PAYMENT_SEED -->','<script type="application/json" id="paymentSeed">'+json+'</script>');
}
function renderDirectPage(code,seed){
  const back=escapeHtml(pagePath(code)),url=seed&&seed.order_code===code?directUrl(seed.confirmation_url):null;
  const notice='<p class="checkout-vpn-notice" style="background:#FFF4D6;color:#704600;border:1px solid #E8C379;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:18px;font-weight:750;line-height:1.4;text-align:center;">⚠️ Если оплата не проходит, отключите VPN и попробуйте ещё раз.</p>';
  const content=url?'<h1>Продолжите оплату заказа</h1><p>Заказ '+escapeHtml(seed.display_number||code)+'</p><strong class="amount">'+escapeHtml(seed.amount)+' ₽</strong><p>Это тот же платёж. Ссылка действует только до истечения резерва. Если деньги уже списаны, не платите повторно.</p>'+notice+'<a class="primary" href="'+escapeHtml(url)+'" rel="noreferrer">Оплатить заказ</a><a class="secondary" href="'+escapeHtml(url)+'" target="_blank" rel="noopener noreferrer">Открыть оплату в новой вкладке ↗</a>':
    '<h1>Ссылка пока недоступна</h1><p>Новый платёж не создан. Проверьте прежний заказ; если деньги списаны, не платите повторно.</p>'+notice;
  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>ХвостМаркет — прямая оплата</title><style>*{box-sizing:border-box}body{background:#f7f5ef;color:#0a4a38;font:16px system-ui;margin:0}main{max-width:460px;margin:20px auto;background:#fff;padding:22px;border-radius:16px}h1{font-size:23px}p{line-height:1.55}.amount{font-size:28px}.primary,.secondary{display:block;text-align:center;border-radius:12px;padding:17px;margin:14px auto;text-decoration:none;background:#0a4a38;color:#fff;font-size:18px;font-weight:700}.secondary{width:88%;padding:11px;background:#e1eee5;color:#0a4a38;font-size:14px}.small{display:block;color:#0a4a38;font-size:13px;padding:12px 0}</style></head><body><main>'+content+(back?'<a class="small" href="'+back+'">Проверить этот заказ</a>':'')+'<p>Для экстренной оплаты сначала уточните статус прежнего платежа у сотрудника.</p></main></body></html>';
}
function sendPaymentHtml(res,html,status=200){
  res.setHeader('Cache-Control','private, no-store');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Content-Length':Buffer.byteLength(html)});
  res.end(html);
}
module.exports={codeValid,directUrl,pagePath,directPath,verifiedSeed,createHostedDirectCache,hostedDirectPayment,renderHandoff,renderDirectPage,sendPaymentHtml,MAX_ACTIVE};
