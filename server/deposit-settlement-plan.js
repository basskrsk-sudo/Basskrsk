'use strict';
const {createHash}=require('node:crypto');
const {openLedger,poolState}=require('./partner-deposit-ledger');
const {netOrder,isPayable,corrections,planCommissionFromCorrections}=require('./commission-refunds');
const {unpaidOrderQuery}=require('./payout-read-batches');
const fail=message=>Object.assign(new Error(message),{code:'DEPOSIT_REVIEW_REQUIRED'});
function buildSettlementPlan(db,role,recipient,point,limit,orderId){
 if(!['partner','owner'].includes(role)||!Number.isSafeInteger(recipient)||recipient<=0||typeof point!=='string')throw fail('Некорректный получатель');
 const ledger=openLedger(db),actual=ledger.balance(point,role,recipient),state=poolState(db,point,role,recipient);
 const balance=limit===undefined?actual:Math.min(actual,limit);
 const pending=db.prepare(unpaidOrderQuery(role)).all(recipient).map(netOrder).filter(isPayable).filter(o=>orderId===undefined||o.id===orderId);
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
 const revision=state.revision,link_id=state.link_id;
 const token=amount>0?createHash('sha256').update(JSON.stringify({role,recipient,point,balance,revision,link_id,orders,adjustments:plan.adjustments,amount})).digest('hex'):null;
 return {point,role,recipient,balance_kopecks:balance,pending_amount:full.amount,amount,orders,adjustments:plan.adjustments,token,remaining_due:full.amount-amount};
}
function preview(db,role,recipient,point){
 const {orders,adjustments,...result}=buildSettlementPlan(db,role,recipient,point);
 return {...result,orders_count:orders.length,refund_offset:adjustments.reduce((n,x)=>n+x.amount,0)};
}
function buildPersonPlan(db,point,role,id,orderId){
 const ledger=openLedger(db),balance=ledger.balance(point,role,id),state=poolState(db,point,role,id);
 let remaining=balance;
 // Stable order, with the groomer's claim first if the advance is insufficient.
 const plans=state.members.map(member=>{
   const plan=buildSettlementPlan(db,member.role,member.id,point,remaining,orderId);
   remaining-=plan.amount*100;return plan;
 });
 const amount=plans.reduce((n,p)=>n+p.amount,0);
 const token=amount>0?createHash('sha256').update(JSON.stringify({point,link:state.link_id,balance,revision:state.revision,plans})).digest('hex'):null;
 return {point,balance_kopecks:balance,amount,pending_amount:plans.reduce((n,p)=>n+p.pending_amount,0),remaining_due:plans.reduce((n,p)=>n+p.remaining_due,0),orders_count:plans.reduce((n,p)=>n+p.orders.length,0),refund_offset:plans.reduce((n,p)=>n+p.adjustments.reduce((m,a)=>m+a.amount,0),0),remaining_kopecks:remaining,plans,token};
}
function previewPerson(db,point,role,id){
 const {plans,...result}=buildPersonPlan(db,point,role,id);
 return {...result,roles:plans.map(p=>({role:p.role,id:p.recipient,amount:p.amount,pending:p.pending_amount}))};
}
function settlePerson(db,point,role,id,token,adminId){
 db.exec('BEGIN IMMEDIATE');
 try{
  const admin=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(adminId);
  if(!admin)throw fail('Требуется суперадминистратор');
  const plan=buildPersonPlan(db,point,role,id);
  if(!plan.token||plan.token!==token)throw fail('Расчёт изменился. Получите новый расчёт.');
  const payouts=[];
  for(const p of plan.plans)if(p.amount>0){
    const writer=p.role==='partner'?require('./partner-payouts').applyPartnerDepositPlan:require('./owner-payouts').applyOwnerDepositPlan;
    payouts.push({role:p.role,...writer(p.recipient,admin,point,p)});
  }
  db.exec('COMMIT');return {ok:true,amount:plan.amount,remaining_kopecks:plan.remaining_kopecks,payouts};
 }catch(e){try{db.exec('ROLLBACK')}catch(_){}throw e;}
}
module.exports={buildSettlementPlan,preview,previewPerson,settlePerson,buildPersonPlan};
