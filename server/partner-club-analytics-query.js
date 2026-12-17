'use strict';
// On-demand SQL and formatting; no application database import or timers.
function money(n){return new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(n)||0)+' ₽';}
function safeText(v){return String(v||'').replace(/[<>\u0000-\u001f]/g,' ').trim().slice(0,100);}
function createClubAnalytics(db,dailyRecords){
function range(period){const now=new Date();const today=now.toISOString().slice(0,10);
  if(period==='yesterday')return {start:`date('now','-1 day')`,end:`date('now')`};
  if(period==='week')return {start:`date('now','-7 days')`,end:`datetime('now')`};
  return {start:`date('now')`,end:`datetime('now')`};
}
function analytics(period='yesterday'){
 const r=range(period);const where=`o.status='paid' AND COALESCE(o.refund_status,'')!='refunded' AND o.created_at >= ${r.start} AND o.created_at < ${r.end}`;
 const totals=db.prepare(`SELECT COUNT(*) sales, COALESCE(SUM(o.total),0) revenue, COUNT(DISTINCT o.point_id) active_points, COUNT(DISTINCT o.partner_id) active_groomers FROM orders o WHERE ${where}`).get();
 const points=db.prepare(`SELECT COALESCE(p.name,o.pickup_point,'Без точки') name,COUNT(*) sales,COALESCE(SUM(o.total),0) revenue FROM orders o LEFT JOIN points p ON p.id=o.point_id WHERE ${where} GROUP BY o.point_id,COALESCE(p.name,o.pickup_point) ORDER BY sales DESC,revenue DESC LIMIT 20`).all();
 const groomers=db.prepare(`SELECT o.partner_id id,COALESCE(p.full_name,'Без рекомендации') name,COUNT(*) sales FROM orders o LEFT JOIN partners p ON p.id=o.partner_id WHERE ${where} AND o.partner_id IS NOT NULL GROUP BY o.partner_id ORDER BY sales DESC LIMIT 10`).all();
 const top=db.prepare(`SELECT oi.name, SUM(oi.qty) qty FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE ${where} GROUP BY oi.name ORDER BY qty DESC LIMIT 1`).get();
 return {period,...totals,points,groomers,top_product:top||null,records:dailyRecords.metrics(),calculation_note:'Период рассчитывается по дате создания оплаченного заказа (UTC в БД), а не по времени подтверждения оплаты'};
}

function topProducts(period='week'){
 if(!['week','all'].includes(period)) throw new Error('Недопустимый период');
 const dateClause=period==='week' ? "AND o.created_at >= datetime('now','-7 days')" : "";
 // Group by SKU/variant when known, retaining separate weights for same product.
 const rows=db.prepare(`SELECT COALESCE(CAST(oi.variant_id AS TEXT),'legacy:'||oi.name||':'||COALESCE(oi.weight,'')) sku,
   MAX(oi.name) name,MAX(COALESCE(oi.weight,'')) weight,
   SUM(oi.qty) units, COUNT(DISTINCT o.id) orders,
   SUM(oi.price*oi.qty) gross_revenue
   FROM order_items oi JOIN orders o ON o.id=oi.order_id
   WHERE o.status='paid' AND COALESCE(o.refund_status,'')!='refunded'
   AND COALESCE(o.is_partner_self_order,0)=0 ${dateClause}
   GROUP BY COALESCE(CAST(oi.variant_id AS TEXT),'legacy:'||oi.name||':'||COALESCE(oi.weight,''))
   ORDER BY units DESC,orders DESC,sku ASC LIMIT 5`).all();
 return {period,items:rows,metric:'units',notes:'Количество проданных единиц; выручка по позициям без распределения скидок. Исключены полностью возвращённые и собственные заказы грумеров.'};
}
function topProductsMessage(period){
 const data=topProducts(period);
 const title=period==='week'?'🏆 Топ товаров за 7 дней':'🌟 Бестселлеры за всё время';
 return {message:title+'\n'+(data.items.length ? data.items.map((x,i)=>
  (i+1)+'. '+safeText(x.name)+(x.weight?' ('+safeText(x.weight)+')':'')+' — '+x.units+' шт.').join('\n') : 'Подтверждённых продаж пока нет.')+
 '\n🐾 Подсказывайте клиентам, что выбирают чаще всего!',stats:data};
}
function report(type){
 const period=type==='daily'?'yesterday':'week';const a=analytics(period);
 let message=(type==='daily'?'☀️ Вчерашние итоги':'🏆 Итоги недели')+'\n🐾 Продаж: '+a.sales+'\n💚 Выручка: '+money(a.revenue)+'\n🏪 Активных точек: '+a.active_points+'\n👩‍🦰 Активных грумеров: '+a.active_groomers;
 if(a.top_product)message+='\n🦴 Хит: '+safeText(a.top_product.name);
 if(a.records.max_daily_sales)message+='\n🏆 Рекорд продаж за день: '+a.records.max_daily_sales.sales+' ('+a.records.max_daily_sales.day+')';

 return {message,stats:a};
}
 return {analytics,topProducts,topProductsMessage,report};
}
module.exports={createClubAnalytics};
