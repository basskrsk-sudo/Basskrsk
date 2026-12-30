/* hm-host67-free-probe-v1 */
(function(root){
 'use strict';
 // Synthetic test values only. Never forwards or displays a real order, or makes network calls.
 const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
 const result=(kind,route)=>({kind,route});
 const qr=()=>result('product','/q/p/TEST/TEST');
 const invalid=()=>result('invalid','none');
 function inspect(href){
  let u;try{u=new URL(href);}catch{return invalid();}
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search.length>2048||u.pathname.length>1024)return invalid();
  if(u.pathname==='/api'||u.pathname.startsWith('/api/'))return result('api','server-required');
  const q=u.searchParams,seen=new Set();
  for(const [k,v] of q){if(seen.has(k)||v.length>512||/[\x00-\x1f\x7f]/.test(k+v))return invalid();seen.add(k);}
  if(q.has('payment_return')||u.hash)return result('primary','primary-only');
  const business=[...q.keys()].filter(k=>!TRACKING.has(k));
  if(u.pathname==='/'){
   if(!business.length)return result('home','primary-only');
   if(q.has('ref')&&q.has('product')&&business.length===2)return q.get('ref')==='TEST'&&q.get('product')==='TEST'?qr():result('not-synthetic','none');
   return result('primary','primary-only');
  }
  if(u.pathname.startsWith('/p/')){
   if(business.length)return result('primary','primary-only');
   if(/^\/p\/TEST\/TEST\/?$/.test(u.pathname))return qr();
   return result('not-synthetic','none');
  }
  return result('primary','primary-only');
 }
 const cases=[['/','home'],['/?ref=TEST&product=TEST','product'],['/?product=TEST&ref=TEST&utm_campaign=qr','product'],['/p/TEST/TEST','product'],['/p/TEST/TEST/','product'],['/p/TEST/TEST?utm_source=qr_test','product'],['/p/TEST/TEST?payment_return=TEST','primary'],['/?ref=TEST&product=TEST&payment_return=TEST','primary'],['/?ref=TEST&ref=OTHER&product=TEST','invalid'],['/?ref=TEST&product=TEST&product=OTHER','invalid'],['/p/TEST/TEST?next=https://evil.example','primary'],['/p/TEST/OTHER','not-synthetic'],['/p/TEST/%2F','not-synthetic'],['/api/yookassa-webhook','api'],['/api/max/webhook','api'],['/gift/TEST','primary'],['/login.html#auth','primary'],['/?utm_source=%00','invalid'],['/p/TEST/TEST?utm_source=one&utm_source=two','invalid']];
 function selfTest(){const passed=cases.filter(([path,expected])=>inspect('https://probe.invalid'+path).kind===expected).length;return {passed,total:cases.length};}
 if(typeof module!=='undefined'&&module.exports){module.exports={inspect,selfTest,cases};return;}
 const names={product:'Товарный QR (тестовые данные)',home:'Главная страница',primary:'Ссылка только на основной сайт',invalid:'Некорректная ссылка',api:'API / вебхук — необходим сервер','not-synthetic':'Не тестовый товар — переход запрещён'};
 const targets={none:'Переход запрещён','primary-only':'Только основной сайт; резерв не выбирается','server-required':'Статический хостинг не обрабатывает вебхук','/q/p/TEST/TEST':'/q/p/TEST/TEST — переход не выполняется'};
 const r=inspect(root.location.href),t=selfTest();
 const write=(id,value)=>root.document.getElementById(id).textContent=value;
 write('https',root.location.protocol==='https:'?'Да':'Нет — необходим действующий HTTPS');
 write('route',names[r.kind]);write('target',targets[r.route]);write('tests',t.passed+' / '+t.total);
 write('status',t.passed===t.total?'Страница и тестовый JavaScript загружены':'Ошибка локальных тестов');
})(typeof window!=='undefined'?window:globalThis);
