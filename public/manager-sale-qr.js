// MAX on-demand product QR display. No order creation, inventory writes,
// payment requests, third-party QR service or background polling.
(function(){
'use strict';
let libraryFlight=null;
function library(){
 if(typeof window.QRCode==='function')return Promise.resolve(window.QRCode);
 if(libraryFlight)return libraryFlight;
 libraryFlight=new Promise((resolve,reject)=>{
  const script=document.createElement('script');
  script.src='/qrcode.min.js';script.async=true;
  const timer=setTimeout(()=>finish(false),8000);
  function finish(ok){
   clearTimeout(timer);script.onload=null;script.onerror=null;
   if(ok&&typeof window.QRCode==='function')resolve(window.QRCode);
   else{script.remove();reject(Error('Не удалось загрузить генератор QR. Повторите попытку.'));}
  }
  script.onload=()=>finish(true);script.onerror=()=>finish(false);
  document.head.append(script);
 }).finally(()=>{libraryFlight=null;});
 return libraryFlight;
}
async function request(token,point,fetchImpl=fetch){
 const res=await fetchImpl('/api/managers/me/sale-qr'+(point?'?point_id='+encodeURIComponent(point):''),{
  cache:'no-store',redirect:'error',headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)
 });
 const data=await res.json();
 if(!res.ok)throw Error(data.error||'Не удалось загрузить товары.');
 return data;
}
function purchaseURL(route,point,slug){
 const u=new URL(route.product(point,slug));
 if(u.protocol!=='https:'||u.username||u.password||u.port)throw Error('Некорректный адрес QR.');
 return u.href;
}
async function open({root,token,isValid=()=>true,onBack,fetchImpl=fetch}){
 if(!isValid())return;
 const valid=()=>root.isConnected&&isValid();
 let seq=0,model={points:[]},point='',slug='',filter='';
 root.replaceChildren();
 function node(tag,parent,value,cls){
  const el=document.createElement(tag);if(cls)el.className=cls;if(value!==undefined)el.textContent=value;
  if(parent)parent.append(el);return el;
 }
 function button(parent,label,fn,primary=false){
  const b=node('button',parent,label,primary?'work-primary':'work-secondary');b.type='button';b.addEventListener('click',fn);return b;
 }
 button(root,'← В кабинет менеджера',()=>{if(valid())onBack();});
 const panel=node('section',root,undefined,'work-surface');
 node('h2',panel,'📱 QR-коды для продажи');
 node('p',panel,'Покупатель сканирует товарный QR с экрана и оплачивает покупку на сайте.','work-note');
 const status=node('p',panel,'Загружаем точки…','work-note');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
 const select=node('select',panel,undefined,'work-register-input');select.setAttribute('aria-label','Точка продажи');
 const search=node('input',panel,undefined,'work-register-input');search.type='search';search.placeholder='Поиск товара';search.setAttribute('aria-label','Поиск товара');
 const refresh=button(panel,'Обновить товары и остатки',()=>load(point,true));
 const list=node('div',panel),display=node('div',panel);
 const money=n=>Number(n).toLocaleString('ru-RU')+' ₽';
 const description=p=>p.variants.map(v=>v.weight+' · '+money(v.price)+' · '+v.qty+' шт.').join('\n');
 function renderPoints(){
  select.replaceChildren();
  const first=node('option',select,'Выберите свою точку');first.value='';
  for(const p of model.points){const o=node('option',select,p.name+(p.addr?' · '+p.addr:''));o.value=p.id;}
  select.value=point;select.disabled=!model.points.length;
 }
 function renderList(){
  list.replaceChildren();
  const visible=(model.products||[]).filter(p=>(p.name+' '+p.variants.map(v=>v.weight).join(' ')).toLowerCase().includes(filter));
  if(!point)return;
  if(!visible.length){node('p',list,filter?'Ничего не найдено.':'Нет товаров в наличии для продажи.','work-note');return;}
  for(const p of visible){
   const row=node('div',list);row.style.cssText='padding:10px 0;border-bottom:1px solid #d5e0d6';
   node('strong',row,(p.icon?p.icon+' ':'')+p.name);
   const desc=node('p',row,description(p),'work-note');desc.style.whiteSpace='pre-line';
   button(row,'Показать QR',()=>show(p.slug),true);
  }
 }
 async function load(next,keep=false){
  const requestId=++seq;const wanted=keep?slug:'';
  point=next;slug='';display.replaceChildren();list.replaceChildren();list.hidden=false;search.hidden=false;
  search.disabled=refresh.disabled=select.disabled=true;
  status.textContent='Загружаем актуальные товары…';
  try{
   const data=await request(token,next,fetchImpl);
   if(!valid()||requestId!==seq)return;
   model=data;
   if(!next&&data.points.length===1){point=data.points[0].id;return load(point);}
   if(next&&data.point?.id!==next)throw Error('Точка не подтверждена сервером.');
   renderPoints();renderList();
   status.textContent=next?(data.products||[]).length+' товаров в наличии':data.points.length?'Выберите точку продажи.':'У вас нет действующих закреплённых точек.';
   search.disabled=false;refresh.disabled=false;select.disabled=!model.points.length;
   if(wanted&&(data.products||[]).some(p=>p.slug===wanted))await show(wanted);
  }catch(error){
   if(!valid()||requestId!==seq)return;
   model={points:[],products:[]};point='';slug='';renderPoints();display.replaceChildren();list.replaceChildren();
   status.textContent=error.message||'Не удалось загрузить товары. Обновите раздел.';
  }finally{if(valid()&&requestId===seq){search.disabled=false;refresh.disabled=false;select.disabled=!model.points.length;}}
 }
 async function show(productSlug){
  const p=(model.products||[]).find(x=>x.slug===productSlug);
  if(!valid()||!p||!point)return;
  const requestId=++seq,selectedPoint=point;slug=productSlug;
  display.replaceChildren();list.hidden=true;search.hidden=true;
  button(display,'← К списку товаров',()=>{++seq;slug='';display.replaceChildren();list.hidden=false;search.hidden=false;renderList();status.textContent=(model.products||[]).length+' товаров в наличии';});
  node('h3',display,p.name);
  node('p',display,model.point.name,'work-note');
  const desc=node('p',display,description(p),'work-note');desc.style.whiteSpace='pre-line';
  const qr=node('div',display);qr.style.cssText='background:#fff;padding:18px;border-radius:12px;width:fit-content;max-width:100%;margin:12px auto;box-sizing:border-box';
  qr.setAttribute('aria-label','QR-код покупки товара');
  status.textContent='Проверяем маршрут QR…';
  try{
   if(!window.TAIGA_QR)throw Error('Маршрут QR не загружен.');
   // Revalidate assignment and availability each time a QR is opened.
   const [fresh,QRCode]=await Promise.all([request(token,selectedPoint,fetchImpl),library(),window.TAIGA_QR.load()]);
   if(!valid()||requestId!==seq||point!==selectedPoint)return;
   if(fresh.point?.id!==selectedPoint)throw Error('Точка больше недоступна.');
   const product=(fresh.products||[]).find(x=>x.slug===productSlug);
   model=fresh;
   if(!product)throw Error('Товар больше не доступен для продажи. Обновите остатки.');
   desc.textContent=description(product);
   const url=purchaseURL(window.TAIGA_QR,selectedPoint,productSlug);
   const size=Math.max(160,Math.min(320,(display.clientWidth||300)-42));
   new QRCode(qr,{text:url,width:size,height:size,colorDark:'#000000',colorLight:'#ffffff',correctLevel:QRCode.CorrectLevel.M});
   node('p',display,'Покажите код клиенту. На сайте он выберет фасовку и грумера. Цена и остаток проверяются при покупке.','work-note');
   const link=node('a',display,'Открыть страницу покупки','work-secondary');link.href=url;link.target='_blank';link.rel='noopener noreferrer';
   button(display,'Скопировать ссылку',async()=>{
    try{await navigator.clipboard.writeText(url);if(valid()&&requestId===seq)status.textContent='Ссылка скопирована.';}
    catch(_){if(!valid()||requestId!==seq)return;const field=node('input',display,undefined,'work-register-input');field.readOnly=true;field.value=url;field.select();status.textContent='Скопируйте выделенную ссылку.';}
   });
   status.textContent='QR готов · '+(window.TAIGA_QR.status()||'');
  }catch(error){if(valid()&&requestId===seq){qr.replaceChildren();status.textContent=error.message||'Не удалось показать QR.';button(display,'Повторить',()=>load(selectedPoint,true));}}
 }
 select.addEventListener('change',()=>{list.hidden=false;search.hidden=false;filter='';search.value='';void load(select.value);});
 search.addEventListener('input',()=>{filter=search.value.trim().toLowerCase();renderList();});
 await load('');
}
window.HvostManagerSaleQr={open,purchaseURL,request};
})();
