// routes-operations.js — единый операционный центр администратора.
// Собирает только проблемы, по которым можно совершить действие прямо сейчас.
'use strict';

const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth } = require('./routes-auth');
const { getAllPointLaunchSummaries } = require('./point-launch-checklist');
const { trackSync } = require('./runtime-diagnostics');
const { createSqliteAnalyticsCache } = require('./analytics-cache');
// Operational warnings are strictly read-only. Any SQLite write invalidates
// their 8-second snapshot; deadline-only changes may lag by at most 8 seconds.
const operationsCache = createSqliteAnalyticsCache(db, { ttlMs: 8000, maxEntries: 1 });

function addIssue(issues, issue) {
  if (Number(issue.count || 0) > 0) issues.push(issue);
}

function money(value) {
  return Math.round(Number(value || 0));
}

// Use point/status/date indexes instead of grouping all historic paid orders.
const SILENT_POINTS_SQL = `
  SELECT p.id, p.name, p.addr,
    (SELECT o.created_at FROM orders o
     WHERE o.point_id = p.id AND o.status = 'paid'
     ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS last_sale
  FROM points p
  WHERE p.active = 1 AND NOT EXISTS (
    SELECT 1 FROM orders recent
    WHERE recent.point_id = p.id AND recent.status = 'paid'
      AND recent.created_at >= datetime('now','-7 days')
  )
  ORDER BY CASE WHEN last_sale IS NULL THEN 0 ELSE 1 END, last_sale
`;

// Collect point/variant pairs once for the past 30 days. The previous
// correlated EXISTS repeated this join for every zero-stock item.
// DISTINCT retains the one-alert-per-stock-row behavior after repeat sales.
const STOCK_ALERTS_SQL = `
  WITH recently_sold AS (
    SELECT DISTINCT o.point_id, oi.variant_id
    FROM orders o
    JOIN order_items oi ON oi.order_id = o.id
    WHERE o.status = 'paid'
      AND o.created_at >= datetime('now', '-30 days')
      AND o.point_id IS NOT NULL AND oi.variant_id IS NOT NULL
  )
  SELECT s.point_id, pt.name AS point_name, pr.name AS product_name,
         pv.weight, s.qty,
         CASE WHEN s.qty <= 0 THEN 1 ELSE 0 END AS is_out
  FROM stock s
  JOIN points pt ON pt.id = s.point_id AND pt.active = 1
  JOIN product_variants pv ON pv.id = s.variant_id AND pv.active = 1
  JOIN products pr ON pr.id = pv.product_id AND pr.active = 1
  LEFT JOIN recently_sold recent
    ON recent.point_id = s.point_id AND recent.variant_id = s.variant_id
  WHERE s.qty BETWEEN 1 AND 2
     OR (s.qty <= 0 AND recent.variant_id IS NOT NULL)
  ORDER BY is_out DESC, s.qty, pt.name, pr.name
`;

// SQL window totals count the full result before LIMIT; Node only allocates
// the five lines actually shown in the admin's action card.
const SILENT_POINTS_PREVIEW_SQL = `
  SELECT v.*,COUNT(*) OVER() AS total_count FROM (${SILENT_POINTS_SQL}) v
  ORDER BY CASE WHEN v.last_sale IS NULL THEN 0 ELSE 1 END,v.last_sale LIMIT 5
`;
const STOCK_ALERTS_PREVIEW_SQL = `
  SELECT v.*,COUNT(*) OVER() AS total_count,SUM(v.is_out) OVER() AS out_count
  FROM (${STOCK_ALERTS_SQL}) v
  ORDER BY v.is_out DESC,v.qty,v.point_name,v.product_name LIMIT 5
`;

// Resolve the newest active assignment once per point, rather than once
// per unpaid order. Keep the existing operational accrual formula unchanged.
const MANAGER_ACCRUALS_SQL = `
  WITH point_rates AS MATERIALIZED (
    SELECT pt.id AS point_id,m.id AS manager_id,m.full_name,
      COALESCE((
        SELECT mp.commission_rate FROM manager_points mp
        WHERE mp.manager_id=m.id AND mp.point_id=pt.id AND mp.active=1
        ORDER BY mp.id DESC LIMIT 1
      ),0) AS rate
    FROM points pt JOIN managers m ON m.id=pt.manager_id
    WHERE m.active=1
  )
  SELECT r.manager_id AS id,r.full_name,COUNT(o.id) AS orders_count,
    CAST(SUM(ROUND(o.total*r.rate)) AS INTEGER) AS amount
  FROM point_rates r
  JOIN orders o ON o.point_id=r.point_id AND o.status='paid'
  LEFT JOIN manager_commission_payout_items pi ON pi.order_id=o.id
  WHERE pi.id IS NULL
  GROUP BY r.manager_id HAVING amount>0
`;

