'use strict';
// A completed Krasnoyarsk calendar month. All data is read from the live
// SQLite database on demand, in a read-only worker. No customer PII leaves it.
const {PAID_PHONE_KEY_SQL}=require('./report-phone-key');
const OFFSET=7*3600000,DAY=86400000;
const MONTHS=['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const dateKey=ms=>new Date(ms).toISOString().slice(0,10);
const utc=ms=>new Date(ms-OFFSET).toISOString().slice(0,19).replace('T',' ');
function bounds(localStart){
  const d=new Date(localStart),year=d.getUTCFullYear(),month=d.getUTCMonth();
  const next=Date.UTC(year,month+1,1);
  return {key:dateKey(localStart).slice(0,7),label:MONTHS[month]+' '+year,
    start_local:dateKey(localStart),end_local:dateKey(next-DAY),
    next_local:dateKey(next),start_utc:utc(localStart),end_utc:utc(next),
    days:Math.round((next-localStart)/DAY)};
}
function resolveOwnerMonth(requested,now=new Date()){
  if(!(now instanceof Date)||!Number.isFinite(now.getTime()))throw new TypeError('Некорректная дата');
  const local=new Date(now.getTime()+OFFSET);
  const current=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),1);
  let start=Date.UTC(local.getUTCFullYear(),local.getUTCMonth()-1,1);
  if(requested!==undefined&&requested!==null&&String(requested).trim()!==''){
    const key=String(requested).trim();
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(key))throw invalidMonth();
    start=Date.parse(key+'-01T00:00:00Z');
  }
  if(!Number.isFinite(start)||start<Date.UTC(2026,8,1)||start>=current)throw invalidMonth();
  const d=new Date(start);
  const previous=bounds(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-1,1));
  const earlier=bounds(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()-2,1));
  return {...bounds(start),previous,trend:[earlier,previous,bounds(start)].filter(x=>x.key>='2026-09')};
}
function invalidMonth(){
  return Object.assign(new Error('Укажите завершённый месяц с сентября 2026 года в формате ГГГГ-ММ. Например: /ownerpdf 2026-11.'),{code:'INVALID_OWNER_MONTH',publicMessage:true});
}
// Same legacy-refund rule as finance-compact.js: a partial refund can have
// refund_status='refunded'; a legacy full refund without an amount is zero.
const NET="CASE WHEN o.refund_status='refunded' AND COALESCE(o.refunded_amount,0)<=0 THEN 0 "+
  "ELSE MAX(0,COALESCE(o.total,0)-MAX(0,COALESCE(o.refunded_amount,0))) END";
const round=n=>Math.round(Number(n)||0);
const amount=n=>Math.round((Number(n)||0)*100)/100;
function metrics(row={}){
  const sales=Number(row.sales)||0,revenue=amount(row.revenue);
  return {sales,revenue,refunds:amount(row.refunds),average_check:sales?round(revenue/sales):0,
    self_orders:Number(row.self_orders)||0,self_revenue:amount(row.self_revenue)};
}
const totalsSql="SUM(CASE WHEN net>0 THEN 1 ELSE 0 END) AS sales, SUM(net) AS revenue, "+
  "SUM(MAX(0,total-net)) AS refunds, "+
  "SUM(CASE WHEN net>0 AND self_order=1 THEN 1 ELSE 0 END) AS self_orders, "+
  "SUM(CASE WHEN self_order=1 THEN net ELSE 0 END) AS self_revenue";
