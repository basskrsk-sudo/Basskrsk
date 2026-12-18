'use strict';
const {MANAGER_HOURLY_FROM_UTC}=require('./manager-compensation-policy');

// Lifetime = commission recorded in payment ledgers + commission on yet-unpaid
// paid orders + all accrued referral/launch bonuses (paid and pending).
// Never count payment transfers as extra earnings.
const PAID = {
  partner: `SELECT COALESCE(SUM(i.commission_amount),0) AS amount
    FROM partner_payout_items i JOIN partner_payouts p ON p.id=i.payout_id
    WHERE p.partner_id=?`,
  owner: `SELECT COALESCE(SUM(i.commission_amount),0) AS amount
    FROM owner_payout_items i JOIN owner_payouts p ON p.id=i.payout_id
    WHERE p.owner_id=?`,
  manager: `SELECT COALESCE(SUM(i.commission_amount),0) AS amount
    FROM manager_commission_payout_items i
    JOIN manager_commission_payouts p ON p.id=i.payout_id WHERE p.manager_id=?`,
};
const UNPAID = {
  partner: `SELECT o.total,o.refund_status,o.refunded_amount,COALESCE(o.commission_rate,p.commission_rate,0) AS rate
    FROM orders o JOIN partners p ON p.id=o.partner_id
    LEFT JOIN partner_payout_items i ON i.order_id=o.id
    WHERE p.id=? AND o.status='paid' AND i.id IS NULL`,
  owner: `SELECT o.total,o.refund_status,o.refunded_amount,COALESCE(p.commission_rate,0) AS rate
    FROM salon_owners p JOIN orders o ON o.point_id=p.point_id
    LEFT JOIN owner_payout_items i ON i.order_id=o.id
    WHERE p.id=? AND o.status='paid' AND i.id IS NULL`,
  manager: `SELECT o.total,o.refund_status,o.refunded_amount,COALESCE(mp.commission_rate,0) AS rate
    FROM orders o JOIN points p ON p.id=o.point_id
    JOIN manager_points mp ON mp.point_id=p.id AND mp.manager_id=p.manager_id
    LEFT JOIN manager_commission_payout_items i ON i.order_id=o.id
    WHERE p.manager_id=? AND o.status='paid' AND i.id IS NULL
      AND o.created_at < '${MANAGER_HOURLY_FROM_UTC}'`,
};

const {netPaidRevenue}=require('./net-paid-revenue');
const {corrections}=require('./commission-refunds');
function calculateLifetimeEarnings(db, role, recipientId) {
  if (!Object.hasOwn(PAID,role) || !Number.isSafeInteger(Number(recipientId)) || Number(recipientId)<=0) return null;
  const id=Number(recipientId);
  const paidCommission=Number(db.prepare(PAID[role]).get(id)?.amount || 0);
  // Preserve JavaScript's per-order rounding; do not materialize the whole
  // unpaid order history just to calculate a single total.
  let unpaidCommission=0;
  for(const order of db.prepare(UNPAID[role]).iterate(id)){
    unpaidCommission+=Math.round(netPaidRevenue(order)*Number(order.rate||0));
  }
  const recovered=Number(db.prepare('SELECT COALESCE(SUM(amount),0) AS amount FROM commission_refund_offsets WHERE role=? AND recipient_id=?').get(role,id)?.amount||0);
  const outstanding=corrections(db,role,id).due.reduce((s,x)=>s+x.amount,0);
  const bonuses=require('./report-bonuses').getLifetimeBonusTotal(db,role,id);
  return paidCommission + unpaidCommission + bonuses - recovered - outstanding;
}
module.exports={calculateLifetimeEarnings};