function buildOperationsCenter() {
  const issues = [];

  // Только свежие проблемы оплаты: старые тестовые/отменённые заказы не
  // должны годами висеть красным на главной. Pending считаем проблемой через
  // 3 минуты — тот же порог используется срочным Telegram-оповещением.
  const paymentRows = db.prepare(`
    SELECT id, order_code, customer_phone, pickup_point, total, status, created_at,
      COUNT(*) OVER() AS total_count
    FROM orders
    WHERE (
      status = 'pending'
      AND created_at <= datetime('now', '-3 minutes')
      AND created_at >= datetime('now', '-1 day')
    ) OR (
      status = 'failed'
      AND created_at >= datetime('now', '-1 day')
    )
    ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC
    LIMIT 5
  `).all();
  addIssue(issues, {
    key: 'payments', severity: 'critical', icon: '💳', title: 'Проблемы с оплатой',
    count: Number(paymentRows[0]?.total_count || 0),
    summary: 'Неоплаченные и неуспешные заказы за последние 24 часа',
    section: 'orders', action_label: 'Открыть заказы',
    details: paymentRows.map((row) => ({
      title: row.order_code + ' · ' + money(row.total).toLocaleString('ru-RU') + ' ₽',
      meta: row.customer_phone + ' · ' + row.pickup_point,
      badge: row.status === 'pending' ? 'Ожидает оплату' : 'Ошибка оплаты',
    })),
  });

  // Нулевой остаток показываем только по товарам, которые реально продавались
  // на этой точке за 30 дней. Иначе каждая ещё не заполненная матрица создала
  // бы десятки ложных тревог. Остаток 1–2 единицы всегда требует внимания.
  const stockRows = trackSync('operations_stock_alerts', () => db.prepare(STOCK_ALERTS_PREVIEW_SQL).all());
  const stockCount = Number(stockRows[0]?.total_count || 0);
  const outCount = Number(stockRows[0]?.out_count || 0);
  addIssue(issues, {
    key: 'stock', severity: outCount ? 'critical' : 'warning', icon: '📦',
    title: outCount ? 'Товар закончился или заканчивается' : 'Товар заканчивается',
    count: stockCount,
    summary: outCount
      ? 'Нет в наличии: ' + outCount + ' поз.; остаток 1–2 шт.: ' + (stockCount - outCount)
      : 'На точках осталось по 1–2 единицы товара',
    section: 'stock', action_label: 'Открыть остатки',
    details: stockRows.map((row) => ({
      title: row.product_name + ' · ' + row.weight,
      meta: row.point_name,
      badge: row.qty <= 0 ? 'Нет в наличии' : 'Осталось ' + row.qty,
    })),
  });

  const noSalesRows = db.prepare(SILENT_POINTS_PREVIEW_SQL).all();
  addIssue(issues, {
    key: 'silent_points', severity: 'warning', icon: '📉', title: 'Точки без продаж',
    count: Number(noSalesRows[0]?.total_count || 0),
    summary: 'Нет оплаченных заказов более 7 дней',
    section: 'points', action_label: 'Открыть точки',
    details: noSalesRows.map((row) => ({
      title: row.name,
      meta: row.addr,
      badge: row.last_sale ? 'Последняя: ' + row.last_sale.slice(0, 10) : 'Продаж ещё не было',
    })),
  });

  const setupRows = getAllPointLaunchSummaries(true).filter((row) => !row.ready);
  addIssue(issues, {
    key: 'point_setup', severity: 'warning', icon: '🧩', title: 'Не завершён запуск точек',
    count: setupRows.length,
    summary: 'Есть незакрытые обязательные пункты чек-листа открытия',
    section: 'points', action_label: 'Открыть чек-листы',
    details: setupRows.slice(0, 5).map((row) => ({
      title: row.point_name,
      meta: row.addr,
      badge: row.percent + '% · осталось ' + row.remaining,
    })),
  });

  const taskRows = db.prepare(`
    SELECT t.id, t.title, t.status, t.priority, t.due_date, a.full_name AS assignee_name,
           CASE WHEN t.due_date IS NOT NULL AND t.due_date < date('now') THEN 1 ELSE 0 END AS overdue,
           COUNT(*) OVER() AS total_count,
           SUM(CASE WHEN t.due_date IS NOT NULL AND t.due_date < date('now') THEN 1 ELSE 0 END) OVER() AS overdue_count
    FROM meeting_tasks t
    LEFT JOIN task_assignees a ON a.id = t.assignee_id
    WHERE t.status NOT IN ('done', 'cancelled')
      AND (t.status = 'blocked' OR t.assignee_id IS NULL
           OR (t.due_date IS NOT NULL AND t.due_date < date('now')))
    ORDER BY overdue DESC, CASE t.status WHEN 'blocked' THEN 0 ELSE 1 END,
             CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, t.due_date
    LIMIT 5
  `).all();
  const taskCount = Number(taskRows[0]?.total_count || 0);
  const overdueCount = Number(taskRows[0]?.overdue_count || 0);
  addIssue(issues, {
    key: 'tasks', severity: overdueCount ? 'critical' : 'warning', icon: '✅',
    title: 'Поручения требуют решения', count: taskCount,
    summary: 'Просрочено: ' + overdueCount + ' · без ответственного или заблокировано: ' + (taskCount - overdueCount),
    section: 'tasks', action_label: 'Открыть поручения',
    details: taskRows.map((row) => ({
      title: row.title,
      meta: row.assignee_name || 'Ответственный не назначен',
      badge: row.overdue ? 'Просрочено: ' + row.due_date : (row.status === 'blocked' ? 'Заблокировано' : 'Без ответственного'),
    })),
  });

  const movementRows = db.prepare(`
    SELECT sm.id, sm.reported_at, p.name AS point_name, m.full_name AS manager_name,
           (SELECT COALESCE(SUM(qty), 0) FROM stock_movement_items WHERE movement_id = sm.id) AS total_qty,
           COUNT(*) OVER() AS total_count
    FROM stock_movements sm
    JOIN points p ON p.id = sm.point_id
    JOIN managers m ON m.id = sm.manager_id
    WHERE sm.status = 'pending'
    ORDER BY sm.reported_at
    LIMIT 5
  `).all();
  addIssue(issues, {
    key: 'movements', severity: 'warning', icon: '🚚', title: 'Перемещения на согласовании',
    count: Number(movementRows[0]?.total_count || 0),
    summary: 'Остатки изменятся только после подтверждения администратора',
    section: 'restock', action_label: 'Проверить перемещения',
    details: movementRows.map((row) => ({
      title: row.point_name + ' · ' + row.total_qty + ' шт.',
      meta: row.manager_name,
      badge: row.reported_at.slice(0, 16),
    })),
  });

  // Те же формулы, что в реестрах выплат, но агрегированные запросы вместо
  // отдельного запроса на каждого человека. Это принципиально для сети из
  // сотен и тысяч точек: время открытия дашборда не растёт линейно с людьми.
  const payoutDetails = [];
  let payoutAmount = 0;
  const partnerAccruals = db.prepare(`
    SELECT p.id, p.full_name, COUNT(o.id) AS orders_count,
           CAST(SUM(ROUND(o.total * COALESCE(o.commission_rate, p.commission_rate, 0))) AS INTEGER) AS amount
    FROM partners p
    JOIN orders o ON o.partner_id = p.id AND o.status = 'paid'
    LEFT JOIN partner_payout_items pi ON pi.order_id = o.id
    WHERE p.active = 1 AND pi.id IS NULL
    GROUP BY p.id HAVING amount > 0
  `).all();
  partnerAccruals.forEach((row) => {
    payoutAmount += money(row.amount);
    payoutDetails.push({ title: row.full_name, meta: 'Грумер · ' + row.orders_count + ' заказ(ов)', amount: money(row.amount), section: 'partners' });
  });

  const ownerAccruals = db.prepare(`
    SELECT so.id, so.full_name, COUNT(o.id) AS orders_count,
           CAST(SUM(ROUND(o.total * COALESCE(so.commission_rate, 0))) AS INTEGER) AS amount
    FROM salon_owners so
    JOIN orders o ON o.point_id = so.point_id AND o.status = 'paid'
    LEFT JOIN owner_payout_items pi ON pi.order_id = o.id
    WHERE so.active = 1 AND pi.id IS NULL
    GROUP BY so.id HAVING amount > 0
  `).all();
  ownerAccruals.forEach((row) => {
    payoutAmount += money(row.amount);
    payoutDetails.push({ title: row.full_name, meta: 'Владелец · ' + row.orders_count + ' заказ(ов)', amount: money(row.amount), section: 'owners' });
  });

  const managerAccruals = db.prepare(MANAGER_ACCRUALS_SQL).all();
  managerAccruals.forEach((row) => {
    payoutAmount += money(row.amount);
    payoutDetails.push({ title: row.full_name, meta: 'Менеджер · 7% · ' + row.orders_count + ' заказ(ов)', amount: money(row.amount), section: 'managers' });
  });
  const launchBonuses = db.prepare(`
    SELECT m.full_name, mp.point_name, COALESCE(mp.bonus_manager_amount, 2000) AS amount
    FROM manager_points mp JOIN managers m ON m.id = mp.manager_id
    LEFT JOIN manager_launch_bonus_payouts bp ON bp.manager_point_id = mp.id
    WHERE mp.bonus_paid = 1 AND bp.id IS NULL
  `).all();
  launchBonuses.forEach((row) => {
    payoutAmount += money(row.amount);
    payoutDetails.push({ title: row.full_name, meta: 'Бонус запуска · ' + row.point_name, amount: money(row.amount), section: 'managers' });
  });
  payoutDetails.sort((a, b) => b.amount - a.amount);
  addIssue(issues, {
    key: 'payouts', severity: 'info', icon: '₽', title: 'Начислено к выплате',
    count: payoutDetails.length,
    summary: payoutAmount.toLocaleString('ru-RU') + ' ₽ по всем ролям',
    section: 'partners', action_label: 'Открыть выплаты',
    details: payoutDetails.slice(0, 5).map((row) => ({
      title: row.title,
      meta: row.meta,
      badge: row.amount.toLocaleString('ru-RU') + ' ₽',
      section: row.section,
    })),
  });

  const notificationRows = db.prepare(`
    SELECT source,channel,error,created_at,COUNT(*) OVER() AS total_count FROM (
    SELECT 'Оплата' AS source, 'Telegram' AS channel, error, created_at
    FROM unpaid_order_alert_log WHERE status = 'failed' AND created_at >= datetime('now', '-7 days')
    UNION ALL
    SELECT 'Выплата', channel, error, created_at
    FROM payout_notification_log WHERE status = 'failed' AND created_at >= datetime('now', '-7 days')
    UNION ALL
    SELECT 'Напоминание о выплате', channel, error, created_at
    FROM payout_reminder_log WHERE status = 'failed' AND created_at >= datetime('now', '-7 days')
    UNION ALL
    SELECT 'Поручение', channel, error, created_at
    FROM task_reminder_log WHERE status = 'failed' AND created_at >= datetime('now', '-7 days')
    ) failures ORDER BY created_at DESC LIMIT 5
  `).all();
  addIssue(issues, {
    key: 'notifications', severity: 'warning', icon: '🔔', title: 'Ошибки уведомлений',
    count: Number(notificationRows[0]?.total_count || 0),
    summary: 'Не доставлены сообщения Telegram или MAX за 7 дней',
    section: 'tasks', action_label: 'Проверить подключения',
    details: notificationRows.map((row) => ({
      title: row.source + ' · ' + String(row.channel).toUpperCase(),
      meta: row.error || 'Причина не указана',
      badge: row.created_at.slice(0, 16),
    })),
  });

  const priority = { critical: 0, warning: 1, info: 2 };
  issues.sort((a, b) => priority[a.severity] - priority[b.severity] || b.count - a.count);
  const summary = { critical: 0, warning: 0, info: 0, total: 0 };
  issues.forEach((issue) => {
    summary[issue.severity] += issue.count;
    summary.total += issue.count;
  });
  return { generated_at: new Date().toISOString(), summary, issues };
}

function getCachedOperationsCenter() {
  return operationsCache.get('operations-center', buildOperationsCenter);
}
function registerOperationsRoutes(router) {
  router.get('/api/operations-center', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    sendJson(res, 200, trackSync('operations_center_build', getCachedOperationsCenter));
  });
}

module.exports = { buildOperationsCenter, getCachedOperationsCenter,
  registerOperationsRoutes, SILENT_POINTS_SQL, STOCK_ALERTS_SQL,
  SILENT_POINTS_PREVIEW_SQL, STOCK_ALERTS_PREVIEW_SQL, MANAGER_ACCRUALS_SQL };
