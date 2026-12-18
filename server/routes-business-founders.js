// Separate strategy-level, READ-ONLY business-owner dashboard.
// Does not reuse the administrator role or expose personal customer data.
'use strict';
const {managerCommissionRateAt}=require('./manager-compensation-policy');

const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth, requireSuperAdmin } = require('./routes-auth');
const { safeFounder, activeFounder, getFounder, configureFounder, FOUNDER_SLOTS } = require('./business-founders');
const { listExpenseDocuments } = require('./expense-documents');
const { getCachedOperationsCenter } = require('./routes-operations');
const { createSqliteAnalyticsCache } = require('./analytics-cache');
// Different founders never share personal capital or expense statements.
// Permission checks happen BEFORE consulting this short-lived read-only cache.
const founderDashboardCache = createSqliteAnalyticsCache(db, { ttlMs: 8000, maxEntries: 12 });
// Common operating metrics are independent of founder identity; share one
// short-lived read-only snapshot across accounts. Personal finance, documents
// and tasks must NEVER enter this shared cache.
const founderNetworkCache = createSqliteAnalyticsCache(db, { ttlMs: 8000, maxEntries: 8 });
// Strategy calculations are loaded and cached only on an explicit request.
let founderStrategyCache = null;
const { getUnitEconomicsSettings,calculateUnitEconomics } = require('./unit-economics');
const { buildPointEquipmentEconomics } = require('./point-equipment');
const { loadPointPayoutProfit } = require('./point-period-finance');
const { netPaidRevenue, NET_PAID_REVENUE_SQL } = require('./net-paid-revenue');
const { collectCurrentFounderSales } = require('./founder-sales-summary');
const { trackSync } = require('./runtime-diagnostics');

const CAPITAL_PLAN_RUB = 1000000;
const TAX_ESTIMATE_RATE = 0.07; // Founder management estimate: per net paid sale.
const ACQUIRING_ESTIMATE_RATE = 0.02;
const DAY = 86400000;
const ZONE_SHIFT = 7 * 3600000;

function ymdUtc(d) { return d.toISOString().slice(0, 10); }
function nowDate(now) { return now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date(); }
function periodBounds(key, current) {
  const now = nowDate(current), ms = now.getTime();
  const local = new Date(ms + ZONE_SHIFT);
  const y = local.getUTCFullYear(), m = local.getUTCMonth();
  let start;
  if (key === 'year') start = Date.UTC(y, 0, 1) - ZONE_SHIFT;
  else if (key === 'month') start = Date.UTC(y, m, 1) - ZONE_SHIFT;
  else start = ms - 30 * DAY;
  const duration = ms - start;
  const prev = start - duration;
  const sqlTime = value => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
  const localDate = value => ymdUtc(new Date(value + ZONE_SHIFT));
  return {
    key: ['month', 'year', '30d'].includes(key) ? key : '30d',
    from: sqlTime(start), to: sqlTime(ms),
    previous_from: sqlTime(prev), previous_to: sqlTime(start),
    date_from: localDate(start), date_to: localDate(ms),
    created_utc: now.toISOString(),
  };
}
function safeNumber(n) { return Number.isFinite(Number(n)) ? Number(n) : 0; }
function percentChange(current, previous) {
  return previous > 0 ? Math.round((current - previous) / previous * 1000) / 10 : null;
}
// Shared with point economics: partially refunded orders remain net-positive.
function netOrderAmount(order) { return netPaidRevenue(order); }
function summarizeOrders(orders) {
  const revenue = Math.round(orders.reduce((s, o) => s + netOrderAmount(o), 0));
  const paidCount = orders.filter(o => netOrderAmount(o) > 0).length;
  return { revenue, orders: paidCount, avg_check: paidCount ? Math.round(revenue / paidCount) : 0 };
}
// Previous period is used ONLY for comparison totals: do not allocate all
// historical order objects just to count them. Preserve JS rounding rules.
function summarizePreviousPeriod(start,end){
  // Aggregate inside SQLite; do not iterate over historical sales on the
  // main Node.js thread just to compute three figures.
  const row=db.prepare(`
    SELECT COALESCE(SUM(${NET_PAID_REVENUE_SQL}),0) AS revenue,
      COUNT(*) FILTER (WHERE ${NET_PAID_REVENUE_SQL}>0) AS orders
    FROM orders WHERE status='paid' AND created_at>=? AND created_at<?
  `).get(start,end);
  const revenue=Math.round(safeNumber(row.revenue)),paidCount=Number(row.orders||0);
  return {revenue,orders:paidCount,
    avg_check:paidCount?Math.round(revenue/paidCount):0};
}
function mapOfRates() {
  const manager = new Map();
  // Prefer active assignment for a point if there are historical duplicates.
  db.prepare(
    'SELECT point_id, commission_rate FROM manager_points WHERE point_id IS NOT NULL ' +
    'ORDER BY active DESC, id DESC'
  ).all().forEach(row => { if (!manager.has(row.point_id)) manager.set(row.point_id, safeNumber(row.commission_rate)); });
  const owner = new Map();
  db.prepare(
    'SELECT point_id, commission_rate FROM salon_owners WHERE point_id IS NOT NULL AND active = 1 ORDER BY id DESC'
  ).all().forEach(row => { if (!owner.has(row.point_id)) owner.set(row.point_id, safeNumber(row.commission_rate)); });
  return { manager, owner };
}

