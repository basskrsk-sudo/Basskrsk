'use strict';
const {MANAGER_HOURLY_FROM_UTC}=require('./manager-compensation-policy');
// Small, bounded, on-demand projections. The single-recipient payout queries
// and reporting batches share the same SQL and commission formula.
const {netOrder,isPayable,corrections}=require('./commission-refunds');
const RECIPIENT_BATCH_SIZE=64;
function checkedRecipientIds(ids){
  if(!Array.isArray(ids)||ids.length>RECIPIENT_BATCH_SIZE||ids.some(id=>!Number.isSafeInteger(id)||id<=0))
    throw new Error('Invalid payout recipient batch');
  return [...new Set(ids)];
}
function placeholders(ids){return ids.map(()=>'?').join(',');}
const ORDER_QUERIES=Object.freeze({
  partner:(predicate,grouped,summaryOnly)=>`
    SELECT
      ${grouped?'p.id AS recipient_id, ':''}${summaryOnly?'':'o.id, o.order_code, o.point_id, o.created_at, '}
      o.total, o.refund_status, o.refunded_amount,
      COALESCE(o.commission_rate, p.commission_rate, 0) AS commission_rate
    FROM orders o
    JOIN partners p ON p.id = o.partner_id
    LEFT JOIN partner_payout_items pi ON pi.order_id = o.id
    WHERE o.partner_id ${predicate}
      AND o.status = 'paid'
      AND pi.id IS NULL
    ORDER BY ${grouped?'p.id, ':''}o.created_at, o.id
  `,
  owner:(predicate,grouped,summaryOnly)=>`
    SELECT
      ${grouped?'so.id AS recipient_id, ':''}${summaryOnly?'':'o.id, o.order_code, o.point_id, o.created_at, '}
      o.total, o.refund_status, o.refunded_amount,
      so.commission_rate
    FROM salon_owners so
    JOIN orders o ON o.point_id = so.point_id
    LEFT JOIN owner_payout_items opi ON opi.order_id = o.id
    WHERE so.id ${predicate}
      AND o.status = 'paid'
      AND opi.id IS NULL
    ORDER BY ${grouped?'so.id, ':''}o.created_at, o.id
  `,
  manager:(predicate,grouped,summaryOnly)=>`
    SELECT ${grouped?'p.manager_id AS recipient_id, ':''}${summaryOnly?'':'o.id, o.order_code, o.point_id, o.created_at, p.name AS point_name, '}
           o.total, o.refund_status, o.refunded_amount,
           COALESCE((
             SELECT mp.commission_rate FROM manager_points mp
             WHERE mp.point_id = p.id AND mp.manager_id = p.manager_id
             ORDER BY mp.active DESC, mp.id DESC LIMIT 1
           ), 0.07) AS commission_rate
    FROM orders o
    JOIN points p ON p.id = o.point_id AND p.manager_id ${predicate}
    LEFT JOIN manager_commission_payout_items pi ON pi.order_id = o.id
    WHERE o.status = 'paid' AND pi.id IS NULL
      AND o.created_at < '${MANAGER_HOURLY_FROM_UTC}'
    ORDER BY ${grouped?'p.manager_id, ':''}o.created_at, o.id
  `,
});
function unpaidOrderQuery(role,count=null,summaryOnly=false){
  if(!Object.hasOwn(ORDER_QUERIES,role))throw new Error('Invalid payout role');
  if(count!==null&&(!Number.isSafeInteger(count)||count<1||count>RECIPIENT_BATCH_SIZE))throw new Error('Invalid payout recipient count');
  return ORDER_QUERIES[role](count===null?'= ?':'IN ('+Array(count).fill('?').join(',')+')',count!==null,summaryOnly);
}
function readUnpaidOrderBatch(db,role,ids){
  ids=checkedRecipientIds(ids);
  const result=new Map(ids.map(id=>[id,[]]));
  if(!ids.length)return result;
  const rows=db.prepare(unpaidOrderQuery(role,ids.length)).all(...ids);
  for(const {recipient_id,...order} of rows)result.get(Number(recipient_id)).push(netOrder(order));
  return result;
}
function readCorrectionBatch(db,role,ids){
  ids=checkedRecipientIds(ids);
  const result=new Map(ids.map(id=>[id,{due:[],review:[]}]));
  if(!ids.length)return result;
  const {due,review}=corrections(db,role,ids);
  for(const row of due)result.get(Number(row.recipient_id)).due.push(row);
  for(const row of review)result.get(Number(row.recipient_id)).review.push(row);
  return result;
}
// Administrative registries need only totals. Keep at most one unpaid order
// row in JS at a time; calculate the same per-order rounded commission and
// subtract the same refund debts as planCommissionFromCorrections.
function readUnpaidSummaries(db,role,ids){
  if(!Object.hasOwn(ORDER_QUERIES,role)||!Array.isArray(ids)||ids.some(id=>!Number.isSafeInteger(id)||id<=0))
    throw new Error('Invalid payout recipients');
  const unique=[...new Set(ids)],result=new Map();
  for(let offset=0;offset<unique.length;offset+=RECIPIENT_BATCH_SIZE){
    const group=unique.slice(offset,offset+RECIPIENT_BATCH_SIZE);
    for(const id of group)result.set(id,{amount:0,revenue:0,orders_count:0});
    for(const {recipient_id,...raw} of db.prepare(unpaidOrderQuery(role,group.length,true)).iterate(...group)){
      const order=netOrder(raw);
      if(!isPayable(order))continue;
      const summary=result.get(Number(recipient_id));
      summary.amount+=Number(order.commission_amount||0);
      summary.revenue+=Number(order.total||0);
      summary.orders_count++;
    }
    const adjustments=readCorrectionBatch(db,role,group);
    for(const id of group){
      const summary=result.get(id);
      const debt=adjustments.get(id).due.reduce((sum,row)=>sum+row.amount,0);
      summary.amount=Math.max(0,summary.amount-debt);
    }
  }
  return result;
}
// Single-recipient dashboards need totals, not a fully materialized history.
function readUnpaidSummary(db,role,id){
  const key=Number(id);
  if(!Number.isSafeInteger(key)||key<=0)return {amount:0,revenue:0,orders_count:0};
  return readUnpaidSummaries(db,role,[key]).get(key);
}
module.exports={RECIPIENT_BATCH_SIZE,checkedRecipientIds,placeholders,unpaidOrderQuery,readUnpaidOrderBatch,readCorrectionBatch,readUnpaidSummaries,readUnpaidSummary};
