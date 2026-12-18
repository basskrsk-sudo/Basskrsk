// Менеджер работает за часы. Новые премии за запуск не начисляются.
// Реферальные 1 000 ₽ партнёрам сохраняются; старые обязательства не переписываем.
'use strict';

const db = require('./db');
const { sendTelegram } = require('./telegram');

// Комиссия платёжной системы — оценочная, пока не согласован окончательный
// тариф с ЮKassa. Раньше жила в quarterly-bonus.js (тот модуль удалён вместе
// с разделом «Квартальный бонус» в админке), но эта же оценка нужна и здесь
// для расчёта прямой прибыли компании с точки — перенесена как есть.
// Для единого сценария ЮKassa заранее неизвестно, какой способ выберет клиент.
// В прогнозе используем консервативную карточную ставку.
const FEE_RATE = { card: 0.025, bank_card: 0.025, sbp: 0.007, yookassa: 0.025 };

const LAUNCH_BONUS = 2000; // Legacy compatibility for historical payouts only.
const MANAGER_REVENUE_THRESHOLD = 2000; // Legacy compatibility only.
const {REFERRAL_REVENUE_THRESHOLD,REFERRAL_SPLIT,computeReferralRevenue}=require('./referral-policy');

// Прямая прибыль компании с точки за ВСЁ время (без квартальных накладных —
// те распределяются отдельно, раз в квартал, см. quarterly-bonus.js). Та же
// формула себестоимости и комиссий, что и там — чтобы цифры не расходились
// между "когда выплачивать бонус" и "квартальный отчёт по прибыльности".
function computePointRevenueSoFar(pointId) { return computeReferralRevenue(db,pointId); }

function computePointProfitSoFar(pointId, partnerRate, managerRate) {
  const orders = db.prepare(`
    SELECT id, total, payment_method, commission_rate FROM orders WHERE point_id = ? AND status = 'paid' AND COALESCE(refund_status,'') <> 'refunded'
  `).all(pointId);
  if (!orders.length) return 0;

  const revenue = orders.reduce((s, o) => s + o.total, 0);
  const paymentFee = orders.reduce((s, o) => s + o.total * (FEE_RATE[o.payment_method] ?? FEE_RATE.card), 0);

  // Match the old cost rules exactly: no estimate for a missing cost,
  // no custom items, and name/weight lookup only without a variant ID.
  // Aggregate in SQLite instead of expanding an unbounded IN list and
  // doing a separate catalogue lookup for every historic order item.
  const cogs = db.prepare(`
    SELECT COALESCE(SUM(oi.qty * CASE
      WHEN oi.variant_id THEN v.cost_price
      ELSE (SELECT pv.cost_price FROM product_variants pv
        JOIN products p ON p.id=pv.product_id
        WHERE p.name=oi.name AND pv.weight=oi.weight LIMIT 1)
      END),0) AS cogs
    FROM orders o
    JOIN order_items oi ON oi.order_id=o.id
    LEFT JOIN product_variants v ON v.id=oi.variant_id
    WHERE o.point_id=? AND o.status='paid'
      AND COALESCE(o.refund_status,'') <> 'refunded' AND oi.is_custom=0
  `).get(pointId).cogs;

  // Комиссия партнёра — по фактической ставке КАЖДОГО заказа,
  // зафиксированной при оплате (включая тариф грумера для самозаказа),
  // а не единым текущим уровнем партнёра на всю выручку.
  const partnerCommission = orders.reduce((s, o) => s + o.total * (o.commission_rate ?? (partnerRate || 0)), 0);
  const managerCommission = revenue * (managerRate || 0);

  return revenue - cogs - paymentFee - partnerCommission - managerCommission;
}

