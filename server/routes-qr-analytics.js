'use strict';
const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth } = require('./routes-auth');
const {enqueueQrAnalyticsEvent}=require('./miniapp-diagnostics');
const {visitPolicy,visitCoverage}=require('./qr-analytics-policy.cjs');
const {baseline}=require('./qr-load-baseline.cjs');
const {shadow:mpShadow}=require('./qr-mp-shadow.cjs');
const {performance}=require('node:perf_hooks');

function registerQrAnalyticsRoutes(router,{enqueue=enqueueQrAnalyticsEvent,settings,now=Date.now,observe=baseline.record,offerMp=mpShadow.offer}={}) {
  router.post('/api/qr-analytics/event',async(req,res,ctx)=>{
    const {point_id,product_id,event_type,visit_id,order_code}=ctx.body||{};
    if(!['open','checkout','payment_created'].includes(event_type)
      || !/^[a-z0-9_-]{1,80}$/i.test(String(point_id||''))
      || !Number.isSafeInteger(Number(product_id)) || Number(product_id)<=0
      || !/^[a-z0-9_-]{12,100}$/i.test(String(visit_id||'')))return sendJson(res,400,{error:'Недопустимое событие'});
    const started=performance.now();
    const measure=result=>{try{observe(event_type,result,performance.now()-started);}catch{}};
    // Only a reviewed cutover can bypass disposable visit events.
    // Always retain order attribution, even with cached legacy clients.
    if(event_type!=='payment_created'&&!visitPolicy(settings,now()).localVisits){
      measure('cutover');
      return sendJson(res,200,{ok:true,stored:false,source:'metrika'});
    }
    // Optional analytics must not run a synchronous SQLite operation on
    // the HTTP/payment event loop. Share the existing bounded writer.
    const pointId=String(point_id),productId=Number(product_id),visitId=String(visit_id);
    const orderCode=event_type==='payment_created'&&typeof order_code==='string'&&/^TG-[A-Za-z0-9_-]{1,60}$/.test(order_code)?order_code:null;
    let result;
    try{
      result=await enqueue({pointId,productId,eventType:event_type,visitId,orderCode});
    }catch(_){
      measure('failed');
      return sendJson(res,503,{error:'Статистика QR временно не сохранена'});
    }
    measure(result==='inserted'||result==='duplicate'?result:['unavailable','order_required','order_missing'].includes(result)?'invalid':'failed');
    if(result==='unavailable')return sendJson(res,404,{error:'Точка или товар недоступны'});
    if(result==='order_required')return sendJson(res,400,{error:'Не указан номер заказа'});
    if(result==='order_missing')return sendJson(res,404,{error:'Заказ не найден'});
    if(result!=='inserted'&&result!=='duplicate')return sendJson(res,503,{error:'Статистика QR временно не сохранена'});
    sendJson(res,200,{ok:true});
    // Only after the existing acknowledgement and successful local insert.
    // No awaiting, no order code, no additional queue or payment dependency.
    if(event_type==='open'&&result==='inserted'&&ctx.body?.mp_consent===true){
      try{void Promise.resolve(offerMp({eventType:'open',result,consent:true,pointId,productId,visitId})).catch(()=>{});}catch{}
    }
  });

  router.get('/api/admin/qr-analytics',(req,res,ctx)=>{
    if(!requireAuth(['admin'])(req,res,ctx))return;
    const days=Number(ctx.query.days||30);
    if(![7,30,90].includes(days))return sendJson(res,400,{error:'Период 7, 30 или 90 дней'});
    const point=String(ctx.query.point||'');
    const conditions=["e.created_at>=datetime('now',?)"],params=['-'+days+' days'];
    if(point){conditions.push('e.point_id=?');params.push(point);}
    const totals=db.prepare(`SELECT e.point_id,p.name AS point_name,
      COUNT(CASE WHEN e.event_type='open' THEN 1 END) AS opens,
      COUNT(DISTINCT CASE WHEN e.event_type='open' THEN e.visit_id END) AS visits,
      COUNT(CASE WHEN e.event_type='checkout' THEN 1 END) AS checkouts,
      COUNT(CASE WHEN e.event_type='payment_created' THEN 1 END) AS payment_requests
      FROM qr_funnel_events e JOIN points p ON p.id=e.point_id
      WHERE ${conditions.join(' AND ')} GROUP BY e.point_id ORDER BY visits DESC`).all(...params);
    const sales=db.prepare(`SELECT o.point_id,COUNT(DISTINCT o.id) AS paid_orders,COALESCE(SUM(o.total),0) AS revenue
      FROM orders o WHERE o.status='paid' AND COALESCE(o.refund_status,'none')!='refunded'
      AND o.created_at>=datetime('now',?)
      AND EXISTS(SELECT 1 FROM qr_funnel_events e WHERE e.order_code=o.order_code AND e.event_type='payment_created')
      ${point?'AND o.point_id=?':''}
      GROUP BY o.point_id`).all(...params);
    const salesBy=new Map(sales.map(x=>[x.point_id,x]));
    const coverage=visitCoverage(now(),settings);
    const points=totals.map(x=>({...x,paid_orders:salesBy.get(x.point_id)?.paid_orders||0,
      revenue:salesBy.get(x.point_id)?.revenue||0,
      ...(!coverage.complete?{opens:null,visits:null,checkouts:null}:{})}));
    sendJson(res,200,{days,points,visit_coverage:coverage,totals:{
      opens:coverage.complete?points.reduce((n,x)=>n+x.opens,0):null,
      visits:coverage.complete?points.reduce((n,x)=>n+x.visits,0):null,
      checkouts:coverage.complete?points.reduce((n,x)=>n+x.checkouts,0):null,paid_orders:points.reduce((n,x)=>n+x.paid_orders,0),
      revenue:points.reduce((n,x)=>n+x.revenue,0)
    }});
  });
}
module.exports={registerQrAnalyticsRoutes};
