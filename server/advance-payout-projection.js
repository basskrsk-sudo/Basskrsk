'use strict';
// Read-only projection, intentionally not wired until payout/refund snapshots
// and all settlement entry points can be switched together.
function project(order,allocation){
 if(!allocation)return order;
 const gross=allocation.commission,covered=allocation.covered,refunded=allocation.refunded;
 if(![gross,covered,refunded].every(n=>Number.isSafeInteger(n)&&n>=0)||covered>gross||refunded>gross)throw Error('invalid_allocation');
 if(Number(order.id)!==allocation.order_id)throw Error('allocation_order_mismatch');
 const net=gross-refunded;
 const remainingCovered=Math.min(covered,net);
 return {...order,commission_amount:net-remainingCovered,advance_covered:remainingCovered,commission_before_advance:net};
}
function projectOrders(db,role,recipientId,orders){
 if(!['partner','owner'].includes(role))return orders;
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_advance_allocations'").get())return orders;
 const ids=[...new Set(orders.map(o=>Number(o.id)))];
 if(ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw Error('invalid_order');
 const byId=new Map();
 for(let offset=0;offset<ids.length;offset+=128){
  const batch=ids.slice(offset,offset+128);
  const rows=db.prepare('SELECT * FROM partner_advance_allocations WHERE role=? AND recipient_id=? AND order_id IN ('+batch.map(()=>'?').join(',')+')').all(role,recipientId,...batch);
  for(const row of rows)byId.set(row.order_id,row);
 }
 return orders.map(o=>project(o,byId.get(Number(o.id))));
}
// Preview only: preserve legacy refund offsets separately until the
// cash-paid snapshot and refund-offset writers are migrated together.
function previewCashDue(db,role,id,orders){
 const projected=projectOrders(db,role,id,orders);
 return projected.reduce((out,o)=>{
  out.cash+=Number(o.commission_amount||0);
  out.covered+=Number(o.advance_covered||0);
  return out;
 },{cash:0,covered:0});
}
module.exports={project,projectOrders,previewCashDue};
