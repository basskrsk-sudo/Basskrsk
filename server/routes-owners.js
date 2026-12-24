// routes-owners.js — владельцы салонов: создание аккаунтов (админ) и
// дашборд статистики по своей точке (сам владелец). Один владелец видит
// одну точку целиком — общую выручку, разбивку по каждому грумеру на ней
// и по менеджеру, который её курирует.
'use strict';

const db = require('./db');
const referralProgram = require('./referral-program');
const { validateOwnerGroomer } = require('./auto-groomer');
const crypto = require('node:crypto');
const { hashPassword } = require('./auth');
const { parsePayoutMethod } = require('./payout-methods');
const { sendJson } = require('./http-utils');
const { requireAuth, requireActiveAdmin } = require('./routes-auth');
const { sendTelegram } = require('./telegram');
const { logManagerAction } = require('./audit-log');
const { readOwnersRegistry } = require('./owners-registry-summary');
const { trackSync } = require('./runtime-diagnostics');
const { loadOwnerDashboardSales } = require('./owner-dashboard-aggregate');
const { normalizeProfile, isLoginAvailable, logProfileCorrection, ProfileCorrectionError } = require('./profile-corrections');
const {
  createOwnerPayout,
  listAllOwnerPayouts,
  listOwnerPayouts,
} = require('./owner-payouts');
const {
  previewOwnerPayout,
  sendOwnerPayoutNotification,
} = require('./payout-reminders');

function safeOwner(o) {
  const { password_hash, telegram_chat_id, max_chat_id, phone_last10, ...rest } = o;
  return { ...rest, telegram_connected: !!telegram_chat_id, max_connected: !!max_chat_id };
}

