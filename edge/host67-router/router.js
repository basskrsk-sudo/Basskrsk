/* hm-host67-router-v2 — stage only, no automatic cloud usage. */
(function(root){
 'use strict';
 const STAGE='https://hvostmarket-edge.host67.net';
 const MAIN='https://xn--80adktilqfjfx.xn--p1ai';
 const GATEWAY='https://qr.xn--80adktilqfjfx.xn--p1ai';
 // Budget is a hard gate, not a URL option or a browser preference.
 // Changing this constant requires a separate reviewed change with billing
 // evidence. The root hostname is not an allowed source, even in live mode.
 const LIVE_GATEWAY_ENABLED=false;
 const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
 const invalid=()=>({kind:'invalid',destination:null});
 const hold=kind=>({kind,destination:null});
 const pointOK=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
 const itemOK=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v!=='.'&&v!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f\ufffd]/u.test(v);
 const encode=v=>encodeURIComponent(v);
 function product(point,item){
   if(!pointOK(point)||!itemOK(item))return invalid();
   try{return {kind:'product',destination:GATEWAY+'/q/p/'+encode(point)+'/'+encode(item)};}catch{return invalid();}
 }
 function primary(u,kind='primary'){
   // Never interpret the original path as an absolute/protocol-relative URL.
   const next=new URL(MAIN);
   next.pathname=u.pathname;next.search=u.search;next.hash=u.hash;
   if(next.origin!==MAIN)return invalid();
   return {kind,destination:next.href};
 }
 function classify(href){
   if(typeof href!=='string'||href.length>4096||/[\u0000-\u001f\u007f\\]/u.test(href)||/%(?![a-f0-9]{2})/i.test(href))return invalid();
   let u;
   try{u=new URL(href);}catch{return invalid();}
   if(u.origin!==STAGE||u.username||u.password)return hold('source_blocked');
   if(u.pathname.length>1024||u.search.length>2048||u.hash.length>1024||u.pathname.startsWith('//')||/%(?:2f|5c)/i.test(u.pathname))return invalid();
   // Reject malformed UTF-8 rather than letting URLSearchParams repair it.
   let decodedPath;
   try{decodedPath=decodeURIComponent(u.pathname);decodeURIComponent(u.search);decodeURIComponent(u.hash);}catch{return invalid();}
   if(/[\u0000-\u001f\u007f\\\ufffd]/u.test(decodedPath))return invalid();
   if(/^\/api(?:\/|$)/i.test(decodedPath))return hold('server_required');
   const q=u.searchParams,seen=new Set(),business=[];
   for(const [key,value] of q){
     if(!key||key.length>128||seen.has(key)||value.length>512||/[\u0000-\u001f\u007f\ufffd]/u.test(key+value))return invalid();
     seen.add(key);if(!TRACKING.has(key))business.push(key);
   }
   // A return from an existing payment, fragments and non-product routes
   // may only go to the primary origin, never to the independent QR gateway.
   if(q.has('payment_return')||u.hash)return primary(u,'primary_only');
   if(u.pathname==='/'){
     if(!business.length)return primary(u,'home');
     if(q.has('ref')&&q.has('product')&&business.length===2)return product(q.get('ref'),q.get('product'));
     return primary(u,'primary_only');
   }
   if(u.pathname.startsWith('/p/')){
     const parts=u.pathname.replace(/\/$/,'').split('/');
     if(parts.length!==4)return invalid();
     let point,item;
     try{point=decodeURIComponent(parts[2]);item=decodeURIComponent(parts[3]);}catch{return invalid();}
     if(!pointOK(point)||!itemOK(item))return invalid();
     if(business.length)return primary(u,'primary_only');
     return product(point,item);
   }
   return primary(u,'primary_only');
 }
 function route(href,enabled=LIVE_GATEWAY_ENABLED){
   const plan=classify(href);
   // No live redirects in the shipped preview. Only fixed HTTPS origins,
   // one navigation and no fetch/retry/POST. The existing gateway selects
   // main/reserve/hold. Never independently infer reserve readiness.
   const navigate=enabled===true&&typeof plan.destination==='string';
   return {...plan,navigate};
 }
 function run(win,enabled=LIVE_GATEWAY_ENABLED){
   const r=route(win.location.href,enabled);
   const names={product:'Товарный QR',home:'Главная страница',primary_only:'Только основной сайт',invalid:'Некорректная ссылка',server_required:'API / вебхук',source_blocked:'Этот домен не допущен'};
   const targets={product:'Независимый QR-шлюз: qr.хвостмаркет.рф → основной или резервный магазин',home:'Основной магазин: хвостмаркет.рф',primary_only:'Только основной магазин; не отправляем в резерв',invalid:'Переход запрещён',server_required:'Требуется сервер Amvera; статический хостинг не принимает платёжные запросы',source_blocked:'Переход запрещён, чтобы исключить цикл'};
   const write=(id,value)=>{win.document.getElementById(id).textContent=value;};
   const link=win.document.getElementById('continue');
   link.hidden=true;link.removeAttribute('href');
   write('kind',names[r.kind]);write('target',targets[r.kind]);
   write('mode',r.navigate?'Разрешённый тестовый переход':'Проверка без внешних запросов');
   write('status',r.navigate?'Открываем подтверждённое направление…':r.destination?'Маршрут распознан. Переход не выполняется.':'Автоматический переход заблокирован.');
   if(r.navigate){
     link.href=r.destination;link.hidden=false;win.location.replace(r.destination);
   }
   return r;
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={classify,route,run,STAGE,MAIN,GATEWAY,LIVE_GATEWAY_ENABLED};
 else run(root);
})(typeof window!=='undefined'?window:globalThis);