function estimatedEconomicsFromTotals(totals,startDate,endDate) {
  const manualRows = db.prepare(
    'SELECT category, SUM(amount) AS total FROM expenses ' +
    'WHERE expense_date BETWEEN ? AND ? GROUP BY category ORDER BY total DESC'
  ).all(startDate, endDate);
  const manual = Math.round(manualRows.reduce((s,e)=>s+safeNumber(e.total),0));
  const revenue=Math.round(totals.revenue);
  // Tax is still rounded for each paid order before these totals are added.
  const tax=Math.round(totals.tax*100)/100;
  const acquiring = Math.round(revenue*ACQUIRING_ESTIMATE_RATE);
  const partnerCommission=Math.round(totals.partner);
  const managerCommission=Math.round(totals.manager);
  const ownerCommission=Math.round(totals.owner);
  const total=manual+tax+acquiring+partnerCommission+managerCommission+ownerCommission;
  return {
    revenue,
    manual_expenses:manual,
    expenses_by_category:manualRows.map(row=>({name:row.category,amount:safeNumber(row.total)})),
    partner_commission_est:partnerCommission,
    manager_commission_est:managerCommission,
    salon_owner_commission_est:ownerCommission,
    tax_est:tax,
    acquiring_est:acquiring,
    estimated_result:revenue-total,
    estimated_margin_percent:revenue?Math.round((revenue-total)/revenue*1000)/10:0,
    incomplete_commission_orders:totals.missingPartnerRates,
    disclaimer:'Расчётная оценка по учтённым расходам и приблизительным ставкам, НЕ бухгалтерская прибыль и НЕ остаток денежных средств. Закупка товара может относиться к будущим продажам; ручные расходы и комиссии могут пересекаться.',
  };
}
// Keep this legacy entry point for tests and explicit, small on-demand analyses.
// The founder dashboard uses collectCurrentFounderSales instead of this array.
function estimatedEconomics(orders,startDate,endDate){
  const rates=mapOfRates();
  const totals={revenue:0,partner:0,manager:0,owner:0,
    missingPartnerRates:0,tax:0};
  orders.forEach(order=>{
    const net=netOrderAmount(order);
    totals.revenue+=net;
    totals.tax+=Math.round(net*TAX_ESTIMATE_RATE*100)/100;
    if(net<=0)return;
    if(order.commission_rate==null)totals.missingPartnerRates++;
    else totals.partner+=net*safeNumber(order.commission_rate);
    totals.manager+=net*managerCommissionRateAt(order.created_at,rates.manager.get(order.point_id));
    totals.owner+=net*(rates.owner.get(order.point_id)||0);
  });
  return estimatedEconomicsFromTotals(totals,startDate,endDate);
}
function monthHistory(now) {
  const local = new Date(now.getTime() + ZONE_SHIFT);
  const firstMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 5, 1) - ZONE_SHIFT;
  const lastMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - ZONE_SHIFT;
  const sql = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  // One SQL GROUP BY instead of reading every paid order in six separate
  // queries and materializing its payment fields in Node.js.
  const monthly = db.prepare(`
    SELECT strftime('%Y-%m', created_at, '+7 hours') AS month,
      ROUND(COALESCE(SUM(${NET_PAID_REVENUE_SQL}),0)) AS revenue,
      SUM(CASE WHEN ${NET_PAID_REVENUE_SQL}>0 THEN 1 ELSE 0 END) AS orders
    FROM orders
    WHERE status = 'paid' AND created_at >= ? AND created_at < ?
    GROUP BY month
  `).all(sql(firstMs), sql(lastMs));
  const byMonth = new Map(monthly.map(row => [row.month, row]));
  const results = [];
  for (let step = 5; step >= 0; step--) {
    const month = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - step, 1))
      .toISOString().slice(0, 7);
    const row = byMonth.get(month);
    const revenue = row ? Math.round(safeNumber(row.revenue)) : 0;
    const orders = row ? Number(row.orders || 0) : 0;
    results.push({ month, revenue, orders,
      avg_check: orders ? Math.round(revenue / orders) : 0 });
  }
  return results;
}

