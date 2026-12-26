'use strict';
// Exact bounded projection: no raw DB rows, account IDs, phones, bank data,
// tokens, customer names or unrestricted free-form financial comments.
const MAX_REQUEST=512*1024,MAX_PDF=1024*1024,MAX_ROWS=500,MAX_PAGES=45;
const exact=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const assert=(ok)=>{if(!ok)throw Error('invalid_report');};
const text=(v,max=280)=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v);
function scrub(v,max=280){
 return String(v??'').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-zА-Яа-я]{2,}/g,' ')
  .replace(/(?:\+?\d[\s().-]*){10,}/g,' ').replace(/\[скрыто\]/gi,' ')
  .replace(/#(?=\d)/g,'№').replace(/\s+/g,' ').trim().slice(0,max);
}
const amount=v=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<=1e12&&Math.abs(v*100-Math.round(v*100))<0.01;
const date=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const totalLabels={accrued:'Начислено',commission:'Комиссия',bonuses:'Бонусы',hours:'Оплата часов',held:'Требует сверки',cash_paid:'Денежные выплаты',deposit_settled:'Зачтено авансом',advances:'Внесено авансов',voided_advances:'Аннулировано авансов',refund_offsets:'Удержания за возвраты'};
const currentLabels={pending:'Незакрытые начисления',cash:'К отдельной выплате',blocked:'Недоступно к денежной выплате',deposit_balance_kopecks:'Остаток депозита',deposit_advanced_kopecks:'Внесено авансов за всё время',deposit_settled_kopecks:'Зачтено за всё время',deposit_repaid_kopecks:'Возвращено за всё время',deposit_voided_kopecks:'Аннулировано за всё время'};
const structuredDetails=new Set(['commission','hours','payment','deposit_payout','return','refund_offset']);
function money(n){return Number(n??0);}
const purchaseKinds={
 commission:['Заказ ','Покупка'],return:['Возврат товара ','Возврат товара'],
 refund_offset:['Удержание за возврат ','Удержание за возврат'],
 outstanding_offset:['Незачтённый возврат ','Незачтённый возврат'],
 refund_review:['Сверка возврата ','Сверка возврата']
};
function purchaseLabel(r,numbers){
 const kind=purchaseKinds[r.kind];
 if(!kind)return scrub(r.label,180);
 const raw=String(r.label||'');
 const code=raw.startsWith(kind[0])?raw.slice(kind[0].length).trim():'';
 // Public storefront codes remain recognizable; arbitrary Telegram/UUID/
 // numeric identifiers never leave the server. Number within this report
 // is explicitly labelled and shared by all roles for the same purchase.
 if(/^(?:ХМ|HM|XM)-\d{1,8}$/iu.test(code))
  return kind[1]+' '+code.toUpperCase();
 if(!code)return kind[1];
 if(!numbers.has(code))numbers.set(code,numbers.size+1);
 return kind[1]+' · №'+numbers.get(code)+' в отчёте';
}
// Keep the deployed v2 wire schema unchanged. Product names go in the
// existing visible purchase label; a long basket continues in the detail
// field, after the accounting detail. Never silently omit the remainder.
function purchaseFields(r,numbers){
 const label=purchaseLabel(r,numbers);
 const detail=structuredDetails.has(r.kind)?scrub(r.detail,220):'';
 if(r.kind!=='commission'||!Array.isArray(r.products))return {label,detail};
 if(!r.products.length)return {label:label+' · Состав покупки не сохранён',detail};
 const products=r.products.map(p=>{
  const rawName=scrub(p?.name,1000),rawWeight=scrub(p?.weight,1000);
  const clip=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s;
  const name=clip(rawName,85)||'Товар без сохранённого названия';
  const weight=clip(rawWeight,22);
  const qty=Number(p?.qty);
  return name+(weight?' ('+weight+')':'')+(Number.isSafeInteger(qty)&&qty>0?' × '+qty:'');
 });
 let count=0,shown=label;
 for(;count<products.length;count++){
  const next=shown+' · '+products[count];
  if(next.length>180)break;
  shown=next;
 }
 const tailBudget=220-(detail?detail.length+3:0);
 function suffix(n){return 'ещё '+n+' поз. в MAX';}
 function fitTail(from){
  let tail='',end=from;
  for(;end<products.length;end++){
   const next=tail+(tail?'; ':'Товары: ')+products[end];
   const rest=products.length-end-1;
   if(next.length+(rest?('; '+suffix(rest)).length:0)>tailBudget)break;
   tail=next;
  }
  if(end<products.length){
   const next=tail+(tail?'; ':'')+suffix(products.length-end);
   if(next.length>tailBudget)return null;
   tail=next;
  }
  return tail;
 }
 let tail=fitTail(count);
 if(tail===null){
  // When the financial detail has no free space, put the overflow notice
  // in the label instead, preserving the original accounting detail.
  while(count&&shown.length+3+suffix(products.length-count).length>180){
   count--;shown=label+products.slice(0,count).map(x=>' · '+x).join('');
  }
  shown+=' · '+suffix(products.length-count);
  tail='';
 }
 const extra=detail+(tail?(detail?' · ':'')+tail:'');
 return {label:shown,detail:extra};
}
function displayDate(r){
 const day=String(r.date||'');
 if(!date(day))return scrub(day,32);
 const shown=day.slice(8,10)+'.'+day.slice(5,7)+'.'+day.slice(0,4);
 return r.kind==='commission'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.order_time||'')
  ?shown+', '+r.order_time:shown;
}
// Group only presentation rows for the same exact stored purchase code,
// never by date, product, amount or recipient name. No ledger is changed.
// Sum the recorded, separately rounded amounts in integer kopecks.
const cents=v=>Math.round(Number(v||0)*100);
const fmt=v=>Number(v).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
const rolePriority={partner:0,owner:1,manager:2};
const unique=values=>[...new Set(values.filter(Boolean))];
function groupedAccruals(rows){
 const sorted=(rows||[]).slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.order_time||'99:99').localeCompare(String(b.order_time||'99:99')));
 const groups=new Map(),output=[];
 for(const row of sorted){
  const code=row.kind==='commission'&&String(row.label||'').startsWith('Заказ ')?String(row.label).slice(6).trim():'';
  if(!code){output.push(row);continue;}
  if(!groups.has(code)){const group=[];groups.set(code,group);output.push(group);}
  groups.get(code).push(row);
 }
 return output.map(entry=>{
  if(!Array.isArray(entry))return entry;
  const rows=entry.slice().sort((a,b)=>(rolePriority[a.role]??9)-(rolePriority[b.role]??9));
  if(rows.length===1)return rows[0];
  const first=entry[0],parts=[],rates=rows.filter(r=>typeof r.sale_rate==='number'&&Number.isFinite(r.sale_rate)&&r.sale_rate>=0);
  const bases=rows.filter(r=>typeof r.sale_base==='number'&&Number.isFinite(r.sale_base)).map(r=>cents(r.sale_base));
  if(bases.length===rows.length&&new Set(bases).size===1)parts.push('База '+fmt(bases[0]/100));
  if(rates.length)parts.push('Ставка '+rates.map(r=>(r.sale_rate*100).toLocaleString('ru-RU',{maximumFractionDigits:4})+'%').join(' + '));
  if(rates.length!==rows.length)parts.push(rates.length?'Часть ставок не сохранена':'Ставки не сохранены');
  if(new Set(bases).size>1)parts.push('Базы начислений различаются');
  else if(bases.length!==rows.length)parts.push('База сохранена не для всех начислений');
  const times=unique(rows.map(r=>r.order_time)),days=unique(rows.map(r=>r.date));
  if(times.length>1||days.length>1)parts.push('Даты или время в реестрах различаются');
  const baskets=rows.filter(r=>Array.isArray(r.products)&&r.products.length);
  const basket=baskets.find(r=>r.status==='Закрыто выплатой'||r.status==='Зачтено авансом')||baskets[0];
  if(new Set(baskets.map(r=>JSON.stringify(r.products))).size>1)parts.push('Состав в реестрах различается; сверка в MAX');
  const statuses=new Map();
  for(const r of rows){const status=r.status||'Статус не сохранён';statuses.set(status,(statuses.get(status)||0)+cents(r.amount));}
  const status=statuses.size===1?[...statuses.keys()][0]:[...statuses].map(([s,v])=>s+': '+fmt(v/100)).join(' · ');
  return {...first,amount:rows.reduce((s,r)=>s+cents(r.amount),0)/100,
   role_label:'',point:unique(rows.map(r=>r.point)).join(' / '),
   status,detail:parts.join(' · '),
   order_time:times.length===1?times[0]:first.order_time,
   ...(basket?{products:basket.products}:rows.some(r=>Array.isArray(r.products))?{products:[]}:{} )};
 });
}
function displayStatus(r){
 if(r.kind!=='referral_bonus'||r.status!=='Закрыто выплатой')return r.status;
 const base=r.bonus_paid_by_advance?'Зачтено из аванса':'Выплачено';
 if(!date(r.bonus_paid_date))return base+' · дата выплаты не сохранена';
 const d=r.bonus_paid_date,day=d.slice(8,10)+'.'+d.slice(5,7)+'.'+d.slice(0,4);
 const time=/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.bonus_paid_time||'')?', '+r.bonus_paid_time:'';
 return base+' '+day+time+' (по учёту)';
}
// The existing renderer accepts bounded label/amount pairs. Keep its wire
// protocol, and split referral earnings out of the role that recorded them.
// Use explicit ledger-derived category subtotals; never classify a bonus
// by its text, payment amount or the current identity of the recipient.
function displaySections(d){
 const sections=d.sections||[];
 const total=cents(d.totals?.referral_bonuses),hasCategory=Object.hasOwn(d.totals||{},'referral_bonuses');
 const split=hasCategory&&total>=0&&sections.every(s=>{
  const r=cents(s.totals?.referral_bonuses);
  return r>=0&&r<=cents(s.totals?.bonuses)&&r<=cents(s.totals?.accrued);
 })&&sections.reduce((n,s)=>n+cents(s.totals?.referral_bonuses),0)===total;
 const result=sections.map(s=>({label:scrub(s.role_label.replace('Грумер / рекомендатель','Грумер')+(s.point?' · '+s.point:''),240),amount:split?(cents(s.totals.accrued)-cents(s.totals.referral_bonuses))/100:money(s.totals.accrued)}));
 if(split&&total)result.push({label:'Рекомендатель · бонусы за рекомендации',amount:total/100});
 return result;
}
// Readable sale columns derived from the existing bounded v1 wire row.
// The private order key never appears. Keep a short safe reference for
// returns/clarifications; do not infer rates or bases from rounded amounts.
function compactSale(row){
 const match=String(row.label||'').match(/^Покупка(?: · №(\d+) в отчёте| ((?:ХМ|HM|XM)-\d{1,8}))?(?: · (.*))?$/iu);
 if(!match)return null;
 const ref=match[1]?'№'+match[1]:match[2]||'';
 let products=match[3]||'Состав покупки не сохранён',base='',rate='',extra=[];
 for(const raw of String(row.detail||'').split(' · ')){
  if(!raw)continue;
  const b=raw.match(/^База (.+) ₽$/iu),r=raw.match(/^Ставка (\d+(?:[,.]\d+)?%(?: \+ \d+(?:[,.]\d+)?%)*)$/iu);
  if(b&&!base)base=b[1];
  else if(r&&!rate)rate=r[1];
  else if(/^Реестр №\d+$/u.test(raw)||raw==='Ставки не сохранены'||raw==='База сохранена не для всех начислений')continue;
  else if(raw.startsWith('Товары: '))products+='; '+raw.slice(8);
  else if(/^ещё \d+ поз\. в MAX$/u.test(raw))products+='; '+raw;
  else extra.push(raw);
 }
 const status=row.status==='Не закрыто'?'':row.status==='Закрыто выплатой'?'В':row.status==='Зачтено авансом'?'А':'!';
 if(status==='!')extra.push(row.status||'Статус не сохранён');
 return {date:row.date,ref,products,base,rate,amount:row.amount,status,point:row.point||'',extra:extra.join(' · ')};
}
function salePoint(sales){
 const points=new Set(sales.map(s=>s.point));
 return points.size===1&&sales[0]?.point?sales[0].point:'';
}
// MAX gets the same grouped display columns with the full saved basket,
// not the PDF's bounded projection. Original accounting rows remain intact.
function compactAccrualView(d){
 const numbers=new Map(),sales=[],other=[];
 for(const r of groupedAccruals(d.accruals)){
  if(r.kind!=='commission'){other.push({...r,status:displayStatus(r)});continue;}
  const row={date:displayDate(r),...purchaseFields(r,numbers),amount:money(r.amount),status:scrub(displayStatus(r),180),point:scrub(r.point,120)};
  const sale=compactSale(row);
  if(!sale)throw Error('invalid_sale_display');
  if(Array.isArray(r.products)){
   sale.products=r.products.length?r.products.map(p=>{
    const name=scrub(p?.name,1000)||'Товар без сохранённого названия',weight=scrub(p?.weight,1000),qty=Number(p?.qty);
    return name+(weight?' ('+weight+')':'')+(Number.isSafeInteger(qty)&&qty>0?' × '+qty:'');
   }).join('; '):'Состав покупки не сохранён';
  }
  sales.push(sale);
 }
 return {point:salePoint(sales),sales,other};
}
function project(d,now=new Date()){
 const numbers=new Map();
 const sorted=groupedAccruals(d.accruals);
 const row=r=>({date:displayDate(r),...purchaseFields(r,numbers),amount:money(r.amount),status:scrub(displayStatus(r),180),role:scrub(r.kind==='referral_bonus'?'Рекомендатель':r.role_label,100),point:scrub(r.kind==='referral_bonus'?r.referral_point:r.point,120)});
 const result={recipient:scrub(d.recipient.name,160)||'Получатель',roles:scrub(d.recipient.role_label,180)||'Получатель',period:{start:d.period.start,end:d.period.end},generated:now.toISOString(),
  totals:Object.entries(totalLabels).map(([k,label])=>({label,amount:money(d.totals[k])})),
  current:Object.entries(currentLabels).map(([k,label])=>({label,amount:money(d.current?.[k])/(k.endsWith('_kopecks')?100:1)})),
  sections:displaySections(d),
  accruals:sorted.map(row),operations:(d.operations||[]).map(row),
  notes:[...(d.notes||[]).map(n=>scrub(n,500)),'Одна покупка объединяет фактически начисленные суммы всех ролей этого получателя. Ставки показаны справочно, округления сохранены. Время — Красноярск; номера покупок — порядковые.','Свободные комментарии и контактные данные не передаются в облачный PDF. Полная детализация доступна в центре расчётов.']};
 return validate(result);
}
function validate(r){
 assert(exact(r,['recipient','roles','period','generated','totals','current','sections','accruals','operations','notes']));
 assert(text(r.recipient,160)&&r.recipient.length>0&&text(r.roles,180)&&r.roles.length>0);
 assert(exact(r.period,['start','end'])&&date(r.period.start)&&date(r.period.end)&&r.period.start<=r.period.end&&(Date.parse(r.period.end)-Date.parse(r.period.start))/86400000<=31);
 assert(typeof r.generated==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.generated)&&Number.isFinite(Date.parse(r.generated)));
 for(const [items,max] of [[r.totals,10],[r.current,8],[r.sections,50]]){
  assert(Array.isArray(items)&&items.length<=max&&items.every(x=>exact(x,['label','amount'])&&text(x.label,240)&&amount(x.amount)));
 }
 assert(r.totals.length===10&&r.current.length===8);
 for(const items of [r.accruals,r.operations]){
  assert(Array.isArray(items)&&items.length<=MAX_ROWS&&items.every(x=>exact(x,['date','label','amount','status','role','point','detail'])&&text(x.date,32)&&text(x.label,180)&&amount(x.amount)&&text(x.status,180)&&text(x.role,100)&&text(x.point,120)&&text(x.detail,220)));
 }
 assert(r.accruals.length+r.operations.length<=MAX_ROWS);
 assert(Array.isArray(r.notes)&&r.notes.length<=60&&r.notes.every(x=>text(x,500)));
 assert(Buffer.byteLength(JSON.stringify(r))<=MAX_REQUEST-256);
 return r;
}
module.exports={project,validate,groupedAccruals,displayStatus,compactSale,salePoint,compactAccrualView,MAX_REQUEST,MAX_PDF,MAX_ROWS,MAX_PAGES};
