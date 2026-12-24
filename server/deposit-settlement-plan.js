'use strict';
const {createHash}=require('node:crypto');
const {openLedger}=require('./partner-deposit-ledger');
const {netOrder,isPayable,corrections,planCommissionFromCorrections}=require('./commission-refunds');
const {unpaidOrderQuery}=require('./payout-read-batches');
const fail=message=>Object.assign(new Error(message),{code:'DEPOSIT_REVIEW_REQUIRED'});
function buildSettlementPlan(db,role,recipient,point){
 if(!['partner','owner'].includes(role)||!Number.isSafeInteger(recipient)||recipient<=0||typeof point!=='string')throw fail('Некорректный получатель');
 const ledger=openLedger(db),balance=ledger.balance(point,role,recipient);
 const pending=db.prepare(unpaidOrderQuery(role)).all(recipient).map(netOrder).filter(isPayable);
 // A partner can move between points; do not silently spend another point's advance.
 if(pending.some(o=>o.point_id!==point))throw fail('Есть заказы другой точки. Требуется отдельная сверка.');
 if(pending.some(o=>!Number.isSafeInteger(o.commission_amount)||o.commission_amount<0))throw fail('Некорректное начисление');
 const correction=corrections(db,role,recipient);
 if(correction.review.length)throw fail('Есть возвраты, требующие проверки');
 const full=planCommissionFromCorrections(pending,correction);
 // Whole order claims stay intact. Apply a chronological prefix after refund
 // offsets; never mark an order fully paid if its commission is only partly covered.
 const available=Math.floor(balance/100),chosen=[];
 let gross=0;
 for(const o of pending){
  const next=gross+o.commission_amount;
  if(!Number.isSafeInteger(next)||next>available+full.debt)break;
  chosen.push(o);gross=next;
 }
 const plan=planCommissionFromCorrections(chosen,correction);
 const orders=plan.amount>0?chosen.map(o=>({order_id:o.id,sale_total:o.total,refunded_amount:o.return_amount||0,commission_rate:o.commission_rate,commission_amount:o.commission_amount,created_at:o.created_at})):[];
 const amount=orders.length?plan.amount:0;
 const revision=db.prepare('SELECT COALESCE(MAX(rowid),0) n FROM partner_deposit_entries WHERE role=? AND account_id=?').get(role,recipient).n;
 const token=amount>0?createHash('sha256').update(JSON.stringify({role,recipient,point,balance,revision,orders,adjustments:plan.adjustments,amount})).digest('hex'):null;
 return {point,role,recipient,balance_kopecks:balance,pending_amount:full.amount,amount,orders,adjustments:plan.adjustments,token,remaining_due:full.amount-amount};
}
function preview(db,role,recipient,point){
 const {orders,adjustments,...result}=buildSettlementPlan(db,role,recipient,point);
 return {...result,orders_count:orders.length,refund_offset:adjustments.reduce((n,x)=>n+x.amount,0)};
}
module.exports={buildSettlementPlan,preview};
