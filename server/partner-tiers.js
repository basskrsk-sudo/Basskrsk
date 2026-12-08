// partner-tiers.js — расчёт уровня партнёра (грумера) по календарным месяцам.
//
// Правило (по требованию бизнеса):
// — Если в месяце M показатели партнёра дотягивают до уровня — уровень
//   применяется сразу и держится весь месяц M и весь следующий месяц M+1
//   (льготный месяц) БЕЗ повторного подтверждения.
// — Если и в месяце M+1 показатели снова не дотянули до уровня — начиная
//   с месяца M+2 партнёр понижается ровно до того уровня, который реально
//   заработал по факту (может быть средний, может сразу базовый — смотря
//   что фактически набрал).
'use strict';

const db = require('./db');
const approvals = require('./partner-tier-approvals');
const {automaticTierReviewEnabled}=require('./partner-tier-policy');
const {queryTierReviewCandidates,readTierReviewCandidates}=require('./tier-review-reader');
const {trackAsync}=require('./runtime-diagnostics');

// Пороги — совпадают с тем, что показывается на странице регистрации
// (taiga-register.html). Если меняете пороги там — не забудьте поменять и тут.
const TIERS = [
  { rate: 0.20, minRevenue: 70000, minReferrals: 7, name: 'Эксперт' },
  { rate: 0.18, minRevenue: 30000, minReferrals: 3, name: 'Старший партнёр' },
  { rate: 0.15, minRevenue: 0,     minReferrals: 0, name: 'Партнёр' },
];

