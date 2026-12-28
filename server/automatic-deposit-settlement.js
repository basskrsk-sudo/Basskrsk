'use strict';
// Internal accounting only. Never initiate bank transfers.
const {poolState}=require('./partner-deposit-ledger');
const {buildPersonPlan}=require('./deposit-settlement-plan');
function config(db,point){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_deposit_auto'").get())return null;
 return db.prepare("SELECT a.id,a.login FROM partner_deposit_auto x JOIN partner_deposit_points d ON d.point_id=x.point_id AND d.enabled=1 JOIN admins a ON a.id=x.actor_id AND a.active=1 AND a.role='super' WHERE x.point_id=? AND x.enabled=1").get(point)||null;
}
function review(){return Object.assign(Error('Deposit needs review'),{code:'DEPOSIT_REVIEW_REQUIRED'});}
// Capture the authorization, exact sale, recipients, rates, links and deposit
// revisions while the paid transaction is still open. No payout calculation
// or report rendering here. Do not silently use a new advance after restart.
function capture(db,order){
 if(!order||order.status!=='paid'||!order.point_id||!Number.isSafeInteger(order.id))return null;
 const admin=config(db,order.point_id);
 if(!admin)return null;
 const point=order.point_id,owners=db.prepare('SELECT id FROM salon_owners WHERE point_id=? AND active=1 ORDER BY id LIMIT 2').all(point);
 if(owners.length>1)throw review();
 const candidates=[];
 if(order.partner_id)candidates.push({role:'partner',id:order.partner_id});
 if(owners.length===1)candidates.push({role:'owner',id:owners[0].id});
 const seen=new Set(),pools=[];
 for(const candidate of candidates){
  const pool=poolState(db,point,candidate.role,candidate.id),key=pool.link_id?'link:'+pool.link_id:candidate.role+':'+candidate.id;
  if(seen.has(key))continue;seen.add(key);
  const members=pool.members.map(m=>{
   const member=db.prepare('SELECT id,commission_rate FROM '+(m.role==='partner'?'partners':'salon_owners')+' WHERE id=? AND point_id=? AND active=1').get(m.id,point);
   if(!member)throw review();
   return {role:m.role,id:m.id,rate:member.commission_rate};
  });
  pools.push({key,link:pool.link_id,balance:pool.balance,revision:pool.revision,members});
 }
 return {version:1,point,actor:admin.id,partner:order.partner_id??null,total:order.total,rate:order.commission_rate??null,
   refund_status:order.refund_status??null,refunded_amount:order.refunded_amount??null,pools};
}
function onPaidInTransaction(db,order){
 if(db!==require('./db')||!db.isTransaction)throw Error('Deposit transaction required');
 if(!order||order.status!=='paid'||!order.point_id||!Number.isSafeInteger(order.id))return {status:'off'};
  const fresh=db.prepare("SELECT id,point_id,partner_id,status FROM orders WHERE id=? AND status='paid'").get(order.id);
  const admin=fresh&&config(db,fresh.point_id);
  if(!admin||fresh.point_id!==order.point_id)return {status:'off'};
  if(db.prepare('SELECT 1 FROM partner_deposit_auto_orders WHERE order_id=?').get(order.id))return {status:'duplicate'};
  const point=fresh.point_id,owners=db.prepare('SELECT id FROM salon_owners WHERE point_id=? AND active=1 ORDER BY id LIMIT 2').all(point);
  // Ambiguous ownership requires manual review, never guess a payee.
  if(owners.length>1)throw Error('Ambiguous deposit owner');
  const candidates=[];
  if(fresh.partner_id&&db.prepare('SELECT 1 FROM partners WHERE id=? AND point_id=? AND active=1').get(fresh.partner_id,point))candidates.push({role:'partner',id:fresh.partner_id});
  if(owners.length===1)candidates.push({role:'owner',id:owners[0].id});
  const seen=new Set(),results=[];
  for(const candidate of candidates){
   const state=poolState(db,point,candidate.role,candidate.id),key=state.link_id?'link:'+state.link_id:candidate.role+':'+candidate.id;
   if(seen.has(key)||state.balance<=0)continue;seen.add(key);
   if(state.members.some(m=>!db.prepare('SELECT 1 FROM '+(m.role==='partner'?'partners':'salon_owners')+' WHERE id=? AND point_id=? AND active=1').get(m.id,point)))throw Error('Deposit role needs review');
   const plan=buildPersonPlan(db,point,candidate.role,candidate.id,order.id);
   for(const p of plan.plans)if(p.amount>0){
    const writer=p.role==='partner'?require('./partner-payouts').applyPartnerDepositPlan:require('./owner-payouts').applyOwnerDepositPlan;
    results.push(writer(p.recipient,admin,point,p));
   }
  }
  const amount=results.reduce((n,p)=>n+p.amount,0);
  db.prepare('INSERT INTO partner_deposit_auto_orders(order_id,point_id,amount) VALUES(?,?,?)').run(order.id,point,amount);
  return {status:'settled',amount};
}
// Compatibility for existing internal callers/tests. The live checkout
// now uses the durable job and its captured policy, not this wrapper.
function onPaid(db,order){
 if(!order||order.status!=='paid'||!order.point_id||!Number.isSafeInteger(order.id)||!config(db,order.point_id))return {status:'off'};
 if(db!==require('./db'))throw Error('Invalid deposit database');
 db.exec('BEGIN IMMEDIATE');
 try{const result=onPaidInTransaction(db,order);db.exec('COMMIT');return result;}
 catch(e){try{db.exec('ROLLBACK')}catch(_){}throw e;}
}
module.exports={onPaid,onPaidInTransaction,capture};
