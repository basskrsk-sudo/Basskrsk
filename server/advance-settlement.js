'use strict';
// Staged transaction adapter. No production caller until all payout writers
// and refund reconciliation are advance-aware.
const {allocateInTransaction,refundInTransaction}=require('./advance-ledger');
const {netOrder}=require('./commission-refunds');
function settlePaidOrderInTransaction(db,orderId,{reserve=false}={}){
 if(!Number.isSafeInteger(orderId)||orderId<=0)throw Error('invalid_order');
 const order=db.prepare("SELECT * FROM orders WHERE id=? AND status='paid'").get(orderId);
 if(!order)throw Error('not_paid');
 // Reserve imports may predate funding; require explicit reconciliation.
 if(reserve)return {review:true,reason:'reserve_activation_cutoff'};
 const result=[];
 for(const role of ['partner','owner']){
  const recipients=role==='partner'?db.prepare('SELECT id,commission_rate FROM partners WHERE id=?').all(order.partner_id):db.prepare('SELECT id,commission_rate FROM salon_owners WHERE point_id=?').all(order.point_id);
  if(recipients.length>1)throw Error('ambiguous_recipient');
  if(!recipients.length)continue;
  const recipient=recipients[0];
  const account=db.prepare('SELECT enabled,balance FROM partner_advance_accounts WHERE role=? AND recipient_id=?').get(role,recipient.id);
  if(!account?.enabled)continue;
  const items=role==='partner'?'partner_payout_items':'owner_payout_items';
  if(db.prepare('SELECT 1 FROM '+items+' WHERE order_id=?').get(orderId))throw Error('already_paid_commission');
  const rate=Number(role==='partner'?(order.commission_rate??recipient.commission_rate??0):recipient.commission_rate??0);
  if(!Number.isFinite(rate)||rate<0||rate>1)throw Error('invalid_rate');
  const commission=netOrder({...order,commission_rate:rate}).commission_amount;
  const frozen=db.prepare('SELECT rate FROM partner_advance_rates WHERE role=? AND order_id=?').get(role,orderId);
  if(frozen&&frozen.rate!==rate)throw Error('rate_conflict');
  result.push({role,id:recipient.id,...allocateInTransaction(db,{role,id:recipient.id,orderId,commission})});
  db.prepare('INSERT OR IGNORE INTO partner_advance_rates(role,order_id,rate) VALUES(?,?,?)').run(role,orderId,rate);
 }
 return {review:false,allocations:result};
}
function reconcileRefundInTransaction(db,orderId){
 const order=db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
 if(!order)throw Error('invalid_order');
 return db.prepare('SELECT a.*,r.rate FROM partner_advance_allocations a LEFT JOIN partner_advance_rates r ON r.role=a.role AND r.order_id=a.order_id WHERE a.order_id=?').all(orderId).map(row=>{
  if(row.rate==null)throw Error('missing_frozen_rate');
  const net=netOrder({...order,commission_rate:row.rate}).commission_amount;
  return {role:row.role,id:row.recipient_id,...refundInTransaction(db,{role:row.role,orderId,refundedCommission:row.commission-net})};
 });
}
module.exports={settlePaidOrderInTransaction,reconcileRefundInTransaction};