function paidCte(){
  return "WITH paid AS (SELECT o.id,o.point_id,o.created_at,o.customer_phone,o.total,"+
    "COALESCE(o.is_partner_self_order,0) AS self_order,"+NET+" AS net FROM orders o "+
    "WHERE o.status='paid' AND o.created_at>=? AND o.created_at<?) ";
}
function collectOwnerMonthReport(database,period,generatedAt=new Date()){
  const start=period.start_utc,end=period.end_utc,prev=period.previous;
  const trendStart=period.trend[0].start_utc<prev.start_utc?period.trend[0].start_utc:prev.start_utc;
  const monthRows=database.prepare(paidCte()+
    "SELECT strftime('%Y-%m',created_at,'+7 hours') AS month,"+totalsSql+
    " FROM paid GROUP BY month").all(trendStart,end);
  const monthMap=new Map(monthRows.map(row=>[row.month,metrics(row)]));
  const trend=period.trend.map(p=>({key:p.key,label:p.label,...(monthMap.get(p.key)||metrics())}));
  const current=monthMap.get(period.key)||metrics();
  const previous=monthMap.get(prev.key)||metrics();
  const pointSales=database.prepare(paidCte()+
    "SELECT strftime('%Y-%m',created_at,'+7 hours') AS month,point_id,"+totalsSql+
    " FROM paid GROUP BY month,point_id").all(prev.start_utc,end);
  const byPoint=new Map(pointSales.map(r=>[r.month+'\0'+String(r.point_id),metrics(r)]));
  const registry=database.prepare("SELECT id,name,active,strftime('%Y-%m-%d',created_at,'+7 hours') AS created_date "+
    "FROM points WHERE COALESCE(is_hub,0)=0 ORDER BY name,id").all();
  const stock=database.prepare("SELECT s.point_id,COUNT(*) AS sku,SUM(s.qty) AS qty "+
    "FROM stock s JOIN product_variants v ON v.id=s.variant_id AND v.active=1 "+
    "JOIN products p ON p.id=v.product_id AND p.active=1 AND p.archived_at IS NULL "+
    "WHERE s.qty>0 GROUP BY s.point_id").all();
  const stockMap=new Map(stock.map(r=>[String(r.point_id),r]));
  const points=registry.map(r=>{
    const cur=byPoint.get(period.key+'\0'+String(r.id))||metrics();
    const before=byPoint.get(prev.key+'\0'+String(r.id))||metrics();
    const stocked=stockMap.get(String(r.id));
    return {id:String(r.id),name:String(r.name||r.id),active:!!r.active,created_date:r.created_date||null,
      sku:Number(stocked?.sku)||0,stock_qty:Number(stocked?.qty)||0,
      ...cur,previous_revenue:before.revenue,previous_sales:before.sales};
  }).filter(p=>!p.created_date||p.created_date<period.next_local||p.sales||p.previous_sales)
    .sort((a,b)=>b.revenue-a.revenue||a.name.localeCompare(b.name,'ru'));
  const registered=points.filter(p=>p.created_date&&p.created_date<period.next_local);
  const unknown=points.filter(p=>!p.created_date);
  const sum=(rows,key)=>amount(rows.reduce((s,r)=>s+Number(r[key]||0),0));
  const other={sales:current.sales-sum(points,'sales'),revenue:amount(current.revenue-sum(points,'revenue')),
    previous_sales:previous.sales-sum(points,'previous_sales'),
    previous_revenue:amount(previous.revenue-sum(points,'previous_revenue'))};
  const dayRows=database.prepare(paidCte()+
    "SELECT strftime('%Y-%m-%d',created_at,'+7 hours') AS day,"+totalsSql+
    ",MAX(net) AS max_check FROM paid GROUP BY day").all(start,end);
  // Reuse the unrounded daily maxima rather than scanning the month's orders again.
  const maxCheck=dayRows.reduce((max,row)=>Math.max(max,Number(row.max_check)||0),0);
  const dayMap=new Map(dayRows.map(r=>[r.day,metrics(r)]));
  const dayStart=Date.parse(period.start_local+'T00:00:00Z');
  const daily=Array.from({length:period.days},(_,i)=>{
    const day=dateKey(dayStart+i*DAY);return {day,...(dayMap.get(day)||metrics())};
  });
  const customers=database.prepare(paidCte()+", phones AS ("+
    "SELECT "+PAID_PHONE_KEY_SQL+" AS phone_key,COUNT(*) AS orders_count,MIN(created_at) AS first_at,MAX(created_at) AS last_at "+
    "FROM paid WHERE net>0 GROUP BY phone_key HAVING length(phone_key)=10 AND phone_key NOT GLOB '*[^0-9]*') "+
    "SELECT COUNT(*) AS unique_customers,SUM(orders_count) AS orders_with_phone,"+
    "SUM(CASE WHEN orders_count>1 THEN 1 ELSE 0 END) AS repeat_customers,"+
    "SUM(CASE WHEN julianday(last_at)-julianday(first_at)>=7 THEN 1 ELSE 0 END) AS repeat_7d "+
    "FROM phones").get(start,end);
  const products=database.prepare(paidCte()+
    "SELECT oi.name,oi.weight,SUM(oi.qty) AS units FROM paid JOIN order_items oi ON oi.order_id=paid.id "+
    "WHERE paid.net>0 GROUP BY oi.name,oi.weight ORDER BY units DESC,oi.name,oi.weight LIMIT 8").all(start,end);
  // Adjacent calendar months: current expenses by category, previous month
  // as a single total. Preserve the category ordering and null-category rows.
  const expenseRows=database.prepare("SELECT CASE WHEN expense_date>=? THEN 1 ELSE 0 END AS current_period,"+
    "CASE WHEN expense_date>=? THEN category ELSE NULL END AS category,SUM(amount) AS amount "+
    "FROM expenses WHERE expense_date>=? AND expense_date<? GROUP BY 1,2 ORDER BY 1 DESC,3 DESC,2")
    .all(period.start_local,period.start_local,prev.start_local,period.next_local);
  const expenses=expenseRows.filter(row=>row.current_period===1).map(({current_period,...row})=>row);
  const previousExpenseTotal=amount(expenseRows.find(row=>row.current_period===0)?.amount);
  const knownRevenue=sum(registered,'revenue');
  return {period,generated_at:generatedAt.toISOString(),current,previous,trend,points,other,daily,
    network:{registered_known:registered.length,new_points:registered.filter(p=>p.created_date>=period.start_local).length,
      unknown_dates:unknown.length,active_now:points.filter(p=>p.active).length,
      stocked_now:points.filter(p=>p.active&&p.sku>0).length,
      selling:points.filter(p=>p.sales>0).length,zero_sales_active_now:points.filter(p=>p.active&&!p.sales).length,
      top_two_share:current.revenue?Math.round(sum(points.slice(0,2),'revenue')/current.revenue*1000)/10:0},
    customers:{unique:Number(customers.unique_customers)||0,with_phone:Number(customers.orders_with_phone)||0,
      repeat:Number(customers.repeat_customers)||0,repeat_7d:Number(customers.repeat_7d)||0},
    products,expenses,expense_total:sum(expenses,'amount'),previous_expense_total:previousExpenseTotal,
    max_check:amount(maxCheck),
    forecast:{base_count:registered.length,base_revenue:knownRevenue,
      per_point_30d:registered.length?amount(knownRevenue/registered.length*30/period.days):null}};
}
module.exports={resolveOwnerMonth,collectOwnerMonthReport};
