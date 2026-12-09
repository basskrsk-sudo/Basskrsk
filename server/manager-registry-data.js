'use strict';
// On-demand, bounded reads; no cached balances or changes to payout history.
const MANAGER_BATCH_SIZE=64;
const POINT_BATCH_SIZE=500;
const markers=values=>values.map(()=>'?').join(',');
function readManagerRegistryDetails(db,ids){
  if(!Array.isArray(ids)||ids.some(id=>!Number.isSafeInteger(id)||id<=0))
    throw Error('Invalid manager registry IDs');
  const unique=[...new Set(ids)];
  const result=new Map(unique.map(id=>[id,{points:[],current_points:[],
    commission_paid_total:0,launch_bonus_unpaid:0,launch_bonus_paid_total:0}]));
  const pointIds=new Set();
  for(let offset=0;offset<unique.length;offset+=MANAGER_BATCH_SIZE){
    const batch=unique.slice(offset,offset+MANAGER_BATCH_SIZE),bind=markers(batch);
    // Historical rows are retained, even duplicate or disconnected entries.
    const historical=db.prepare(`
      SELECT ap.*,rp.full_name AS referred_groomer_name,rp.partner_code AS referred_groomer_code,
        p.city_id AS actual_point_city_id,p.icon AS actual_point_icon,
        p.first_purchase_promo_code AS salon_first_purchase_promo_code,
        lbp.id AS launch_bonus_payout_id,lbp.paid_at AS launch_bonus_paid_at
      FROM manager_points ap
      LEFT JOIN partners rp ON rp.id=ap.referred_groomer_id
      LEFT JOIN points p ON p.id=ap.point_id
      LEFT JOIN manager_launch_bonus_payouts lbp ON lbp.manager_point_id=ap.id
      WHERE ap.manager_id IN (${bind})
      ORDER BY ap.manager_id,ap.id
    `).all(...batch);
    for(const row of historical){
      const detail=result.get(Number(row.manager_id));
      detail.points.push({...row});
      if(row.point_id!=null)pointIds.add(row.point_id);
      if(row.bonus_paid&&!row.launch_bonus_payout_id)
        detail.launch_bonus_unpaid+=Number(row.bonus_manager_amount??2000);
    }
    const current=db.prepare(`
      SELECT p.manager_id AS registry_manager_id,p.id AS point_id,p.name AS point_name,
        p.addr AS point_addr,p.addr AS address,p.icon AS actual_point_icon,
        p.city_id AS actual_point_city_id,p.first_purchase_promo_code AS salon_first_purchase_promo_code
      FROM points p
      WHERE p.manager_id IN (${bind}) AND p.active=1 AND COALESCE(p.is_hub,0)=0
      ORDER BY p.manager_id,p.name COLLATE NOCASE,p.id
    `).all(...batch);
    for(const {registry_manager_id,...row} of current){
      result.get(Number(registry_manager_id)).current_points.push(row);
      pointIds.add(row.point_id);
    }
    const paid=db.prepare(`
      SELECT manager_id,'commission' AS kind,COALESCE(SUM(amount),0) AS amount
      FROM manager_commission_payouts WHERE manager_id IN (${bind}) GROUP BY manager_id
      UNION ALL
      SELECT manager_id,'launch' AS kind,COALESCE(SUM(amount),0) AS amount
      FROM manager_launch_bonus_payouts WHERE manager_id IN (${bind}) GROUP BY manager_id
    `).all(...batch,...batch);
    for(const row of paid){
      const detail=result.get(Number(row.manager_id));
      detail[row.kind==='commission'?'commission_paid_total':'launch_bonus_paid_total']=Number(row.amount||0);
    }
  }
  // Aggregate each requested point only once, even when it occurs in both
  // directories or in historical records of several different managers.
  // Intentionally preserve the two existing display definitions of revenue.
  const revenue=new Map(),targets=[...pointIds];
  for(let offset=0;offset<targets.length;offset+=POINT_BATCH_SIZE){
    const batch=targets.slice(offset,offset+POINT_BATCH_SIZE);
    const rows=db.prepare(`
      SELECT point_id,COALESCE(SUM(total),0) AS historical_revenue,
        COALESCE(SUM(CASE WHEN COALESCE(refund_status,'')<>'refunded' THEN total ELSE 0 END),0) AS current_revenue
      FROM orders WHERE point_id IN (${markers(batch)}) AND status='paid'
      GROUP BY point_id
    `).all(...batch);
    for(const row of rows)revenue.set(row.point_id,row);
  }
  for(const detail of result.values()){
    for(const point of detail.points){
      point.live_revenue=revenue.get(point.point_id)?.historical_revenue??0;
      point.revenue=point.live_revenue;
    }
    for(const point of detail.current_points){
      point.live_revenue=revenue.get(point.point_id)?.current_revenue??0;
      point.revenue=point.live_revenue;
    }
  }
  return result;
}
module.exports={readManagerRegistryDetails,MANAGER_BATCH_SIZE,POINT_BATCH_SIZE};
