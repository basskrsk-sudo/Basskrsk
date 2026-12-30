/* hm-dns-incident-candidate-v1. No cloud requests during staging. */
(function(root){
 'use strict';
 const MAIN='https://xn--80adktilqfjfx.xn--p1ai';
 const STAGE='https://hvostmarket-edge.host67.net';
 const RESERVE='https://pay.xn--80adktilqfjfx.xn--p1ai';
 // Do not change until the DNS, TLS, callback and budget gates have been met.
 // The URL, localStorage and visitor cannot enable this switch.
 const ROOT_INCIDENT_ARMED=false;
 const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
 const deny=kind=>({kind,target:null});
 const pointOK=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
 const itemOK=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v!=='.'&&v!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f\ufffd]/u.test(v);
 function product(point,item){
   if(!pointOK(point)||!itemOK(item))return deny('invalid');
   try{return {kind:'product',target:RESERVE+'/p/'+encodeURIComponent(point)+'/'+encodeURIComponent(item)};}
   catch{return deny('invalid');}
 }
 function classify(href){
   if(typeof href!=='string'||href.length>4096||/[\u0000-\u001f\u007f\\]/u.test(href)||/%(?![a-f0-9]{2})/i.test(href))return deny('invalid');
   let u;
   try{u=new URL(href);}catch{return deny('invalid');}
   if(![MAIN,STAGE].includes(u.origin)||u.username||u.password)return deny('source');
   if(u.pathname.length>1024||u.search.length>2048||u.hash||u.pathname.startsWith('//')||/%(?:2f|5c)/i.test(u.pathname))return deny('hold');
   let path;
   try{path=decodeURIComponent(u.pathname);decodeURIComponent(u.search);}catch{return deny('invalid');}
   if(/[\u0000-\u001f\u007f\\\ufffd]/u.test(path))return deny('invalid');
   if(/^\/api(?:\/|$)/i.test(path))return deny('api');
   const seen=new Set(),business=[];
   for(const [k,v] of u.searchParams){
     if(!k||k.length>128||v.length>512||seen.has(k)||/[\u0000-\u001f\u007f\ufffd]/u.test(k+v))return deny('invalid');
     seen.add(k);if(!TRACKING.has(k))business.push(k);
   }
   if(u.searchParams.has('payment_return')||u.searchParams.has('order'))return deny('payment_return');
   if(u.pathname==='/'){
     if(!business.length)return {kind:'home',target:RESERVE+'/'};
     if(business.length===2&&seen.has('ref')&&seen.has('product'))return product(u.searchParams.get('ref'),u.searchParams.get('product'));
     return deny('hold');
   }
   if(u.pathname.startsWith('/p/')){
     if(business.length)return deny('hold');
     const parts=u.pathname.replace(/\/$/,'').split('/');
     if(parts.length!==4)return deny('invalid');
     try{return product(decodeURIComponent(parts[2]),decodeURIComponent(parts[3]));}catch{return deny('invalid');}
   }
   return deny('hold');
 }
 function route(href,armed=ROOT_INCIDENT_ARMED){
   const p=classify(href);
   let main=false;try{main=new URL(href).origin===MAIN;}catch{}
   const live=armed===true&&main;
   return {...p,navigate:live&&p.kind==='product',showScanner:live&&p.kind==='home'};
 }
 function run(win,armed=ROOT_INCIDENT_ARMED){
   const p=route(win.location.href,armed);
   const get=id=>win.document.getElementById(id);
   const link=get('open');link.hidden=true;link.removeAttribute('href');
   get('status').textContent=p.navigate?'Открываем резервную оплату товара…':
       p.showScanner?'Основной магазин временно недоступен. Для новой покупки можно воспользоваться резервным сканером.':
       p.kind==='product'?'Товарный QR распознан. Переход на резерв пока не включён.':
       p.kind==='payment_return'?'Возврат по уже начатому заказу. Повторная оплата не предлагается.':
       p.kind==='api'?'Серверный запрос не поддерживается аварийной страницей.':
       'Основной магазин временно недоступен. Не повторяйте начатую оплату.';
   if(p.navigate||p.showScanner){
     get('stage').hidden=true;link.href=p.target;link.hidden=false;
     if(p.showScanner)link.textContent='Открыть резервный сканер QR';
     if(p.navigate)win.location.replace(p.target);
   }
   return p;
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={MAIN,STAGE,RESERVE,ROOT_INCIDENT_ARMED,classify,route,run};
 else run(root);
})(typeof window!=='undefined'?window:globalThis);
