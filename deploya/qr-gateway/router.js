/* HvostMarket legacy QR browser gateway v3 candidate. Requires verified /q/status. */
(function(root){
 'use strict';
 const MAIN='https://xn--80adktilqfjfx.xn--p1ai';
 const PAY='https://pay.xn--80adktilqfjfx.xn--p1ai';
 const GATEWAY='https://d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net';
 const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
 const validPoint=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(s);
 const validProduct=s=>typeof s==='string'&&s.length>0&&s.length<=128&&s!=='.'&&s!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f]/u.test(s);
 const invalid=()=>({kind:'invalid'});
 const product=(point,item)=>validPoint(point)&&validProduct(item)?{kind:'qr',path:'/p/'+encodeURIComponent(point)+'/'+encodeURIComponent(item)}:invalid();
 function canonical(u){
   const next=new URL(MAIN);
   next.pathname=u.pathname;next.search=u.search;next.hash=u.hash;
   return {kind:'main',url:next.href};
 }
 function resolve(href){
   let u;try{u=new URL(href);}catch{return invalid();}
   if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.pathname.length>1024||u.search.length>2048)return invalid();
   const q=u.searchParams;
   if(q.has('payment_return')||u.hash)return canonical(u);
   const params=[...q.entries()],business=params.filter(([k])=>!TRACKING.has(k));
   if(params.some(([k,v])=>TRACKING.has(k)&&(v.length>512||/[\u0000-\u001f\u007f]/u.test(v))))return invalid();
   if(u.pathname==='/'){
     if(!business.length)return {kind:'qr',path:'/'};
     if(q.has('ref')&&q.has('product')){
       if(q.getAll('ref').length!==1||q.getAll('product').length!==1)return invalid();
       if(business.length!==2)return canonical(u);
       return product(q.get('ref'),q.get('product'));
     }
     return canonical(u);
   }
   if(u.pathname.startsWith('/p/')){
     const parts=u.pathname.replace(/\/$/,'').split('/');
     if(parts.length!==4)return invalid();
     let point,item;try{point=decodeURIComponent(parts[2]);item=decodeURIComponent(parts[3]);}catch{return invalid();}
     if(!validPoint(point)||!validProduct(item))return invalid();
     if(business.length)return canonical(u);
     return product(point,item);
   }
   return canonical(u);
 }
 async function getJSON(fetchImpl,url){
   const response=await fetchImpl(url,{method:'GET',credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(4500)});
   // Never accept HTML from an upstream failure or a redirected response.
   if(!response.headers.get('content-type')?.toLowerCase().includes('application/json'))throw Error('not_json');
   return {ok:response.ok,data:await response.json()};
 }
 async function select(fetchImpl){
   try{
     const s=await getJSON(fetchImpl,GATEWAY+'/q/status');
     if(s.ok&&s.data?.ok===true&&['main','reserve','hold','check'].includes(s.data.target))return s.data.target;
     // An explicit pause must never be overridden by a browser fallback.
     if(s.data?.target==='hold')return 'hold';
     if(s.data?.ok===false)return 'check';
   }catch{}
   // Independent direct main health check only when the shared control is
   // unavailable. Never infer reserve readiness from a dead gateway.
   try{
     const p=await getJSON(fetchImpl,MAIN+'/api/checkout-health');
     if(p.ok&&p.data?.status==='ok'&&p.data?.code==='ok')return 'main';
   }catch{}
   return 'hold';
 }
 async function run(win){
   const route=resolve(win.location.href),status=win.document.getElementById('status'),button=win.document.getElementById('continue');
   const mainLink=win.document.getElementById('main-link'),payLink=win.document.getElementById('reserve-link');
   function navigate(url){
     button.href=url;button.hidden=false;status.textContent='Открываем магазин… Если переход не произошёл, нажмите кнопку ниже. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть.';
     win.location.replace(url);
   }
   if(route.kind==='invalid'){status.textContent='Не удалось прочитать QR-код. Отсканируйте его ещё раз. Не повторяйте уже начатую оплату.';return;}
   if(route.kind==='main'){navigate(route.url);return;}
   const target=await select(win.fetch.bind(win));
   if(target==='main'||target==='reserve'){navigate((target==='main'?MAIN:PAY)+route.path);return;}
   // Only the fixed, validated product/root route goes through the gateway.
   // The server owns the read-only confirmation; the browser never guesses reserve.
   if(target==='check'){navigate(GATEWAY+'/q'+(route.path==='/'?'':route.path));return;}
   status.textContent='Не удалось подтвердить готовность оплаты. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если вы ещё не начинали платёж, можно открыть магазин вручную. Не повторяйте уже начатую оплату.';
   mainLink.href=MAIN+route.path;mainLink.hidden=false;
   payLink.href=PAY+route.path;payLink.hidden=false;
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={resolve,select,run,MAIN,PAY,GATEWAY};
 else run(root).catch(()=>{root.document.getElementById('status').textContent='Переход не подтверждён. Если включён VPN, попробуйте временно отключить его, если это безопасно, или сменить сеть. Если оплата уже начата, сначала проверьте статус этого же заказа. Не повторяйте уже начатый платёж.';});
})(typeof window!=='undefined'?window:globalThis);
