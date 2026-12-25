'use strict';
// Exact bounded projection: no raw DB rows, account IDs, phones, bank data,
// tokens, customer names or unrestricted free-form financial comments.
const MAX_REQUEST=512*1024,MAX_PDF=1024*1024,MAX_ROWS=500,MAX_PAGES=45;
const exact=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const assert=(ok)=>{if(!ok)throw Error('invalid_report');};
const text=(v,max=280)=>typeof v==='string'&&v.length<=max&&!/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(v);
function scrub(v,max=280){
 return String(v??'').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ')
  .replace(/[\w.+-]+@[\w.-]+\.[A-Za-zА-Яа-я]{2,}/g,'[скрыто]')
  .replace(/(?:\+?\d[\s().-]*){10,}/g,'[скрыто] ').replace(/\s+/g,' ').trim().slice(0,max);
}
const amount=v=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<=1e12&&Math.abs(v*100-Math.round(v*100))<0.01;
const date=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const totalLabels={accrued:'Начислено',commission:'Комиссия',bonuses:'Бонусы',hours:'Оплата часов',held:'Требует сверки',cash_paid:'Денежные выплаты',deposit_settled:'Зачтено авансом',advances:'Внесено авансов',voided_advances:'Аннулировано авансов',refund_offsets:'Удержания за возвраты'};
const currentLabels={pending:'Незакрытые начисления',cash:'К отдельной выплате',blocked:'Недоступно к денежной выплате',deposit_balance_kopecks:'Остаток депозита',deposit_advanced_kopecks:'Внесено авансов за всё время',deposit_settled_kopecks:'Зачтено за всё время',deposit_repaid_kopecks:'Возвращено за всё время',deposit_voided_kopecks:'Аннулировано за всё время'};
const structuredDetails=new Set(['commission','hours','payment','deposit_payout','return','refund_offset']);
function money(n){return Number(n??0);}
function project(d,now=new Date()){
 const row=r=>({date:scrub(r.date,32),label:scrub(r.label,180),amount:money(r.amount),status:scrub(r.status,180),role:scrub(r.role_label,100),point:scrub(r.point,120),detail:structuredDetails.has(r.kind)?scrub(r.detail,220):''});
 const result={recipient:scrub(d.recipient.name,160),roles:scrub(d.recipient.role_label,180),period:{start:d.period.start,end:d.period.end},generated:now.toISOString(),
  totals:Object.entries(totalLabels).map(([k,label])=>({label,amount:money(d.totals[k])})),
  current:Object.entries(currentLabels).map(([k,label])=>({label,amount:money(d.current?.[k])/(k.endsWith('_kopecks')?100:1)})),
  sections:(d.sections||[]).map(s=>({label:scrub(s.role_label+(s.point?' · '+s.point:''),240),amount:money(s.totals.accrued)})),
  accruals:(d.accruals||[]).map(row),operations:(d.operations||[]).map(row),
  notes:[...(d.notes||[]).map(n=>scrub(n,500)),'Свободные комментарии и контактные данные не передаются в облачный PDF. Полная детализация доступна в центре расчётов.']};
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
module.exports={project,validate,MAX_REQUEST,MAX_PDF,MAX_ROWS,MAX_PAGES};
