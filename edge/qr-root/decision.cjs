'use strict';
// Candidate for an independent TLS front door. No SQLite, credentials,
// payment calls, POST replay, DNS mutation or dependency on the main app.
const http=require('node:http');
const {route}=require('../../scripts/reserve-qr-redirect.cjs');
const MAIN=new URL('https://хвостмаркет.рф').origin;
const PAY=new URL('https://pay.хвостмаркет.рф').origin;
const GATEWAY='https://d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net';
const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
const TIMEOUT=4500;
const response=(status,headers={},body='')=>({status,headers:{'Cache-Control':'no-store, max-age=0','Referrer-Policy':'no-referrer',...headers},body});
function classify(method,raw){
 if(!['GET','HEAD'].includes(method)||typeof raw!=='string'||raw.length>2048||!raw.startsWith('/')||
    raw.startsWith('//')||/[\x00-\x20\x7f\\#]/.test(raw)||/%(?![a-f0-9]{2})/i.test(raw))return null;
 const split=raw.indexOf('?'),path=split<0?raw:raw.slice(0,split),query=split<0?'':raw.slice(split+1);
 if(path!=='/'&&!path.startsWith('/p/'))return null;
 const params=new URLSearchParams(query),business=Object.create(null),seen=new Set();
 for(const [key,value] of params){
  if(seen.has(key)||value.length>512||/[\x00-\x1f\x7f]/.test(key+value))return null;
  seen.add(key);
  if(!TRACKING.has(key))business[key]=value;
 }
 // A plain storefront URL, login, payment-return or an ambiguous query is
 // not a product QR. Preserve it exactly on the primary site.
 if(path==='/'&&(Object.keys(business).length!==2||!Object.hasOwn(business,'ref')||!Object.hasOwn(business,'product')))return null;
 if(path!=='/'&&Object.keys(business).length)return null;
 const checked=route({httpMethod:method,path,queryStringParameters:business},true);
 if(checked.statusCode!==302)return null;
 const loc=new URL(checked.headers.Location);
 if(loc.origin!==PAY||!loc.pathname.startsWith('/p/')||loc.search||loc.hash)return null;
 return loc.pathname;
}
const primary=(qr=false)=>response(200,{'X-Accel-Redirect':qr?'/_hm_primary_qr':'/_hm_primary'});
const reserve=path=>response(302,{Location:PAY+path});
const esc=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
function hold(path){
 // Explicit manual choice, never silently send a customer to a different
 // payment provider or replay a previously started payment.
 const body='<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ХвостМаркет — проверка оплаты</title><style>body{font:18px system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1.2rem;color:#20382e}a{display:block;margin:1.2rem 0;color:#175d43}small{display:block;line-height:1.6}</style><h1>ХвостМаркет</h1><p>Пока не удалось подтвердить маршрут оплаты.</p><p>Если вы уже начали оплату, сначала проверьте статус того же заказа. Не платите повторно.</p><a href="'+esc(MAIN+path)+'">Повторить проверку маршрута</a><small>Если вы ещё не начинали оплату, можно самостоятельно открыть резервный магазин:</small><a href="'+esc(PAY+path)+'">Открыть резервную оплату</a></html>';
 return response(503,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",'X-Content-Type-Options':'nosniff','Retry-After':'60'},body);
}
async function targetFor(path,fetchImpl=fetch){
 try{
  // Use only the exact existing independent QR route. It owns manual mode,
  // freshness and readiness checks. No cookies, auth or client parameters.
  const r=await fetchImpl(GATEWAY+'/q'+path,{method:'GET',redirect:'manual',cache:'no-store',credentials:'omit',
   headers:{Accept:'text/plain','Cache-Control':'no-cache'},signal:AbortSignal.timeout(TIMEOUT)});
  try{await r.body?.cancel();}catch{}
  const loc=r.headers.get('location');
  if(r.status===302&&loc===PAY+path)return 'reserve';
  if(r.status===302&&loc===MAIN+path)return 'main';
  // A hold response is an explicit refusal to select a provider.
  if(r.status===503)return 'hold';
  return 'unknown';
 }catch{return 'unknown';}
}
async function decide({method,raw,phase='decide'},fetchImpl=fetch){
 const path=classify(method,raw);
 if(phase!=='decide'&&phase!=='after-failure')return response(400);
 if(!path)return phase==='decide'?primary():response(503,{'Content-Type':'text/plain; charset=utf-8'},'Основной сервис временно недоступен. Не повторяйте начатую оплату.');
 const target=await targetFor(path,fetchImpl);
 if(target==='reserve')return reserve(path);
 if(target==='hold'||phase==='after-failure')return hold(path);
 // Unknown transport cannot authorize reserve. Let primary handle the
 // original safe GET once. A failed upstream receives a local recovery page.
 return primary(true);
}
function makeServer({fetchImpl=fetch}={}){
 return http.createServer(async(req,res)=>{
  let result;
  try{
   const method=req.headers['x-hm-original-method'],raw=req.headers['x-hm-original-uri'],phase=req.headers['x-hm-phase'];
   // The public reverse proxy removes every client header on this hop.
   if(!['GET','HEAD'].includes(req.method)||method!==req.method||typeof raw!=='string'||typeof phase!=='string')result=response(400);
   else result=await decide({method,raw,phase},fetchImpl);
  }catch{result=response(503,{'Content-Type':'text/plain; charset=utf-8'},'Маршрут оплаты не подтверждён. Не повторяйте начатую оплату.');}
  res.writeHead(result.status,result.headers);
  res.end(req.method==='HEAD'?'':result.body);
 });
}
if(require.main===module){
 const server=makeServer();
 server.requestTimeout=10000;
 server.headersTimeout=5000;
 // Only an independent local reverse proxy may reach this port.
 server.listen(8787,'127.0.0.1');
}
module.exports={classify,targetFor,decide,makeServer,MAIN,PAY,GATEWAY};
