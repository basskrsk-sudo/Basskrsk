'use strict';
// A local rendering view, not a cloud-approved DTO. Select only values used
// by buildPdfPages. In particular never clone raw order rows or customer
// contacts into the renderer worker. Text labels require separate review
// before any future external rendering.
function scalar(value){
  if(value==null||['string','number','boolean','undefined'].includes(typeof value))return value;
  throw new TypeError('Weekly render model requires scalar values');
}
function pick(source,keys){
  return Object.fromEntries(keys.split(' ').map(key=>[key,scalar(source?.[key])]));
}
function rows(source,keys,limit){
  const list=limit===undefined?source:source.slice(0,limit);
  return list.map(row=>pick(row,keys));
}
function projectWeeklyRenderModel(report){
  const c=report.current,b=report.bsc,o=report.operations,g=report.growth_plan;
  return {
    period:pick(report.period,'start_local end_local'),
    generated_at:scalar(report.generated_at),
    current:{
      ...pick(c,'revenue average_check net_profit margin_percent unique_customers payment_conversion refunds'),
      orders:{length:c.orders.length},paidOrders:{length:c.paidOrders.length},
      costs:pick(c.costs,'partnerCommission managerCommission ownerCommission tax acquiring manualExpenses totalCosts'),
    },
    comparison:pick(report.comparison,'revenue_change_percent orders_change_percent average_check_change_percent customers_change_percent'),
    daily:rows(report.daily,'date revenue previous_revenue'),
    alerts:report.alerts.slice(0,8).map(scalar),
    points:rows(report.points,'name city revenue orders_count change_percent out_count low_count',12),
    products:rows(report.products,'name weight units revenue change_percent',9),
    customers:pick(report.customers,'unique new_customers returning_customers returning_share repeat_within_week bones_accrued bones_spent'),
    bsc:{
      overall_score:scalar(b.overall_score),
      readiness:pick(b.readiness,'title description'),
      perspectives:b.perspectives.map(item=>({...pick(item,'name weight score'),kpis:rows(item.kpis,'status score name actual target unit')})),
      initiatives_summary:pick(b.initiatives_summary,'open overdue'),
    },
    operations:{
      team:pick(o.team,'active_points new_partners new_owners new_managers'),
      stock:pick(o.stock,'out_positions low_positions retail_value cost_value'),
      warehouse:pick(o.warehouse,'units retail_value'),
      movements:pick(o.movements,'approved_week pending'),
      payouts:pick(o.payouts,'partner owner'),
    },
    growth_plan:{
      facts:pick(g.facts,'active_30d'),
      progress:pick(g.progress,'target_to_date forecast_year_end required_per_month'),
      financial:{totals:pick(g.financial.totals,'expansion_investment external_funding'),
        rows:rows(g.financial.rows,'year new_points target_points launches_per_month expansion_investment net_cash')},
      scenarios:rows(g.scenarios,'name target_2031 external_funding net_cash'),
      capacity:{...pick(g.capacity,'active_managers required_managers manager_gap'),leads:pick(g.capacity.leads,'actual required coverage_percent')},
      alerts:rows(g.alerts,'title detail',1),
      quarterly:{
        first_funding:g.quarterly.first_funding?pick(g.quarterly.first_funding,'period'):null,
        totals:pick(g.quarterly.totals,'external_funding'),
        quarters:rows(g.quarterly.quarters,'period new_points target_points expansion_investment net_cash investor_tranche'),
      },
      gates:{...pick(g.gates,'decision title'),gates:rows(g.gates.gates,'status name')},
    },
  };
}
module.exports={projectWeeklyRenderModel};
