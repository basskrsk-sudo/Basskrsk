'use strict';
// Run only on a read-only database inside an on-demand worker.
const {NET_PAID_REVENUE_SQL,netPaidRevenue}=require('./net-paid-revenue');
const {createFounderPaidSalesReader}=require('./founder-sales-batches');
const {createPointPayoutProfitAccumulator}=require('./point-period-finance');
const {periods,validateOperationalReport}=require('./owner-operational-contract.cjs');
const DAY=86400000,OFFSET=7*3600000;
const sql=ms=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
const round=x=>Math.round(x*100)/100;
function utcWindow(w){return {from:sql(Date.parse(w.start+'T00:00:00Z')-OFFSET),to:sql(Date.parse(w.end+'T00:00:00Z')+DAY-OFFSET)};}
function sales(db,w){
  const b=utcWindow(w),net=NET_PAID_REVENUE_SQL;
  const r=db.prepare('SELECT COALESCE(SUM('+net+'),0) revenue, COUNT(*) FILTER(WHERE '+net+'>0) orders, COUNT(DISTINCT CASE WHEN '+net+">0 THEN NULLIF(point_id,'') END) active_points FROM orders WHERE status=? AND created_at>=? AND created_at<?").get('paid',b.from,b.to);
  return {revenue:round(Number(r.revenue)),orders:Number(r.orders),active_points:Number(r.active_points)};
}
function weekSales(db,w,assumptions){
  // The existing finance accumulator uses at most 200 order rows per batch;
  // it preserves ledger payouts, historic refund rules and current cost policy.
  const reader=createFounderPaidSalesReader(db,utcWindow(w)),acc=createPointPayoutProfitAccumulator(db,assumptions);
  let unassigned=0,revenue=0,orders=0;const points=new Set();
  for(const page of reader.pages()){
    for(const o of page){const net=netPaidRevenue(o);if(net<=0)continue;revenue+=net;orders++;if(!o.point_id)unassigned++;else points.add(o.point_id);}
    acc.addPage(page);
  }
  let profit=0;for(const row of acc.finish().values())profit+=row.founder_profit_est;
  return {revenue:round(revenue),orders,active_points:points.size,profit_with_point:round(profit),unassigned_orders:unassigned};
}
function coverage(db,now){
  // Same rolling 30-day window and kopeck threshold as the founder dashboard.
  const net=NET_PAID_REVENUE_SQL;
  const rows=db.prepare('WITH paid AS (SELECT point_id,SUM('+net+') revenue FROM orders WHERE status=? AND created_at>=? AND created_at<? GROUP BY point_id) SELECT COALESCE(paid.revenue,0) revenue FROM points p LEFT JOIN paid ON p.id=paid.point_id WHERE p.active=1 AND COALESCE(p.is_hub,0)=0').all('paid',sql(+now-30*DAY),sql(+now));
  const cents=rows.map(r=>Math.max(0,Math.round(Number(r.revenue)*100)));
  const covered=cents.filter(x=>x>=200000).length;
  return {threshold_rub:2000,total:cents.length,covered,below:cents.length-covered,zero:cents.filter(x=>x===0).length};
}
function collectOperationalReport(db,now,assumptions){
  const p=periods(now);
  return validateOperationalReport({as_of:now.toISOString(),
    week:{...p.week,current:weekSales(db,p.week.current_period,assumptions),previous:weekSales(db,p.week.previous_period,assumptions)},
    decade:{...p.decade,current:sales(db,p.decade.current_period),previous:sales(db,p.decade.previous_period)},
    coverage:coverage(db,now)});
}
// Four aggregate queries after the existing summary. Fully returned orders
// are excluded. Item-level partial-return quantities are not available here.
function collectOperationalDetail(db,now,assumptions){
  const {MAX_RANK,validateOperationalDetail}=require('./owner-operational-detail-contract.cjs');
  const summary=collectOperationalReport(db,now,assumptions);
  const cte='WITH paid AS (SELECT id,point_id,'+NET_PAID_REVENUE_SQL+' net FROM orders WHERE status=? AND created_at>=? AND created_at<?) ';
  const params=w=>{const b=utcWindow(w);return ['paid',b.from,b.to];};
  const current=params(summary.decade.current_period),previous=params(summary.decade.previous_period);
  const points=db.prepare(cte+"SELECT p.name,COUNT(*) sales,ROUND(SUM(paid.net),2) revenue FROM paid JOIN points p ON p.id=paid.point_id WHERE paid.net>0 GROUP BY p.id,p.name ORDER BY revenue DESC,sales DESC,p.name,p.id LIMIT ?").all(...current,MAX_RANK)
    .map(p=>({name:p.name,sales:Number(p.sales),revenue:Number(p.revenue)}));
  const products=db.prepare(cte+"SELECT oi.name,COALESCE(oi.weight,'') weight,SUM(oi.qty) units FROM paid JOIN order_items oi ON oi.order_id=paid.id WHERE paid.net>0 AND oi.qty>0 GROUP BY oi.name,COALESCE(oi.weight,'') ORDER BY units DESC,oi.name,weight LIMIT ?").all(...current,MAX_RANK)
    .map(p=>({name:p.name,weight:p.weight,units:Number(p.units)}));
  const units=db.prepare(cte+'SELECT COALESCE(SUM(oi.qty),0) units FROM paid JOIN order_items oi ON oi.order_id=paid.id WHERE paid.net>0 AND oi.qty>0');
  return validateOperationalDetail({summary,decade_units:{current:Number(units.get(...current).units),previous:Number(units.get(...previous).units)},points,products});
}
module.exports={utcWindow,collectOperationalReport,collectOperationalDetail,coverage};
