'use strict';
// Imported only after the owner/admin confirms the report. No scheduled tasks.
const DAY=86400000, OFFSET=7*3600000;
const PAID="o.status='paid' AND COALESCE(o.refund_status,'none')!='refunded' "+
  "AND o.total>COALESCE(o.refunded_amount,0) AND o.created_at>=? AND o.created_at<?";
const NET='COALESCE(SUM(o.total-COALESCE(o.refunded_amount,0)),0)';
const POINT="COALESCE(NULLIF(o.point_id,''),NULLIF(o.pickup_point,''))";
function period(now=new Date()){
  // Two adjacent, equal 240-hour windows ending at the time of the request.
  // Today is included up to that moment, never projected as a completed day.
  const end=Math.floor(+now/1000)*1000;
  if(!Number.isFinite(end))throw new RangeError('Некорректная дата отчёта');
  const start=end-10*DAY,prev=start-10*DAY;
  const sql=t=>new Date(t).toISOString().slice(0,19).replace('T',' ');
  const local=t=>new Date(t+OFFSET).toISOString().slice(0,19).replace('T',' ');
  return {start:sql(start),end:sql(end),prev:sql(prev),
    firstDay:local(start),lastDay:local(end),
    previousFirstDay:local(prev),previousLastDay:local(start)};
}
function collectPartnerReport(now=new Date(),db=require('./db')){
  const p=period(now);
  const totals=db.prepare('SELECT COUNT(*) AS sales, '+NET+' AS revenue, COUNT(DISTINCT '+POINT+') AS points FROM orders o WHERE '+PAID);
  const current=totals.get(p.start,p.end),previous=totals.get(p.prev,p.start);
  const network=db.prepare('SELECT COUNT(*) AS count FROM points WHERE active=1').get().count;
  const points=db.prepare("SELECT COALESCE(NULLIF(p.name,''),NULLIF(o.pickup_point,''),'Без точки') AS name, COUNT(*) AS sales, "+NET+
    ' AS revenue FROM orders o LEFT JOIN points p ON p.id=o.point_id WHERE '+PAID+
    " GROUP BY "+POINT+",name ORDER BY revenue DESC,sales DESC,name LIMIT 5").all(p.start,p.end);
  const products=db.prepare('SELECT oi.name,oi.weight,SUM(oi.qty) AS units FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE '+PAID+
    ' GROUP BY oi.name,oi.weight ORDER BY units DESC,oi.name LIMIT 5').all(p.start,p.end);
  return {period:p,current,previous,network,points,products};
}
const rub=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(n)||0)+' ₽';
const label=s=>String(s||'').replace(/[\r\n\t]+/g,' ').slice(0,100);
const change=(a,b)=>Number(b)>0?((a-b)/b*100>0?'+':'')+((a-b)/b*100).toFixed(1)+'%':(Number(a)>0?'нет базы сравнения':'0%');
function formatPartnerReport(r){
  const c=r.current,b=r.previous;
  return [
    '📊 ХвостМаркет — итоги последних 10 суток',
    r.period.firstDay+' — '+r.period.lastDay+' (Красноярск)',
    'Сравнение: '+r.period.previousFirstDay+' — '+r.period.previousLastDay,
    'Текущий день учтён до момента запроса. Окна сравнения равны (по 240 часов). Оплаченные заказы отобраны по дате создания.',
    '',
    'Выручка после возвратов: '+rub(c.revenue)+' ('+change(c.revenue,b.revenue)+')',
    'Оплаченные заказы без полных возвратов: '+c.sales+' ('+change(c.sales,b.sales)+')',
    'Средний чек после возвратов: '+rub(c.sales?c.revenue/c.sales:0),
    'Точек с продажами: '+c.points+'; активных точек сейчас: '+r.network,
    '',
    '🏆 Топ точек по выручке:',
    ...(r.points.length?r.points.map((x,i)=>(i+1)+'. '+label(x.name)+' — '+rub(x.revenue)+' / '+x.sales+' заказов'):['Нет продаж']),
    '',
    '🐾 Популярные товары (количество в оплаченных заказах; частичные возвраты не вычтены):',
    ...(r.products.length?r.products.map((x,i)=>(i+1)+'. '+label(x.name)+' '+label(x.weight)+' — '+x.units+' шт.'):['Нет продаж']),
    '',
    'Внутренняя сводка. Добавьте новости, планы и выберите данные для партнёров. /clubpost — подготовить публикацию; автоматической отправки нет.'
  ].join('\n');
}
module.exports={period,collectPartnerReport,formatPartnerReport};