function currentMonthKey(date) {
  const d = date || new Date();
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

// Разница в месяцах между 'YYYY-MM' строками (b - a), положительная если b позже a.
function monthDiff(a, b) {
  if (!a) return Infinity; // ещё ни разу не подтверждал — считаем, что льгота давно кончилась
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
}

// Выручка партнёра ЗА КАЛЕНДАРНЫЙ МЕСЯЦ (с 1-го числа по текущий момент, если
// месяц ещё не закончился — тот же принцип применяется и к прошлым месяцам,
// просто окно уже полностью в прошлом).
function getMonthRevenue(partner, monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
  // Конец окна — начало следующего месяца (эксклюзивно)
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const monthEnd = `${nextY}-${String(nextM).padStart(2, '0')}-01`;

  if (!partner.point_id) return 0;

  const otherActiveOnSamePoint = db.prepare('SELECT COUNT(*) AS c FROM partners WHERE point_id = ? AND id != ? AND active = 1').get(partner.point_id, partner.id).c;

  if (otherActiveOnSamePoint === 0) {
    const row = db.prepare(`
      SELECT COALESCE(SUM(total), 0) AS rev FROM orders
      WHERE point_id = ? AND status = 'paid' AND created_at >= ? AND created_at < ?
        AND (partner_id = ? OR partner_id IS NULL)
    `).get(partner.point_id, monthStart, monthEnd, partner.id);
    return row.rev;
  }
  const row = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS rev FROM orders
    WHERE partner_id = ? AND status = 'paid' AND created_at >= ? AND created_at < ?
  `).get(partner.id, monthStart, monthEnd);
  return row.rev;
}

function getReferralsCount(partnerId) {
  return db.prepare('SELECT COUNT(*) AS c FROM partners WHERE referred_by_partner_id = ?').get(partnerId).c;
}

function getEligibleTier(revenue, referralsCount) {
  for (const tier of TIERS) {
    if (revenue >= tier.minRevenue || referralsCount >= tier.minReferrals) return tier;
  }
  return TIERS[TIERS.length - 1];
}

function getPartnerStats(partnerId, monthKey) {
  const partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(partnerId);
  if (!partner) return null;
  const month = monthKey || currentMonthKey();
  const revenue = getMonthRevenue(partner, month);
  const referralsCount = getReferralsCount(partnerId);
  return { partner, revenue, referralsCount, month };
}

// Основная проверка — вызывается после каждого оплаченного заказа партнёра,
// а также раз в сутки по расписанию (на случай, если у партнёра давно не
// было заказов, но льготный месяц уже истёк — понижение всё равно должно
// произойти вовремя, а не только "при следующей продаже").
async function checkAndUpgradePartnerTier(partnerId) {
  if(!automaticTierReviewEnabled())return null;
  const stats = getPartnerStats(partnerId);
  if (!stats) return null;
  const { partner, revenue, referralsCount, month } = stats;
  if (partner.partner_type === 'referrer') return null;

  const earnedTier = getEligibleTier(revenue, referralsCount);

  if (earnedTier.rate >= partner.commission_rate) {
    // No pending approval can be used after the level is reconfirmed or raised.
    approvals.markPendingStale(partner.id, 'План подтверждён или уровень повышен');
    // Показатели ЭТОГО месяца дотягивают до текущего уровня (или выше) —
    // подтверждаем (обновляем месяц подтверждения), и повышаем, если заработал больше.
    const isUpgrade = earnedTier.rate > partner.commission_rate;
    // Payments can trigger multiple checks in a month. Only write when the
    // level or confirmation month actually changes (less SQLite WAL churn).
    if (isUpgrade || partner.tier_confirmed_month !== month) {
      db.prepare('UPDATE partners SET commission_rate = ?, tier_confirmed_month = ? WHERE id = ?')
        .run(earnedTier.rate, month, partnerId);
    }
    if (isUpgrade) {
      await notifyTierChange(partner, earnedTier, revenue, referralsCount, 'up');
      return { tierName: earnedTier.name, newRate: earnedTier.rate, direction: 'up' };
    }
    return null;
  }

  // Показатели этого месяца НЕ дотягивают до текущего уровня — проверяем
  // льготный период: сколько месяцев прошло с последнего подтверждения.
  const monthsSinceConfirmed = monthDiff(partner.tier_confirmed_month, month);
  if (monthsSinceConfirmed <= 1) {
    // Льготный период действует: ставку не меняем и старые заявки инвалидируем.
    approvals.markPendingStale(partner.id, 'Снова действует льготный период');
    return null;
  }

  // Never downgrade automatically. Instead, propose a supervised change.
  // Until the super-admin approves via Telegram the previous commission_rate
  // remains unchanged and is used by all subsequent orders and payouts.
  const request = approvals.requestTierDowngrade(stats, earnedTier);
  if (request?.status === 'pending') {
    // requestTierDowngrade wakes a single-flight notification worker after
    // its SQLite commit; no parallel Telegram send runs inside the sale path.
    return { tierName: earnedTier.name, oldRate: partner.commission_rate,
      newRate: earnedTier.rate, direction: 'pending_down', requestId: request.request_id };
  }
  return null;
}

async function notifyTierChange(partner, tier, revenue, referralsCount, direction) {
  try {
    const { sendTelegram } = require('./telegram');
    const emoji = direction === 'up' ? '🎉' : '📉';
    const title = direction === 'up' ? 'Партнёр повышен' : 'Партнёр понижен (льготный месяц истёк без подтверждения)';
    await sendTelegram(
      emoji + ' <b>' + title + ' до уровня «' + tier.name + '»</b>\n\n' +
      '👤 ' + partner.full_name + ' (' + partner.partner_code + ')\n' +
      '📊 Новая комиссия: ' + Math.round(tier.rate * 100) + '%\n' +
      '💰 Выручка за этот месяц: ' + revenue.toLocaleString('ru-RU') + ' ₽\n' +
      '🤝 Привлечённых партнёров: ' + referralsCount
    ).catch(() => {});

    // Отдельное предупреждение об экономическом риске — только при ПОВЫШЕНИИ
    // до «Старший» (18%) или «Эксперт» (20%). На этих тарифах в сочетании
    // с максимальным списанием косточек клиентом (30%, доступно на заказах
    // от 800₽ — лимит ступенчатый по сумме заказа) заказ уходит в минус
    // при недостаточной наценке — см. разбор безубыточности:
    // Старший безубыточен от наценки ×2.23, Эксперт — от ×2.30. Базовый
    // тариф (15%) безопаснее (от ×2.13), поэтому на нём такого предупреждения нет.
    if (direction === 'up' && tier.rate >= 0.18) {
      const breakevenMarkup = tier.rate >= 0.20 ? '×2.30' : '×2.23';
      await sendTelegram(
        '⚠️ <b>Экономический риск: новый тариф «' + tier.name + '» (' + Math.round(tier.rate * 100) + '%)</b>\n\n' +
        'У партнёра ' + partner.full_name + ' теперь высокая комиссия. Если клиент на его точке оформит заказ от 800₽ и спишет максимум косточек (30% от заказа), заказ станет убыточным при наценке ниже ' + breakevenMarkup + '.\n\n' +
        '→ Проверьте вашу реальную наценку по товарам этой точки — если она ниже ' + breakevenMarkup + ', стоит пересмотреть закупочные цены или лимит списания косточек для таких заказов.'
      ).catch(() => {});
    }
  } catch (e) { /* уведомление необязательно — не роняем основной процесс */ }
}

// Post-payment calculations already handle revenue-based promotions. The
// daily safety job only needs to revisit elevated tiers (grace expiration),
// and baseline partners with enough referrals to earn a higher tier without
// an additional order. Skip unchanging baseline accounts entirely.
function tierReviewThresholds(){
  const baseline=TIERS[TIERS.length-1].rate;
  const referralThreshold=Math.min(...TIERS
    .filter(t=>t.rate>baseline && t.minReferrals>0).map(t=>t.minReferrals));
  return {baseline,referralThreshold};
}
function dailyTierReviewCandidates(database=db) {
  const {baseline,referralThreshold}=tierReviewThresholds();
  return queryTierReviewCandidates(database,baseline,referralThreshold);
}
function createDailyTierReviewJob({
  readCandidates=()=>{
    const {baseline,referralThreshold}=tierReviewThresholds();
    return readTierReviewCandidates(db.DB_PATH,baseline,referralThreshold);
  },
  isActive=id=>!!db.prepare("SELECT 1 FROM partners WHERE id=? AND active=1 AND partner_type='groomer'").get(id),
  review=checkAndUpgradePartnerTier,
  yieldTurn=()=>new Promise(resolve=>setImmediate(resolve)),
  onError=(id,error)=>console.warn('Ошибка проверки уровня партнёра #'+id+':',error.message),
}={}){
  let inFlight=null;
  async function perform(){
    const candidates=await readCandidates();
    for(const partner of candidates){
      // Yield even when the business check resolves synchronously. A large
      // review must not starve checkout callbacks between individual accounts.
      await yieldTurn();
      try{
        // Worker results are only candidate IDs, never authority for a write.
        if(isActive(partner.id))await review(partner.id);
      }catch(error){onError(partner.id,error);}
    }
  }
  return function run(){
    if(inFlight)return inFlight;
    inFlight=trackAsync('daily_tier_review',perform).finally(()=>{inFlight=null;});
    return inFlight;
  };
}
const runDailyTierReview=createDailyTierReviewJob();
function checkAllPartnerTiers(){
  // Also guard direct callers, not just the server's timer.
  return automaticTierReviewEnabled()?runDailyTierReview():Promise.resolve();
}

// Прогресс до следующего уровня — для отображения партнёру в кабинете.
function getTierProgress(partnerId) {
  const stats = getPartnerStats(partnerId);
  if (!stats) return null;
  const { partner, revenue, referralsCount, month } = stats;
  if (partner.partner_type==='referrer') return {
    partner_type:'referrer',currentRate:0,revenueThisMonth:0,
    referralsCount,nextTier:null,inGracePeriod:false,pendingDowngradeApproval:null,
  };

  const currentTierIndex = TIERS.findIndex((t) => t.rate === partner.commission_rate);
  const nextTier = currentTierIndex > 0 ? TIERS[currentTierIndex - 1] : null; // TIERS отсортирован по убыванию

  const monthsSinceConfirmed = monthDiff(partner.tier_confirmed_month, month);
  const inGracePeriod = monthsSinceConfirmed === 1; // сейчас — тот самый льготный месяц

  const pending = db.prepare(
    "SELECT id,new_rate,month_key FROM partner_tier_approval_requests " +
    "WHERE partner_id=? AND status='pending' ORDER BY id DESC LIMIT 1"
  ).get(partnerId);
  const result = {
    currentRate: partner.commission_rate,
    revenueThisMonth: revenue,
    referralsCount,
    inGracePeriod,
    nextTier: null,
    pendingDowngradeApproval: pending
      ? { proposedRate: pending.new_rate, requestId: pending.id, month: pending.month_key }
      : null,
  };

  if (nextTier) {
    const revenueLeft = Math.max(0, nextTier.minRevenue - revenue);
    const referralsLeft = Math.max(0, nextTier.minReferrals - referralsCount);
    const revenueProgress = nextTier.minRevenue > 0 ? Math.min(100, Math.round(revenue / nextTier.minRevenue * 100)) : 100;
    const referralsProgress = nextTier.minReferrals > 0 ? Math.min(100, Math.round(referralsCount / nextTier.minReferrals * 100)) : 100;
    result.nextTier = {
      name: nextTier.name,
      rate: nextTier.rate,
      revenueNeeded: nextTier.minRevenue,
      revenueLeft,
      referralsNeeded: nextTier.minReferrals,
      referralsLeft,
      progressPercent: Math.max(revenueProgress, referralsProgress),
    };
  }

  // Если партнёр держится на уровне только за счёт льготного месяца (в этом
  // месяце показатели уже не дотягивают) — предупреждаем его явно.
  if (inGracePeriod) {
    const earnedNow = getEligibleTier(revenue, referralsCount);
    if (earnedNow.rate < partner.commission_rate) {
      result.graceWarning = {
        currentTierName: TIERS.find((t) => t.rate === partner.commission_rate).name,
        willDropTo: earnedNow.name,
        willDropToRate: earnedNow.rate,
      };
    }
  }

  return result;
}

module.exports = { checkAndUpgradePartnerTier, checkAllPartnerTiers, createDailyTierReviewJob, dailyTierReviewCandidates, getTierProgress, getPartnerStats, currentMonthKey, monthDiff, getEligibleTier, TIERS, notifyTierChange };
