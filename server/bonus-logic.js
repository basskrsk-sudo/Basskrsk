// Общий бюджет премии за запуск точки: 2 000 ₽ при 2 000 ₽ оплаченной выручки.
// Без пригласившего менеджеру начисляется 2 000 ₽. При зафиксированном
// пригласившем: 1 000 ₽ менеджеру и отдельно 1 000 ₽ пригласившему
// при выполнении условий его реферальной программы.
// Для всех рекомендателей порог един: 1 000 ₽ оплаченной выручки за вычетом возвратов.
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

const LAUNCH_BONUS = 2000; // бюджет премии менеджеру и пригласившему вместе
const MANAGER_REVENUE_THRESHOLD = 2000; // оплаченная выручка за всё время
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
  // Reserve the second half of the launch budget as soon as the inviter is
  // recorded. The owner referral can accrue after the manager's threshold.
  const hasReferrer = !!(groomerReferrer || ownerReferrer || alreadyAccruedReferral);
  const managerBonusAmount = hasReferrer ? LAUNCH_BONUS - REFERRAL_SPLIT : LAUNCH_BONUS;
  // If an inviter was attached AFTER manager accrual, correct only an UNPAID
  // amount (including older split values). Never rewrite a transfer or snapshot.
  if (hasReferrer && mgrPoint.bonus_paid && Number(mgrPoint.bonus_manager_amount ?? LAUNCH_BONUS) !== managerBonusAmount) {
    db.prepare(
      "UPDATE manager_points SET bonus_manager_amount=? WHERE id=? AND bonus_paid=1 " +
      "AND COALESCE(bonus_manager_amount,?)<>? " +
      "AND NOT EXISTS (SELECT 1 FROM manager_launch_bonus_payouts bp WHERE bp.manager_point_id=manager_points.id)"
    ).run(managerBonusAmount,mgrPoint.id,LAUNCH_BONUS,managerBonusAmount);
  }
  const managerPending=!mgrPoint.bonus_paid;
  const referralPossible=!!(groomerReferrer||ownerReferrer)&&!alreadyAccruedReferral;
  // Once all possible accruals are settled, do not aggregate a growing
  // lifetime sales history on every payment. Keep the unpaid split
  // correction above, even when revenue is below either threshold.
  if(!managerPending&&!referralPossible)return;

  function referralBudgetAvailable(){
    const referralBudgetUsed=!!db.prepare(`SELECT 1 FROM manager_launch_bonus_payouts bp
      JOIN manager_points old ON old.id=bp.manager_point_id WHERE old.point_id=? AND bp.amount>?
      UNION ALL SELECT 1 FROM referral_bonus_payouts bp JOIN manager_points old ON old.id=bp.manager_point_id
      WHERE old.point_id=? LIMIT 1`).get(pointId,REFERRAL_SPLIT,pointId);
    if(referralBudgetUsed)return false;
    return !db.prepare(`SELECT 1 FROM manager_points
      WHERE point_id=? AND id<>? AND (referred_groomer_id IS NOT NULL OR referred_owner_id IS NOT NULL) LIMIT 1`).get(pointId,mgrPoint.id);
  }
  // With only a referral left, a spent budget can also rule out a
  // revenue scan. For pending managers defer these checks until needed.
  if(!managerPending&&!referralBudgetAvailable())return;
  const revenueSoFar = computePointRevenueSoFar(pointId);
  const managerIsDue = managerPending && revenueSoFar >= MANAGER_REVENUE_THRESHOLD;
  const referralIsDue = referralPossible && revenueSoFar >= REFERRAL_REVENUE_THRESHOLD &&
    (!managerPending||referralBudgetAvailable());
  if (!managerIsDue && !referralIsDue) return;

  let managerAccrued = false;
  let referralAccrued = false;
  // Independent thresholds, but a shared 2k launch budget: manager receives
  // 1k when an inviter is registered, independently of the referral threshold.
  if (managerIsDue) {
    const result = db.prepare(
      "UPDATE manager_points SET bonus_paid=1,bonus_manager_amount=?," +
      "bonus_accrued_at=datetime('now') WHERE id=? AND bonus_paid=0"
    ).run(managerBonusAmount,mgrPoint.id);
    managerAccrued = !!result.changes;
  }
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
  if (!managerAccrued && !referralAccrued) return;

  const manager = managerAccrued ? db.prepare('SELECT full_name FROM managers WHERE id=?').get(mgrPoint.manager_id) : null;
  const lines = ['🎉 <b>Начисления за точку «' + mgrPoint.point_name + '»</b>', ''];
  if (managerAccrued) {
    lines.push('✅ Накопленная оплаченная выручка: ' + Math.round(revenueSoFar) +
      ' ₽ (порог ' + MANAGER_REVENUE_THRESHOLD + ' ₽).');
    lines.push('🌟 Менеджеру ' + (manager ? manager.full_name : '№' + mgrPoint.manager_id) +
      ': <b>' + managerBonusAmount + ' ₽</b> за запуск — начислено к выплате.');
  }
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