function registerOwnerRoutes(router) {
  // POST /api/salon-owners — админ создаёт аккаунт владельца, сразу
  // привязывая к точке.
  router.post('/api/salon-owners', async (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager'])(req, res, ctx);
    if (!payload) return;
    if (payload.role === 'admin' && !requireActiveAdmin(req, res, ctx)) return;
    const { full_name, phone, login, password, point_id, groomer_partner_id, payout_method } = ctx.body || {};
    if (!full_name || !phone || !login || !password) {
      return sendJson(res, 400, { error: 'Заполните ФИО, телефон, логин и пароль' });
    }
    let payoutMethod;
    try { payoutMethod = parsePayoutMethod(payout_method); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    // Менеджер может регистрировать владельца только на СВОЮ точку — админ,
    // как и раньше, может указать любую точку или вовсе оставить пустой.
    if (payload.role === 'manager') {
      const activeManager = db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(payload.id);
      if (!activeManager) return sendJson(res, 401, { error: 'Учётная запись менеджера отключена' });
      if (!point_id) return sendJson(res, 400, { error: 'Выберите точку' });
      const point = db.prepare('SELECT id, manager_id FROM points WHERE id = ? AND active = 1 AND COALESCE(is_hub, 0) = 0').get(point_id);
      if (!point) return sendJson(res, 400, { error: 'Точка с таким id не найдена' });
      if (point.manager_id !== payload.id) {
        return sendJson(res, 403, { error: 'Эта точка не закреплена за вами' });
      }
    } else if (point_id) {
      const point = db.prepare('SELECT id FROM points WHERE id = ? AND active = 1 AND COALESCE(is_hub, 0) = 0').get(point_id);
      if (!point) return sendJson(res, 400, { error: 'Точка с таким id не найдена' });
    }
    if (point_id) {
      const existingOwner = db.prepare('SELECT id FROM salon_owners WHERE point_id = ?').get(point_id);
      if (existingOwner) return sendJson(res, 409, { error: 'На эту точку уже зарегистрирован владелец' });
    }
    const existingLogin = db.prepare('SELECT id FROM salon_owners WHERE login = ?').get(login);
    if (existingLogin) return sendJson(res, 409, { error: 'Такой логин уже занят' });

    const groomerLink = validateOwnerGroomer(point_id, groomer_partner_id);
    if (!groomerLink.valid) return sendJson(res, 400, { error: groomerLink.error });
    // Manager linking an owner to a groomer must not accidentally connect
    // somebody else's profile on the same salon. Such a link affects
    // automatic checkout attribution and the combined Telegram cabinet.
    if (groomerLink.id) {
      const groomer = db.prepare('SELECT phone FROM partners WHERE id = ? AND point_id = ? AND active = 1')
        .get(groomerLink.id, point_id);
      const digits = value => String(value || '').replace(/\D/g, '').slice(-10);
      if (!groomer || digits(phone).length !== 10 || digits(phone) !== digits(groomer.phone)) {
        return sendJson(res, 400, { error: 'Владелец и выбранный грумер должны иметь одинаковый номер телефона' });
      }
    }
    const info = db.prepare(`
      INSERT INTO salon_owners (login, password_hash, full_name, phone, point_id, groomer_partner_id, payout_method, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `).run(login, hashPassword(password), full_name, phone, point_id || null, groomerLink.id, payoutMethod);
    // Реферальный код присваивается сразу после вставки — включает
    // собственный id владельца, поэтому не может быть частью самого INSERT.
    const ownerCode = 'OWN-' + String(info.lastInsertRowid).padStart(3, '0');
    db.prepare('UPDATE salon_owners SET owner_code = ? WHERE id = ?').run(ownerCode, info.lastInsertRowid);

    const pointRow = point_id ? db.prepare('SELECT name FROM points WHERE id = ?').get(point_id) : null;
    const creatorLine = payload.role === 'manager'
      ? '👤 Создал менеджер: ' + payload.login
      : '👤 Создал администратор: ' + payload.login;
    await sendTelegram([
      '🏠 <b>Новый владелец салона</b>',
      '',
      '👤 ' + full_name + ' (' + ownerCode + ')',
      '📞 ' + phone,
      '🔑 Логин: ' + login,
      '📍 Точка: ' + (pointRow ? pointRow.name : 'не привязана'),
      creatorLine,
      '🕐 ' + new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Krasnoyarsk' }),
    ].join('\n'));

    if (payload.role === 'manager') {
      logManagerAction(payload.id, 'Регистрация владельца салона', {
        type: 'salon_owner', id: info.lastInsertRowid, name: full_name,
        details: 'Точка: ' + (pointRow ? pointRow.name : point_id),
      });
    }

    sendJson(res, 201, { ok: true, id: info.lastInsertRowid, owner_code: ownerCode });
  });

  // GET /api/salon-owners — список для админки
  router.get('/api/salon-owners', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    // Single aggregated, read-only query: no one-SQL-query-per-owner and
    // no materialized unpaid order history in the Node.js HTTP loop.
    const owners = readOwnersRegistry(db).map(safeOwner);
    sendJson(res, 200, { owners });
  });

  // Реестр всех выплат владельцам для административного кабинета.
  router.get('/api/owner-payouts', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(500, parseInt(ctx.query.limit, 10) || 100));
    sendJson(res, 200, { payouts: listAllOwnerPayouts(limit) });
  });

  router.get('/api/salon-owners/:id/payout-preview', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try{require('./partner-deposit-ledger').assertNoOutstandingAdvance(db,'owner',Number(ctx.params.id));}
    catch(error){if(error.code==='DEPOSIT_SETTLEMENT_REQUIRED')return sendJson(res,409,{code:error.code,error:error.message});throw error;}
    const preview = previewOwnerPayout(Number(ctx.params.id));
    if (!preview) return sendJson(res, 404, { error: 'Владелец салона не найден' });
    if (preview.amount <= 0 || preview.orders_count <= 0) {
      return sendJson(res, 409, { error: 'У владельца сейчас нет невыплаченного вознаграждения' });
    }
    sendJson(res, 200, { preview });
  });

  // Администратор подтверждает фактическую выплату владельцу. Запись выплаты
  // и привязка всех вошедших в неё заказов выполняются одной транзакцией.
  router.post('/api/salon-owners/:id/payouts', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try {
      const ownerId = Number(ctx.params.id);
      const preview = previewOwnerPayout(ownerId);
      if (!preview) return sendJson(res, 404, { error: 'Владелец салона не найден' });
      const expectedAmount = Number(ctx.body && ctx.body.expected_amount);
      const expectedOrders = Number(ctx.body && ctx.body.expected_orders_count);
      const expectedMessage = String((ctx.body && ctx.body.expected_message) || '');
      if (
        preview.amount !== expectedAmount ||
        preview.orders_count !== expectedOrders ||
        preview.message !== expectedMessage
      ) {
        return sendJson(res, 409, {
          code: 'PAYOUT_CHANGED',
          error: 'Данные выплаты изменились. Проверьте обновлённое сообщение и подтвердите ещё раз.',
          preview,
        });
      }
      const payout = createOwnerPayout(ownerId, payload,{payout_method:ctx.body?.payout_method});
      let deliveries;
      try {
        deliveries = await sendOwnerPayoutNotification(ownerId, payout, expectedMessage);
      } catch (notificationError) {
        console.error('[owner-payout] Выплата записана, но уведомление не обработано:', notificationError);
        deliveries = [{ channel: 'system', ok: false, error: 'Не удалось обработать отправку уведомлений' }];
      }
      sendJson(res, 201, { ok: true, payout, deliveries });
    } catch (error) {
      if (error.statusCode===400&&error.publicMessage) return sendJson(res,400,{error:error.message});
      if (error.code === 'OWNER_NOT_FOUND') return sendJson(res, 404, { error: error.message });
      if (error.code === 'DEPOSIT_SETTLEMENT_REQUIRED') return sendJson(res, 409, { code:error.code,error:error.message });
      if (error.code === 'NOTHING_TO_PAY') return sendJson(res, 409, { error: error.message });
      console.error('[owner-payout] Не удалось зафиксировать выплату:', error);
      sendJson(res, 500, { error: 'Не удалось зафиксировать выплату владельцу' });
    }
  });

  // PUT /api/salon-owners/:id — активировать/деактивировать, поменять
  // данные или переназначить точку
  router.put('/api/salon-owners/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM salon_owners WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Владелец не найден' });
    const patch = ctx.body || {};
    const { active, point_id, groomer_partner_id } = patch;
    let profile;
    try { profile = normalizeProfile(existing, patch); }
    catch (error) {
      if (error instanceof ProfileCorrectionError) return sendJson(res, 400, { error: error.message });
      throw error;
    }
    if (!isLoginAvailable(db, 'salon_owners', profile.values.login, existing.id)) {
      return sendJson(res, 409, { error: 'Такой логин владельца уже занят' });
    }

    let targetPointId = existing.point_id;
    if (point_id !== undefined) {
      if (point_id !== null && typeof point_id !== 'string') {
        return sendJson(res, 400, { error: 'Неверный идентификатор точки' });
      }
      targetPointId = String(point_id || '').trim() || null;
      if (targetPointId) {
        const point = db.prepare('SELECT id, is_hub FROM points WHERE id = ?').get(targetPointId);
        if (!point) return sendJson(res, 400, { error: 'Точка с таким id не найдена' });
        if (Number(point.is_hub) !== 0 && String(targetPointId) !== String(existing.point_id || '')) {
          return sendJson(res, 400, { error: 'Нельзя назначить владельца на старую демонстрационную запись' });
        }
      }
    }

    const pointChanged = String(targetPointId || '') !== String(existing.point_id || '');
    if (pointChanged && targetPointId) {
      const occupied = db.prepare('SELECT id FROM salon_owners WHERE point_id = ? AND id != ? LIMIT 1')
        .get(targetPointId, existing.id);
      if (occupied) return sendJson(res, 409, { error: 'На этой точке уже есть владелец' });
    }

    // Перенос на другую точку не сохраняет привязку к чужому грумеру.
    const targetGroomerId = groomer_partner_id !== undefined
      ? groomer_partner_id : (pointChanged ? null : existing.groomer_partner_id);
    const groomerLink = groomer_partner_id !== undefined || pointChanged
      ? validateOwnerGroomer(targetPointId, targetGroomerId)
      : { valid: true, id: existing.groomer_partner_id ?? null };
    if (!groomerLink.valid) return sendJson(res, 400, { error: groomerLink.error });

    let transactionOpen = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      db.prepare(
        'UPDATE salon_owners SET active=?, full_name=?, phone=?, login=?, point_id=?, ' +
        'groomer_partner_id=?, legal_form=?, inn=?, bank_details=?, payout_method=?, telegram_chat_id=?, max_chat_id=? WHERE id=?'
      ).run(
        active !== undefined ? (active ? 1 : 0) : existing.active,
        profile.values.full_name, profile.values.phone, profile.values.login,
        targetPointId, groomerLink.id,
        profile.values.legal_form, profile.values.inn, profile.values.bank_details, profile.values.payout_method,
        profile.phoneChanged ? null : existing.telegram_chat_id,
        profile.phoneChanged ? null : existing.max_chat_id,
        existing.id
      );
      const updated = {
        ...existing, ...profile.values, point_id: targetPointId,
        groomer_partner_id: groomerLink.id,
      };
      logProfileCorrection(db, payload, 'owner', existing, updated);
      db.exec('COMMIT');
      transactionOpen = false;
      sendJson(res, 200, { ok: true, telegram_reconnect_required: profile.phoneChanged });
    } catch (error) {
      if (transactionOpen) {
        try { db.exec('ROLLBACK'); } catch (_) {}
      }
      console.error('[admin] Correction of salon owner failed:', error);
      sendJson(res, 500, { error: 'Не удалось сохранить исправления владельца' });
    }
  });

  // POST /api/salon-owners/:id/reset-password — админ сбрасывает пароль
  router.post('/api/salon-owners/:id/reset-password', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT id FROM salon_owners WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Владелец не найден' });
    const newPassword = crypto.randomBytes(6).toString('hex');
    db.prepare('UPDATE salon_owners SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), ctx.params.id);
    sendJson(res, 200, { ok: true, new_password: newPassword });
  });

  require('./payout-mode-preferences').registerPayoutModeRoutes(router,'owner',{db,requireAuth,sendJson});

  // PUT /api/owner/me/payout-method — only authenticated owner updates their own channel.
  router.put('/api/owner/me/payout-method', (req, res, ctx) => {
    const payload = requireAuth(['owner'])(req, res, ctx);
    if (!payload) return;
    if (!db.prepare('SELECT id FROM salon_owners WHERE id = ? AND active = 1').get(payload.id)) {
      return sendJson(res, 404, { error: 'Владелец не найден' });
    }
    let method;
    try { method = parsePayoutMethod(ctx.body?.payout_method, { required: true }); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    db.prepare('UPDATE salon_owners SET payout_method = ? WHERE id = ?').run(method, payload.id);
    sendJson(res, 200, { ok: true, payout_method: method });
  });

  // GET /api/owner/me — собственный кабинет
  router.get('/api/owner/me', (req, res, ctx) => {
    const payload = requireAuth(['owner'])(req, res, ctx);
    if (!payload) return;
    const owner = db.prepare('SELECT * FROM salon_owners WHERE id = ?').get(payload.id);
    if (!owner) return sendJson(res, 404, { error: 'Не найдено' });
    sendJson(res, 200, { owner: { ...safeOwner(owner),
      payout_preference:require('./payout-mode-preferences').state(db,'owner',owner.id,Number(owner.active)===1),
      referrals:referralProgram.referralSummary('owner',owner.id) } });
  });

  // GET /api/owner/dashboard — вся статистика по точке владельца: общая
  // выручка, разбивка по каждому грумеру, разбивка по менеджеру.
  router.get('/api/owner/dashboard', (req, res, ctx) => {
    const payload = requireAuth(['owner'])(req, res, ctx);
    if (!payload) return;
    const owner = db.prepare('SELECT * FROM salon_owners WHERE id = ?').get(payload.id);
    if (!owner) return sendJson(res, 404, { error: 'Не найдено' });
    if (!owner.point_id) return sendJson(res, 200, { noPoint: true, message: 'Вам ещё не назначена точка — обратитесь к администратору «ХвостМаркет».' });

    const point = db.prepare('SELECT * FROM points WHERE id = ? AND active = 1').get(owner.point_id);
    if (!point) return sendJson(res, 200, { noPoint: true, message: 'Назначенная вам точка удалена или отключена — обратитесь к администратору.' });

    // The original dashboard materialized every historical paid order, then
    // scanned it once per groomer. Four indexed/aggregated reads now return
    // only totals, one row per groomer, and the last 20 orders. Live stock,
    // payout transactions and payment callbacks are unaffected.
    const now = new Date();
    const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1))
      .toISOString().slice(0,19).replace('T',' ');
    const analytics = trackSync('owner_dashboard_aggregate',() =>
      loadOwnerDashboardSales(db,owner.point_id,owner.id,monthStartIso));
    const {totals,groomers,unassigned_orders_count,recent_orders,unpaid} = analytics;

    const ownerEarnings = {
      tier_percent: Math.round(owner.commission_rate * 100),
      total: Math.round(totals.revenue * owner.commission_rate),
      this_month: Math.round(totals.this_month_revenue * owner.commission_rate),
      unpaid: unpaid.amount,
      manual_bonus_unpaid: require('./manual-bonuses').manualPendingTotal(db,'owner',owner.id),
      unpaid_orders_count: unpaid.orders_count,
    };

    // Менеджер, курирующий эту точку (если назначен)
    // Resolve the CURRENT assigned active manager from points.manager_id.
    // manager_points also contains historical referral rows; an unchecked JOIN
    // could show a former/other manager in the owner's private salon dashboard.
    const mgrPoint = db.prepare(`
      SELECT m.full_name, m.phone, COALESCE(mp.commission_rate, 0.07) AS commission_rate
      FROM points p
      JOIN managers m ON m.id = p.manager_id AND m.active = 1
      LEFT JOIN manager_points mp ON mp.id = (
        SELECT mp2.id FROM manager_points mp2
        WHERE mp2.point_id = p.id AND mp2.manager_id = m.id AND mp2.active = 1
        ORDER BY mp2.id DESC LIMIT 1
      )
      WHERE p.id = ? AND p.active = 1
    `).get(owner.point_id);
    const manager = mgrPoint ? {
      full_name: mgrPoint.full_name,
      phone: mgrPoint.phone,
      tier_percent: Math.round(mgrPoint.commission_rate * 100),
      commission_earned: Math.round(totals.revenue * mgrPoint.commission_rate),
    } : null;

    // Реферальные бонусы — сколько владелец заработал, приведя новых грумеров
    // по своему промокоду (аналогично реферальной программе у грумеров).
    const referralRows = db.prepare(`
      SELECT mp.point_name, mp.referred_owner_amount, mp.bonus_paid
      FROM manager_points mp
      WHERE mp.referred_owner_id = ? AND mp.referred_owner_amount > 0
    `).all(owner.id);
    const referralTotal = referralRows.reduce((s, r) => s + (r.referred_owner_amount || 0), 0);

    sendJson(res, 200, {
      point: { id: point.id, name: point.name, addr: point.addr, city_id: point.city_id },
      owner_code: owner.owner_code,
      referrals:referralProgram.referralSummary('owner',owner.id),
      totals,
      owner_earnings: ownerEarnings,
      payouts: listOwnerPayouts(owner.id, 100),
      groomers,
      unassigned_orders_count,
      manager,
      recent_orders,
      referral_bonuses: { rows: referralRows, total: referralTotal },
    });
  });

  // DELETE /api/salon-owners/:id — админ удаляет владельца безвозвратно.
  // Если он уже приводил партнёров по своему промокоду и им УЖЕ выплачен
  // реферальный бонус — удаление запрещено (та же логика, что и у менеджера),
  // иначе просто отвязываем ссылку на владельца у таких партнёров и удаляем.
  router.delete('/api/salon-owners/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const id = ctx.params.id;
    const existing = db.prepare('SELECT id FROM salon_owners WHERE id = ?').get(id);
    if (!existing) return sendJson(res, 404, { error: 'Владелец не найден' });

    if(require('./manual-bonuses').hasManualBonusHistory(db,'owner',Number(id)))return sendJson(res,409,{error:'Есть история ручных начислений. Деактивируйте владельца вместо удаления.'});
    const paidReferrals = db.prepare('SELECT COUNT(*) AS c FROM manager_points WHERE referred_owner_id = ? AND bonus_paid = 1').get(id).c;
    if (paidReferrals > 0) {
      return sendJson(res, 400, {
        error: 'Владельцу уже выплачено ' + paidReferrals + ' реферальных бонус(ов) — удаление скроет эту историю. Деактивируйте вместо удаления.',
      });
    }

    db.prepare('UPDATE partners SET referred_by_owner_id = NULL WHERE referred_by_owner_id = ?').run(id);
    db.prepare('DELETE FROM salon_owners WHERE id = ?').run(id);
    sendJson(res, 200, { ok: true });
  });
}

module.exports = { registerOwnerRoutes };
