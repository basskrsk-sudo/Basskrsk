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
 const rows=db.prepare('SELECT * FROM partner_advance_allocations WHERE role=? AND recipient_id=?').all(role,recipientId);
 const byId=new Map(rows.map(r=>[r.order_id,r]));
 return orders.map(o=>project(o,byId.get(Number(o.id))));
}
module.exports={project,projectOrders};
