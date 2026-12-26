'use strict';
// On-demand read-only accounting statement. Financial sources are the original
// ledgers, not the current list of pending recipients or archived PDF files.
const {roleConfig,enrichReportOrders}=require('./payout-reports');
const {unpaidOrderQuery}=require('./payout-read-batches');
const {netOrder,isPayable,corrections}=require('./commission-refunds');
const {getBonuses}=require('./report-bonuses');
const {payoutMethodLabel}=require('./payout-methods');
const OFFSET=7*3600000;
const labels={partner:'Грумер',owner:'Владелец',manager:'Менеджер'};
const kinds={commission:'Комиссия',referral_bonus:'Бонус за рекомендацию',manual_bonus:'Бонус компании',launch_bonus:'Прежний бонус запуска',hours:'Оплата часов'};
const clean=s=>String(s??'').replace(/[\x00-\x1f\x7f]/g,' ').trim();
const sqlTime=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
function moment(v){
 const s=String(v||'').trim();
 if(!s)return NaN;
 return Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(s)?s.replace(' ','T')+'Z':s);
}
function localDay(ms){return new Date(ms+OFFSET).toISOString().slice(0,10);}
// Legacy snapshots may contain only a calendar date: never invent midnight.
// UTC SQLite timestamps and timestamps with explicit offsets use the same
// Krasnoyarsk conversion as the established report period.
function orderClock(v){
 const s=String(v||'').trim();
 if(!/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?$/i.test(s))return '';
 const ms=moment(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d$/.test(s)?s+':00':s);
 return Number.isFinite(ms)?new Date(ms+OFFSET).toISOString().slice(11,16):'';
}
function period(mode='cycle',now=new Date()){
 if(!['cycle','calendar'].includes(mode))throw Object.assign(Error('Выберите расчётный или календарный месяц'),{statusCode:400,publicMessage:true});
 let start,end;
 if(mode==='cycle'){
  const p=require('./payout-brief').monthlyPayoutPeriod(now);
  start=Date.parse(p.start);end=Date.parse(p.end_exclusive);
 }else{
  const d=new Date(now.getTime()+OFFSET),y=d.getUTCFullYear(),m=d.getUTCMonth();
  start=Date.UTC(y,m-1,1)-OFFSET;end=Date.UTC(y,m,1)-OFFSET;
 }
 return {mode,start:localDay(start),end:localDay(end-1),from:sqlTime(start),until:sqlTime(end),start_ms:start,end_ms:end};
}
const sum=(rows,predicate=()=>true)=>rows.reduce((n,r)=>n+(predicate(r)?Number(r.amount||0):0),0);
function build(db,role,id,mode='cycle',now=new Date()){
 const c=roleConfig(role),p=period(mode,now);
 const account=db.prepare('SELECT id,full_name'+(role==='partner'?',partner_type':'')+' FROM '+c.table+' WHERE id=?').get(id);
 if(!account)throw Object.assign(Error('Получатель не найден'),{statusCode:404,publicMessage:true});
 const within=v=>{const ms=moment(v);return ms>=p.start_ms&&ms<p.end_ms;};
 const withinDay=d=>typeof d==='string'&&d>=p.start&&d<=p.end;
 const date=v=>Number.isFinite(moment(v))?localDay(moment(v)):'Дата не сохранена';
 const accruals=[],operations=[],notes=[],saleSources=[];
 const line=(target,kind,day,label,amount,status='',detail='')=>target.push({kind,date:day,label:clean(label),amount:Number(amount||0),status:clean(status),detail:clean(detail)});
 const add=(kind,day,label,amount,status,detail,orderTime='')=>{
  line(accruals,kind,day,label,amount,status,detail);
  if(orderTime)accruals.at(-1).order_time=orderTime;
 };
 // Product information is presentation only. Fetch missing historical items
 // in the existing bounded batches, never one query per sale or current SKU.
 const addSale=(code,day,amount,status,detail,time,products,rate,base)=>{
  add('commission',day,'Заказ '+code,amount,status,detail,time);
  const row=accruals.at(-1);
  // Snapshot rates/bases are optional: do not infer them from rounded money.
  row.sale_rate=rate!=null&&Number.isFinite(Number(rate))?Number(rate):null;
  row.sale_base=base!=null&&Number.isFinite(Number(base))?Number(base):null;
  saleSources.push({row,order_code:code,date:day,products});
 };
 const op=(kind,day,label,amount,status,detail)=>line(operations,kind,day,label,amount,status,detail);
 // Pending commission uses the exact same query and calculation as payout
 // previews, including the manager hourly cutoff and net refunded revenue.
 const unpaid=db.prepare(unpaidOrderQuery(role)).all(id).map(netOrder);
 for(const o of unpaid)if(within(o.created_at)&&isPayable(o)&&o.commission_amount>0)
  addSale(o.order_code,date(o.created_at),o.commission_amount,'Не закрыто',
    'База '+o.total+' ₽ · ставка '+(Number(o.commission_rate)*100).toLocaleString('ru-RU')+'%',orderClock(o.created_at),undefined,o.commission_rate,o.total);
 // Paid commission belongs to the saved payout recipient, not a mutable
 // point assignment. Never calculate an already paid amount using a new rate.
 const paidItems=db.prepare('SELECT i.order_code,i.commission_amount,i.payout_id,o.created_at,p.payout_method,r.snapshot_json FROM '+c.items+' i JOIN '+c.payouts+' p ON p.id=i.payout_id LEFT JOIN orders o ON o.id=i.order_id LEFT JOIN payout_reports r ON r.role=? AND r.payout_id=p.id WHERE p.'+c.id+'=? AND (o.created_at IS NULL OR (o.created_at>=? AND o.created_at<?)) ORDER BY i.id').all(role,id,p.from,p.until);
 let undatedSales=0;const saved=new Map();
 for(const x of paidItems){
  if(!saved.has(x.payout_id)){let items=[];try{items=JSON.parse(x.snapshot_json||'{}').items||[];}catch(_){}saved.set(x.payout_id,new Map(items.map(i=>[i.order_code,i])));}
  const historic=saved.get(x.payout_id).get(x.order_code);
  const when=historic?.date||x.created_at;
  if(!Number.isFinite(moment(when))){undatedSales++;continue;}
  if(within(when)){
   const day=date(when);
   const time=orderClock(when)||(date(x.created_at)===day?orderClock(x.created_at):'');
   addSale(x.order_code,day,x.commission_amount,x.payout_method==='deposit'?'Зачтено авансом':'Закрыто выплатой','Реестр #'+x.payout_id+(historic?.rate!=null?' · ставка '+Number(historic.rate)*100+'%':''),time,historic?.products,historic?.rate,historic?.base);
  }
 }
 if(saleSources.length){
  const enriched=enrichReportOrders(db,{items:saleSources.map(({order_code,date,products})=>({order_code,date,products}))}).items;
  for(let i=0;i<saleSources.length;i++){
   // Only the three explicitly permitted fields; no raw order/item objects.
   saleSources[i].row.products=(enriched[i].products||[]).map(x=>{
    const qty=Number(x?.qty);
    return {name:clean(x?.name),weight:clean(x?.weight),qty:Number.isSafeInteger(qty)&&qty>0?qty:null};
   });
  }
 }
 if(undatedSales)notes.push('Исторические строки без сохранённой даты заказа: '+undatedSales+'. Их нельзя отнести к месяцу.');
 const bonuses=getBonuses(db,role,id);
 let undatedBonuses=0;
 for(const [state,items] of [['Не закрыто',bonuses.pending],['Закрыто выплатой',bonuses.paid],['Требует сверки',bonuses.held||[]]]){
  for(const b of items){
   if(b.bonus_type==='manual_bonus')continue;
   if(!Number.isFinite(moment(b.accrued_at))){undatedBonuses++;continue;}
   if(within(b.accrued_at)){
    add(role==='manager'?'launch_bonus':'referral_bonus',date(b.accrued_at),role==='manager'?'Бонус запуска':'Рекомендация',b.amount,state,[b.point_name,b.reason].filter(Boolean).join(' · '));
    if(role!=='manager')accruals.at(-1).referral_point=clean(b.point_name);
    if(role!=='manager'&&state==='Закрыто выплатой'){
     const row=accruals.at(-1);
     if(Number.isFinite(moment(b.paid_at))){
      row.bonus_paid_date=date(b.paid_at);
      row.bonus_paid_time=orderClock(b.paid_at);
     }
     row.bonus_paid_by_advance=b.payout_method==='deposit';
    }
   }
  }
 }
 if(undatedBonuses)notes.push('Бонусы без сохранённой даты начисления: '+undatedBonuses+'. В сумму месяца не включены; датированные выплаты этих бонусов показаны в операциях.');
 if(role!=='manager'){
  const manual=db.prepare('SELECT a.id,a.amount,a.reason,a.point_name,a.accrued_at,a.voided_at,a.void_reason,p.id payout_id FROM manual_bonus_accruals a LEFT JOIN manual_bonus_payouts p ON p.manual_bonus_id=a.id WHERE a.role=? AND a.recipient_id=? AND ((a.accrued_at>=? AND a.accrued_at<?) OR (a.voided_at>=? AND a.voided_at<?))').all(role,id,p.from,p.until,p.from,p.until);
  for(const b of manual){
   if(within(b.accrued_at))add('manual_bonus',date(b.accrued_at),'Бонус компании #'+b.id,b.amount,b.voided_at?'Аннулировано':b.payout_id?'Закрыто выплатой':'Не закрыто',[b.point_name,b.reason].filter(Boolean).join(' · '));
   if(within(b.voided_at))op('void_bonus',date(b.voided_at),'Аннулирование бонуса #'+b.id,-b.amount,'Учётная операция',b.void_reason);
  }
 }
 const cash=[];
 function payments(table,condition,args,kind){
  const rs=db.prepare('SELECT id,amount,payout_method,paid_at FROM '+table+' WHERE '+condition+' AND paid_at>=? AND paid_at<? ORDER BY paid_at,id').all(...args,p.from,p.until);
  for(const x of rs){
   if(!within(x.paid_at))continue;
   const deposit=x.payout_method==='deposit';
   op(deposit?'deposit_payout':'payment',date(x.paid_at),kinds[kind]+' · выплата #'+x.id,x.amount,deposit?'Зачёт аванса, не перевод':'Зафиксировано',payoutMethodLabel(x.payout_method));
   if(!deposit)cash.push(x);
  }
 }
 payments(c.payouts,c.id+'=?',[id],'commission');
 if(role==='manager'){
  payments('manager_launch_bonus_payouts','manager_id=?',[id],'launch_bonus');
  payments('manager_hour_payouts','manager_id=?',[id],'hours');
  for(const w of db.prepare('SELECT * FROM manager_hour_entries WHERE manager_id=? AND work_day>=? AND work_day<=? ORDER BY work_day,id').all(id,p.start,p.end)){
   add('hours',w.work_day,'Рабочее время',w.amount,w.payout_id?'Закрыто выплатой':'Не закрыто',w.minutes+' мин · '+w.rate+' ₽/час');
  }
  for(const w of db.prepare('SELECT c.*,h.work_day FROM manager_hour_corrections c JOIN manager_hour_entries h ON h.id=c.entry_id WHERE h.manager_id=? AND c.created_at>=? AND c.created_at<? ORDER BY c.id').all(id,p.from,p.until)){
   op('hours_correction',date(w.created_at),'Исправление часов за '+w.work_day,w.new_amount-w.old_amount,'Учётная операция',w.old_minutes+' → '+w.new_minutes+' мин · '+w.reason);
  }
 }else{
  payments('manual_bonus_payouts','role=? AND recipient_id=?',[role,id],'manual_bonus');
  payments('referral_bonus_payouts','role=? AND recipient_id=?',[role,id],'referral_bonus');
 }
 // Cancellations archive and remove original payout ledger rows. Preserve
 // both dated events; a reversal is not a bank refund.
 for(const x of db.prepare('SELECT * FROM payout_cancellations WHERE role=? AND recipient_id=? AND ((paid_at>=? AND paid_at<?) OR (created_at>=? AND created_at<?)) ORDER BY id').all(role,id,p.from,p.until,p.from,p.until)){
  let method=null;try{method=JSON.parse(x.snapshot_json).payout?.payout_method||null;}catch(_){}
  if(within(x.paid_at))op('cancelled_payment',date(x.paid_at),(kinds[x.payout_type]||'Выплата')+' #'+x.payout_id,x.amount,'Впоследствии отменено',payoutMethodLabel(method));
  if(within(x.created_at))op('cancellation',date(x.created_at),'Отмена выплаты #'+x.payout_id,-x.amount,'Учётная операция, не возврат денег',x.reason);
 }
 for(const x of db.prepare('SELECT * FROM commission_refund_offsets WHERE role=? AND recipient_id=? AND created_at>=? AND created_at<? ORDER BY created_at,original_item_id').all(role,id,p.from,p.until))
  op('refund_offset',date(x.created_at),'Удержание за возврат '+x.order_code,-x.amount,'Учтено при выплате','Выплата #'+x.payout_id+' · возврат товара '+x.refunded_amount+' ₽');
 // Show the actual recorded refund separately from withholding; the refund
 // amount is retail revenue, not a new deduction from the partner's balance.
 const scope=role==='partner'?'o.partner_id=?':role==='owner'?'o.point_id=(SELECT point_id FROM salon_owners WHERE id=?)':'o.point_id IN (SELECT id FROM points WHERE manager_id=?)';
 const managerCut=role==='manager'?" AND o.created_at < '"+require('./manager-compensation-policy').MANAGER_HOURLY_FROM_UTC+"'":'';
 const refunds=db.prepare('SELECT o.order_code,o.total,o.refunded_amount,o.refunded_at FROM orders o WHERE o.refunded_at>=? AND o.refunded_at<? AND (('+scope+managerCut+') OR EXISTS(SELECT 1 FROM '+c.items+' i JOIN '+c.payouts+' p ON p.id=i.payout_id WHERE i.order_id=o.id AND p.'+c.id+'=?)) ORDER BY o.refunded_at,o.id').all(p.from,p.until,id,id);
 for(const x of refunds)op('return',date(x.refunded_at),'Возврат товара '+x.order_code,Number(x.refunded_amount??x.total),'Справочно: сумма возврата покупателю','Не вычитается второй раз из вознаграждения');
 const debt=corrections(db,role,id);
 for(const x of debt.due)op('outstanding_offset','На дату отчёта','Незачтённый возврат '+x.order_code,-x.amount,'Ожидает удержания','Вне итогов операций месяца');
 for(const x of debt.review)op('refund_review','На дату отчёта','Сверка возврата '+x.order_code,Math.max(0,x.paid_commission-x.recovered),'Требует ручной сверки','Историческая ставка не подтверждена');
 if(role!=='manager'&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_deposit_entries'").get()){
  const voidTable=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_deposit_voids'").get();
  const voidJoin=voidTable?' LEFT JOIN partner_deposit_voids v ON v.operation_id=e.operation_id':'';
  for(const x of db.prepare('SELECT e.*,p.name point_name'+(voidTable?',v.reason,v.source_id':'')+' FROM partner_deposit_entries e LEFT JOIN points p ON p.id=e.point_id'+voidJoin+' WHERE e.role=? AND e.account_id=? AND e.created_at>=? AND e.created_at<? ORDER BY e.created_at,e.operation_id').all(role,id,p.from,p.until)){
   const k=x.operation_id.split(':')[0],l={advance:'Внесение аванса',repayment:'Возврат аванса партнёром',offset:'Зачёт из аванса',reverse:'Отмена зачёта',void:'Аннулирование ошибочного аванса'}[k]||'Операция депозита';
   op('deposit_'+k,date(x.created_at),l,x.amount_kopecks/100,k==='void'?'Исправление учёта, не возврат денег':'Движение авансового остатка',[x.point_name||x.point_id,x.reason,x.source_id].filter(Boolean).join(' · '));
  }
  notes.push('Депозитные движения показаны по данной роли. При общем депозите второй роли операции не дублируются.');
 }
 accruals.sort((a,b)=>a.date.localeCompare(b.date)||a.kind.localeCompare(b.kind));
 operations.sort((a,b)=>a.date.localeCompare(b.date)||a.kind.localeCompare(b.kind));
 const active=x=>!['Аннулировано','Требует сверки'].includes(x.status);
 // A referral bonus is a distinct source of income. The underlying owner
 // or partner ledger is still the authoritative payout recipient.
 const roles=new Set([role==='partner'&&account.partner_type==='referrer'?'Рекомендатель':labels[role]]);
 if(accruals.some(x=>x.kind==='referral_bonus')||operations.some(x=>x.label.startsWith('Бонус за рекомендацию')))roles.add('Рекомендатель');
 return {recipient:{role,id,name:account.full_name,role_label:[...roles].join(' + ')},period:{mode:p.mode,start:p.start,end:p.end},accruals,operations,
  totals:{accrued:sum(accruals,active),commission:sum(accruals,x=>active(x)&&x.kind==='commission'),bonuses:sum(accruals,x=>active(x)&&['referral_bonus','manual_bonus','launch_bonus'].includes(x.kind)),referral_bonuses:sum(accruals,x=>active(x)&&x.kind==='referral_bonus'),hours:sum(accruals,x=>active(x)&&x.kind==='hours'),held:sum(accruals,x=>x.status==='Требует сверки'),cash_paid:sum(cash),deposit_settled:sum(operations,x=>x.kind==='deposit_payout'),advances:sum(operations,x=>x.kind==='deposit_advance'),voided_advances:-sum(operations,x=>x.kind==='deposit_void'),refund_offsets:-sum(operations,x=>x.kind==='refund_offset')},
  notes:['Даты — Красноярск (UTC+7). Продажи — по дате заказа, начисления и операции — по сохранённой дате; часы — по рабочему дню.','Срез актуальных реестров, не исторический остаток на конец месяца. Выплаты могут закрывать начисления других периодов; суммы начислений и выплат нельзя просто вычитать.','Фиксация выплаты не является банковским подтверждением. Возвраты, отмены и депозитные движения не суммируются повторно.',...notes]};
}
module.exports={period,build,orderClock};