// Вызывается после каждой подтверждённой оплаты — проверяет, не пора ли
// начислить бонус за точку, к которой относится этот заказ.
async function checkAndPayManagerBonus(pointId) {
  if (!pointId) return;
  const mgrPoint = db.prepare(
    'SELECT id,manager_id,point_name,bonus_paid,bonus_manager_amount,referred_groomer_id,referred_owner_id '+
    'FROM manager_points WHERE point_id = ? ORDER BY id LIMIT 1'
  ).get(pointId);
  if (!mgrPoint) return;
  const alreadyAccruedReferral = !!(mgrPoint.referred_groomer_id || mgrPoint.referred_owner_id);
  let groomerReferrer=null,ownerReferrer=null;
  // A recorded accrual is enough to preserve the split. Otherwise an
  // explicit lock (including role=none) supersedes legacy groomer links.
  if(!alreadyAccruedReferral){
    const locked = require('./referral-program').storedReferral(pointId);
    const partner = locked ? null : db.prepare(
      "SELECT referred_by_partner_id,referred_by_owner_id FROM partners WHERE point_id=? AND active=1 " +
      "ORDER BY CASE WHEN referred_by_partner_id IS NOT NULL OR referred_by_owner_id IS NOT NULL " +
      "THEN 0 ELSE 1 END,id LIMIT 1"
    ).get(pointId);
    const groomerId=locked?(locked.role==='partner'?locked.recipient_id:null):partner?.referred_by_partner_id;
    const ownerId=locked?(locked.role==='owner'?locked.recipient_id:null):partner?.referred_by_owner_id;
    if(groomerId)groomerReferrer=db.prepare('SELECT id,full_name FROM partners WHERE id=?').get(groomerId)||null;
    if(ownerId)ownerReferrer=db.prepare('SELECT id,full_name FROM salon_owners WHERE id=?').get(ownerId)||null;
  }
  // No manager accrual or adjustment is created under the hourly policy.
  const referralPossible=!!(groomerReferrer||ownerReferrer)&&!alreadyAccruedReferral;
  if(!referralPossible)return;

  function referralBudgetAvailable(){
    const referralBudgetUsed=!!db.prepare(`SELECT 1 FROM manager_launch_bonus_payouts bp
      JOIN manager_points old ON old.id=bp.manager_point_id WHERE old.point_id=? AND bp.amount>?
      UNION ALL SELECT 1 FROM referral_bonus_payouts bp JOIN manager_points old ON old.id=bp.manager_point_id
      WHERE old.point_id=? LIMIT 1`).get(pointId,REFERRAL_SPLIT,pointId);
    if(referralBudgetUsed)return false;
    return !db.prepare(`SELECT 1 FROM manager_points
      WHERE point_id=? AND id<>? AND (referred_groomer_id IS NOT NULL OR referred_owner_id IS NOT NULL) LIMIT 1`).get(pointId,mgrPoint.id);
  }
  if(!referralBudgetAvailable())return;
  const revenueSoFar = computePointRevenueSoFar(pointId);
  const referralIsDue = revenueSoFar >= REFERRAL_REVENUE_THRESHOLD;
  if (!referralIsDue) return;
  let referralAccrued = false;
  if (referralIsDue) {
    const result = db.prepare(
      "UPDATE manager_points SET referred_groomer_id=?,referred_groomer_amount=?," +
      "referred_owner_id=?,referred_owner_amount=?," +
      "referral_bonus_accrued_at=datetime('now') " +
      "WHERE id=? AND referred_groomer_id IS NULL AND referred_owner_id IS NULL"
    ).run(groomerReferrer ? groomerReferrer.id : null,
      groomerReferrer ? REFERRAL_SPLIT : null,
      ownerReferrer ? ownerReferrer.id : null,
      ownerReferrer ? REFERRAL_SPLIT : null,
      mgrPoint.id);
    referralAccrued = !!result.changes;
  }
  if (!referralAccrued) return;
  const lines = ['🎉 <b>Начисления за точку «' + mgrPoint.point_name + '»</b>', ''];
  if (referralAccrued) {
    lines.push('✅ Оплаченная выручка новой точки за вычетом возвратов: ' + Math.round(revenueSoFar) +
      ' ₽ (порог ' + REFERRAL_REVENUE_THRESHOLD + ' ₽).');
    if (groomerReferrer) lines.push('🤝 Пригласившему грумеру ' + groomerReferrer.full_name +
      ': <b>' + REFERRAL_SPLIT + ' ₽</b> — начислено к выплате.');
    if (ownerReferrer) lines.push('🏠 Пригласившему владельцу ' + ownerReferrer.full_name +
      ': <b>' + REFERRAL_SPLIT + ' ₽</b> — начислено к выплате.');
  }
  lines.push('', 'Фактическую выплату администратор подтверждает отдельно.');
  await sendTelegram(lines.join('\n')).catch(() => {});
}

module.exports = { checkAndPayManagerBonus, computePointRevenueSoFar, computePointProfitSoFar, LAUNCH_BONUS, MANAGER_REVENUE_THRESHOLD, REFERRAL_REVENUE_THRESHOLD, REFERRAL_SPLIT };