function pointRanking(pointSales) {
  // Ranking uses the same bounded sales stream as the headline and point
  // economics. Keep every active retail point, including silent ones.
  const points = db.prepare(
    'SELECT id,name,city_id FROM points WHERE active = 1 AND COALESCE(is_hub,0) = 0 ORDER BY name'
  ).all();
  return points.map(p=>{
    const s=pointSales.get(p.id);
    return {
      id:p.id,name:p.name,city_id:p.city_id,
      revenue:s?Math.round(safeNumber(s.revenue)):0,orders:s?Number(s.orders):0,
      last_sale:s?s.last_sale:null,
    };
  }).sort((a,b)=>b.revenue-a.revenue);
}

function founderTasks(founder) {
  const name = founder.full_name || '';
  const first = name.split(' ')[1] || name.split(' ')[0] || '';
  const date = ymdUtc(new Date());
  const assigned = db.prepare(
    'SELECT t.id,t.title,t.status,t.priority,t.due_date,COALESCE(a.full_name,\'\') AS assignee ' +
    'FROM meeting_tasks t LEFT JOIN task_assignees a ON a.id=t.assignee_id ' +
    'WHERE t.status NOT IN (\'done\',\'cancelled\') ORDER BY t.due_date,t.id DESC LIMIT 300'
  ).all();
  const mine = assigned.filter(t=>first && t.assignee.toLocaleLowerCase('ru-RU').includes(first.toLocaleLowerCase('ru-RU')));
  const initiatives = db.prepare(
    'SELECT title,status,due_date,responsible FROM bsc_initiatives ' +
    'WHERE status IN (\'planned\',\'in_progress\') AND responsible LIKE ? ' +
    'ORDER BY due_date LIMIT 20'
  ).all('%' + name + '%');
  const toDisplay = row=>({
    title:row.title,
    status:row.status,
    priority:row.priority || null,
    due_date:row.due_date,
    overdue:!!(row.due_date && row.due_date < date),
  });
  return {
    my_active:mine.length,
    my_overdue:mine.filter(t=>t.due_date && t.due_date < date).length,
    total_open:assigned.length,
    items:mine.slice(0,8).map(toDisplay),
    initiatives:initiatives.slice(0,6).map(toDisplay),
  };
}
function investmentSummary(founder) {
  const investorRows = db.prepare(
    'SELECT investor_name,SUM(amount) AS total,COUNT(*) AS entries FROM expenses ' +
    'WHERE investor_name IS NOT NULL AND TRIM(investor_name) != \'\' ' +
    'GROUP BY investor_name ORDER BY total DESC'
  ).all();
  // A founder only sees documents for their own recorded investments.
  const personal=db.prepare(
    'SELECT id,expense_date,category,amount,city_id FROM expenses ' +
    'WHERE investor_name=? ORDER BY expense_date DESC,id DESC LIMIT 100'
  ).all(founder.full_name);
  const evidence=listExpenseDocuments(personal.map(item=>item.id));
  return {
    personal_expenses:personal.map(item=>({ ...item,documents:evidence[item.id]||[] })),
    planned_total_capital:CAPITAL_PLAN_RUB,
    my_planned_share:Math.round(CAPITAL_PLAN_RUB * safeNumber(founder.share_percent)/100),
    personal_expenses_recorded:investorRows.filter(r=>r.investor_name===founder.full_name)
      .reduce((s,r)=>s+safeNumber(r.total),0),
    by_investor:investorRows.map(r=>({ name:r.investor_name,amount:safeNumber(r.total),entries:Number(r.entries) })),
    actual_paid_capital:null,
    note:'Записанные расходы по инвесторам не подтверждают внесённый уставный/договорный капитал. Фактические вклады и дивиденды требуют отдельного подтверждённого реестра.',
  };
}
function strategicReadiness(now) {
  const growth = require('./growth-plan').buildGrowthPlanDashboard(now);
  const g = growth.progress || {};
  const gates = growth.gates || {};
  return {
    goal_2031:growth.settings.target_points,
    current_active_30d:growth.facts.active_30d,
    registered_active:growth.facts.active_system,
    inactive_30d:growth.facts.no_sales_30d,
    plan_year:g.year,year_target:g.target_year_end,
    phase:g.phase,forecast_year_end:g.forecast_year_end,
    required_launches_per_month:g.required_per_month,
    current_launches_per_month:g.current_monthly_pace,
    scale_decision:gates.decision || null,
    scale_gates:(gates.gates||[]).map(gate=>({
      key:gate.key,name:gate.name,actual:gate.actual,target:gate.target,
      status:gate.status,unit:gate.unit,
    })),
    scenarios:(growth.scenarios || []).map(item=>({
      key:item.key,title:item.title,target_2031:item.target_2031,
    })),
    alerts:(growth.alerts||[]).slice(0,8).map(item=>({
      severity:item.severity,title:item.title,detail:item.detail,
    })),
    note:'Стратегический прогноз строится по текущей утверждённой модели. Нулевые центральные расходы и другие допущения не должны приниматься за фактические.',
  };
}
function founderScorecard(now) {
  try {
    const report=require('./weekly-report').getCachedWeeklyBsc(now);
    const bsc=report.bsc || {};
    return {
      period:report.period ? report.period.start_local + ' — ' + report.period.end_local : null,
      overall_score:bsc.overall_score,
      readiness:bsc.readiness ? bsc.readiness.title : null,
      perspectives:(bsc.perspectives||[]).map(p=>({
        name:p.name,score:p.score,status:p.status,
        weakest_kpis:(p.kpis||[]).filter(k=>k.status==='red').slice(0,3).map(k=>k.name),
      })),
    };
  } catch(err) {
    console.warn('Founder BSC summary unavailable:',err.message);
    return null;
  }
}
function getCachedFounderStrategy(now=new Date()) {
  const date=nowDate(now);
  if(!founderStrategyCache)founderStrategyCache=createSqliteAnalyticsCache(db,{ttlMs:30000,maxEntries:2});
  return founderStrategyCache.get(ymdUtc(date),()=>trackSync('founder_strategy_build',()=>({
    strategy:strategicReadiness(date),
    bsc:founderScorecard(date),
  })));
}
// Monthly operating target, not equipment payback or accounting profit.
// Reuse the complete active retail point list and the already streamed net
// paid sales. No new query, timer, write or per-point database lookup.
const POINT_SUPPORT_TARGET_KOPECKS=200000;
function pointSupportCoverage(pointRows,pointSales,bounds){
  if(!['30d','month'].includes(bounds.key))return null;
  const points=pointRows.map(p=>{
    const kopecks=Math.max(0,Math.round(safeNumber(pointSales.get(p.id)?.revenue)*100));
    return {
      id:p.id,name:p.name,revenue:kopecks/100,
      covered:kopecks>=POINT_SUPPORT_TARGET_KOPECKS,
      missing_rub:Math.max(0,POINT_SUPPORT_TARGET_KOPECKS-kopecks)/100,
    };
  }).sort((a,b)=>a.revenue-b.revenue||String(a.name).localeCompare(String(b.name),'ru'));
  const covered=points.filter(p=>p.covered).length;
  return {period:bounds.key,threshold_rub:POINT_SUPPORT_TARGET_KOPECKS/100,
    date_from:bounds.date_from,date_to:bounds.date_to,
    total_points:points.length,covered_points:covered,
    below_target_points:points.length-covered,points};
}
function collectSharedFounderNetwork(bounds,date){
  const pointSettings=getUnitEconomicsSettings();
  const streamed=trackSync('founder_paid_sales_batches',()=>
    collectCurrentFounderSales(db,bounds,pointSettings.assumptions,mapOfRates()));
  const cur=streamed.sales;
  const prev=summarizePreviousPeriod(bounds.previous_from,bounds.previous_to);
  const pointRows=pointRanking(streamed.pointSales);
  const operations=getCachedOperationsCenter();
  const pointContribution=calculateUnitEconomics(pointSettings.assumptions);
  const pointEconomics=buildPointEquipmentEconomics(db,pointSettings.assumptions,
    pointContribution,[],bounds,{
      salesByPoint:streamed.pointSales,
      financeByPoint:streamed.pointFinance,
    });
  const soldPointRows=pointRows.filter(p=>p.orders>0);
  const silentPointRows=pointRows.filter(p=>p.orders===0);
  // Only public company / network estimates live here. No founder row,
  // expense receipts, login, salary, personal capital or personal tasks.
  return {
    bounds,
    sales:{
      ...cur,previous:prev,
      revenue_change_percent:percentChange(cur.revenue,prev.revenue),
      orders_change_percent:percentChange(cur.orders,prev.orders),
      last_six_months:monthHistory(date),
    },
    finance:estimatedEconomicsFromTotals(streamed.financeTotals,bounds.date_from,bounds.date_to),
    point_economics:pointEconomics,
    network:{
      active_points:pointRows.length,
      support_coverage:pointSupportCoverage(pointRows,streamed.pointSales,bounds),
      sold_points_period:soldPointRows.length,
      top_points:soldPointRows.slice(0,7),
      silent_points_count:silentPointRows.length,
      silent_points:silentPointRows.slice(0,7),
    },
    operations:{
      summary:operations.summary,
      issues:(operations.issues||[]).slice(0,8).map(i=>({
        key:i.key,title:i.title,severity:i.severity,count:i.count,summary:i.summary,
      })),
    },
  };
}
function collectFounderDashboard(founder,period='30d',now=new Date()){
  const date=nowDate(now);
  const bounds=periodBounds(period,date);
  // Most staff open their dashboard within seconds of each other. An 8-second
  // bucket matches the existing dashboard cache TTL, while SQLite revision
  // invalidation makes new sales/expenses visible immediately.
  // Include bounds.from's date so month/year rollovers don't reuse old data.
  const cacheKey=bounds.key+':'+bounds.from.slice(0,10)+':'+
    Math.floor(date.getTime()/8000);
  const shared=founderNetworkCache.get(cacheKey,()=>
    collectSharedFounderNetwork(bounds,date));
  return {
    updated_at:shared.bounds.created_utc,
    founder:safeFounder(founder),
    period:shared.bounds,
    sales:shared.sales,
    finance:shared.finance,
    point_economics:shared.point_economics,
    network:shared.network,
    // Do not calculate strategy or BSC in the daily operating dashboard.
    // Null explicitly means not loaded, never zero or missing business data.
    strategy:null,
    bsc:null,
    // Identity-scoped records and task assignment are always read separately.
    capital:investmentSummary(founder),
    operations:shared.operations,
    tasks:founderTasks(founder),
  };
}

