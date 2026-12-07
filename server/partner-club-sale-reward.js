'use strict';
// A single bounded read by order, partner and point. No writes or founder,
// inventory, loyalty or manager calculations in the Partner Club worker.
// Match existing payout rounding and the private sale-profit estimate's
// active owner selection; an existing paid commission takes precedence.
const {netOrder}=require('./commission-refunds');
function salePartnerReward(db,order){
  if(!order||order.status!=='paid')return 0;
  const rates=db.prepare(
    'SELECT (SELECT commission_rate FROM partners WHERE id=?) AS groomer_rate,'+
    '(SELECT commission_rate FROM salon_owners WHERE point_id=? AND active=1 ORDER BY id DESC LIMIT 1) AS owner_rate,'+
    '(SELECT commission_amount FROM partner_payout_items WHERE order_id=?) AS groomer_paid,'+
    '(SELECT commission_amount FROM owner_payout_items WHERE order_id=?) AS owner_paid'
  ).get(order.partner_id??null,order.point_id??null,order.id??null,order.id??null);
  const amount=rate=>netOrder({...order,commission_rate:rate??0}).commission_amount;
  const groomer=rates.groomer_paid!=null?Number(rates.groomer_paid):
    order.partner_id!=null?amount(order.commission_rate??rates.groomer_rate):0;
  const owner=rates.owner_paid!=null?Number(rates.owner_paid):amount(rates.owner_rate);
  return groomer+owner;
}
module.exports={salePartnerReward};