function getCachedFounderDashboard(founder,period='30d') {
  // Not a role lookup: callers MUST first authorize an active founder.
  return founderDashboardCache.get(String(founder.id)+':'+period,
    () => collectFounderDashboard(founder,period));
}
function activeAdminSuper(req,res,ctx) {
  const token = requireSuperAdmin(req,res,ctx);
  if(!token) return null;
  const admin = db.prepare('SELECT active,role FROM admins WHERE id=?').get(token.id);
  if(!admin || admin.active!==1 || admin.role!=='super') {
    sendJson(res,403,{ error:'Недостаточно прав для управления собственниками' });
    return null;
  }
  return token;
}
function registerBusinessFounderRoutes(router) {
  router.get('/api/business-founders', (req,res,ctx)=>{
    if(!activeAdminSuper(req,res,ctx))return;
    const list=db.prepare('SELECT * FROM business_founders ORDER BY id').all();
    sendJson(res,200,{founders:list.map(safeFounder)});
  });
  router.put('/api/business-founders/:id', (req,res,ctx)=>{
    if(!activeAdminSuper(req,res,ctx))return;
    const result=configureFounder(ctx.params.id,ctx.body);
    if(!result.ok)return sendJson(res,result.status,{error:result.error});
    sendJson(res,200,{ok:true,founder:result.founder,
      telegram_reconnect_required:result.telegram_reconnect_required});
  });
  router.get('/api/business-founder/me', (req,res,ctx)=>{
    const payload=requireAuth(['founder'])(req,res,ctx);
    if(!payload)return;
    const founder=activeFounder(payload.id);
    if(!founder)return sendJson(res,401,{error:'Доступ собственника отключён'});
    sendJson(res,200,{founder:safeFounder(founder)});
  });
  // On-demand drilldown: one authorized founder, one valid point, at most
  // 20 orders/page. Never include customer phone, name or payment details.
  router.get('/api/business-founder/point-orders', (req,res,ctx)=>{
    const payload=requireAuth(['founder'])(req,res,ctx);
    if(!payload)return;
    const founder=activeFounder(payload.id);
    if(!founder)return sendJson(res,401,{error:'Доступ собственника отключён'});
    const pointId=String(ctx.query.point_id||'').trim();
    const period=String(ctx.query.period||'30d');
    const page=Number(ctx.query.page??0);
    if(!pointId || pointId.length>128 || !['month','30d','year'].includes(period)||
      !Number.isSafeInteger(page) || page<0 || page>500)
      return sendJson(res,400,{error:'Неверные параметры детализации заказов'});
    const point=db.prepare(
      'SELECT id,name FROM points WHERE id=? AND COALESCE(is_hub,0)=0'
    ).get(pointId);
    if(!point)return sendJson(res,404,{error:'Точка не найдена'});
    const bounds=periodBounds(period,new Date());
    const limit=20;
    const rows=db.prepare(
      'SELECT id,order_code,display_number,created_at,point_id,partner_id,partner_name,'+
      'total,commission_rate,refund_status,refunded_amount FROM orders '+
      'WHERE point_id=? AND status=? AND created_at>=? AND created_at<? '+
      'ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?'
    ).all(pointId,'paid',bounds.from,bounds.to,limit+1,page*limit);
    const hasMore=rows.length>limit;
    const selected=rows.slice(0,limit);
    const modelSettings=getUnitEconomicsSettings().assumptions;
    const detail=loadPointPayoutProfit(db,selected,modelSettings,bounds,
      {includeOrderDetails:true}).get(pointId);
    return sendJson(res,200,{
      point:{id:point.id,name:point.name},period:bounds.key,
      page,has_more:hasMore,page_size:limit,
      orders:detail?.order_details||[],
      disclaimer:'Разбивка по каждой продаже — управленческая оценка. '+
        'Себестоимость по текущему каталогу, при отсутствии — 50% розничной. '+
        'Возвраты распределены пропорционально сумме заказа. '+
        'Комиссии из реестров выплат и ожидающие начисления показаны раздельно. '+
        'Налог 7%, менеджер, эквайринг и логистика — расчётные. '+
        'Резервы на списания и IT/прочие бонусы временно отключены (0%). '+
        'Округление отдельных заказов может давать расхождение в несколько копеек со сводкой. '+
        'Не включены общесетевые постоянные расходы и разовые вложения.',
    });
  });
  router.get('/api/business-founder/strategy', (req,res,ctx)=>{
    const payload=requireAuth(['founder'])(req,res,ctx);
    if(!payload)return;
    if(!activeFounder(payload.id))return sendJson(res,401,{error:'Доступ собственника отключён'});
    try {
      sendJson(res,200,getCachedFounderStrategy());
    } catch(error) {
      console.error('Business founder strategy:',error);
      sendJson(res,500,{error:'Не удалось рассчитать стратегию. Попробуйте повторить запрос.'});
    }
  });
  router.get('/api/business-founder/dashboard', (req,res,ctx)=>{
    const payload=requireAuth(['founder'])(req,res,ctx);
    if(!payload)return;
    const founder=activeFounder(payload.id);
    if(!founder)return sendJson(res,401,{error:'Доступ собственника отключён'});
    const period=String(ctx.query.period||'30d');
    if(!['month','30d','year'].includes(period))return sendJson(res,400,{error:'Недопустимый период'});
    try {
      sendJson(res,200,getCachedFounderDashboard(founder,period));
    } catch(error) {
      console.error('Business founder dashboard:',error);
      sendJson(res,500,{error:'Не удалось собрать сводку. Попробуйте обновить её позже.'});
    }
  });
}

module.exports={
  collectFounderDashboard,getCachedFounderDashboard,getCachedFounderStrategy,summarizePreviousPeriod,
  registerBusinessFounderRoutes,periodBounds,
  summarizeOrders, estimatedEconomics, founderTasks,
};
