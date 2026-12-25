// routes-managers.js — управление менеджерами и их привязанными точками.
'use strict';

const db = require('./db');
const {readManagerRegistryDetails}=require('./manager-registry-data');
const crypto = require('node:crypto');
const { hashPassword } = require('./auth');
const { sendJson } = require('./http-utils');
const { requireAuth, requireActiveAdmin } = require('./routes-auth');
const { sendTelegram } = require('./telegram');
const { logManagerAction } = require('./audit-log');
const { listManagerPartnerPayouts } = require('./partner-payouts');
const {readStaffOrderItems}=require('./staff-order-items');
const {readUnpaidSummaries}=require('./payout-read-batches');
const {normalizeRussianPhone}=require('./miniapp-phone-identity');

function mobilePhone(raw) {
  const phone=normalizeRussianPhone(raw);
  return phone && /^79\d{9}$/.test(phone) ? phone : null;
}
function managerPhoneError(message,statusCode=400) {
  return Object.assign(new Error(message),{statusCode});
}
function otherManagerPhone(phone,id,includePrimary) {
  if(!phone)return false;
  return db.prepare('SELECT phone,max_phone FROM managers WHERE id<>? AND archived_at IS NULL AND (max_phone=? OR phone_last10=?)')
    .all(id??0,phone,phone.slice(-10)).some(row=>
      row.max_phone===phone || (includePrimary && mobilePhone(row.phone)===phone));
}
function managerPhonePlan(existing,primary,input,active) {
  let maxPhone=existing?.max_phone??null;
  if(input!==undefined){
    if(input===null || (typeof input==='string' && !input.trim()))maxPhone=null;
    else {
      if(typeof input!=='string' || input.length>40 || !/^[+0-9\s().-]+$/u.test(input) || !mobilePhone(input))
        throw managerPhoneError('Укажите корректный российский мобильный номер MAX');
      maxPhone=mobilePhone(input);
    }
  }
  const main=mobilePhone(primary),oldMain=mobilePhone(existing?.phone);
  const oldMax=existing?.max_phone??null;
  const enabling=!!existing && !Number(existing.active) && !!active;
  // Do not change legacy same-primary behavior. But never allow a new
  // primary number to overlap another manager's reserved MAX number.
  if((!existing||main!==oldMain||enabling) && otherManagerPhone(main,existing?.id,false))
    throw managerPhoneError('Этот номер уже используется другим менеджером для MAX',409);
  if(maxPhone && (!existing||maxPhone!==oldMax||enabling) &&
      otherManagerPhone(maxPhone,existing?.id,true))
    throw managerPhoneError('Этот номер уже указан у другого менеджера',409);
  // Clearing an override must not introduce an ambiguous effective MAX login.
  if(existing && oldMax && !maxPhone && otherManagerPhone(main,existing.id,true))
    throw managerPhoneError('Основной номер совпадает с номером другого менеджера. Укажите отдельный номер MAX.',409);
  return maxPhone;
}
const {
  createManagerCommissionPayout,
  createManagerLaunchBonusPayout,
  getManagerUnpaidSummary,
  getManagerPeriodAccrual,
  listManagerPayouts,
} = require('./manager-payouts');
const {
  previewManagerCommissionPayout,
  previewManagerLaunchBonusPayout,
  sendManagerPayoutNotification,
} = require('./payout-reminders');

function nextMgrCode() {
  const row = db.prepare("SELECT mgr_code FROM managers ORDER BY id DESC LIMIT 1").get();
  const year = new Date().getFullYear();
  const lastNum = row ? parseInt(row.mgr_code.split('-').pop(), 10) : 0;
  return `MGR-${year}-` + String(lastNum + 1).padStart(3, '0');
}

function safeMgr(a) {
  const { password_hash, telegram_chat_id, max_chat_id, phone_last10, max_manager_auth_version, manager_auth_version, ...rest } = a;
  return { ...rest, telegram_connected: !!telegram_chat_id, max_connected: !!max_chat_id };
}

// New assignments have no sales commission. Historical rates remain stored.
const MANAGER_COMMISSION_RATE = 0;

function computeManagerCommissionRate() {
  return MANAGER_COMMISSION_RATE;
}

// Canonical CURRENT manager network for Telegram Mini App. manager_points is a
// historical/referral/payout ledger and may contain entries without a live
// point_id (or for points deleted/renamed/reassigned by an administrator).
// Never use its row count or handwritten point_name as the operational network.
function listCurrentManagerPoints(managerId, database = db) {
  return database.prepare(`
    SELECT p.id AS point_id, p.name AS point_name, p.addr AS point_addr,
           p.addr AS address, p.icon AS actual_point_icon,
           p.city_id AS actual_point_city_id,
           p.first_purchase_promo_code AS salon_first_purchase_promo_code,
           COALESCE((SELECT SUM(o.total)
             FROM orders o
             WHERE o.point_id = p.id AND o.status = 'paid'
               AND COALESCE(o.refund_status, '') <> 'refunded'), 0) AS live_revenue
    FROM points p
    WHERE p.manager_id = ? AND p.active = 1 AND COALESCE(p.is_hub, 0) = 0
    ORDER BY p.name COLLATE NOCASE, p.id
  `).all(managerId).map(row => ({ ...row, revenue: row.live_revenue }));
}

function mgrWithPoints(a, commission = getManagerUnpaidSummary(a.id),
    details = readManagerRegistryDetails(db,[Number(a.id)]).get(Number(a.id))) {
  return {
    ...safeMgr(a),...details,
    commission_unpaid:commission.amount,
    commission_unpaid_orders:commission.orders_count,
  };
}

function registerManagerRoutes(router) {
  // POST /api/managers — админ создаёт нового менеджера (по договорённости, не самостоятельная регистрация)
  router.post('/api/managers', async (req, res, ctx) => {
    const payload = requireActiveAdmin(req, res, ctx);
    if (!payload) return;
    const { full_name, phone, max_phone, email, login, password, legal_form, inn, bank_details, city_id } = ctx.body || {};
    if (!full_name || !phone || !login || !password) {
      return sendJson(res, 400, { error: 'Заполните ФИО, телефон, логин и пароль' });
    }
    let maxPhone;
    try{maxPhone=managerPhonePlan(null,phone,max_phone,1);}
    catch(e){if(!e.statusCode)throw e;return sendJson(res,e.statusCode,{error:e.message});}
    const existingLogin = db.prepare('SELECT id FROM managers WHERE login = ?').get(login);
    if (existingLogin) return sendJson(res, 409, { error: 'Такой логин уже занят' });
    const cityId = city_id || 'krsk';
    if (!db.prepare('SELECT id FROM cities WHERE id = ?').get(cityId)) {
      return sendJson(res, 400, { error: 'Неизвестный город: ' + cityId });
    }

    const code = nextMgrCode();
    const info = db.prepare(`
      INSERT INTO managers (mgr_code, login, password_hash, full_name, phone, max_phone, email, legal_form, inn, bank_details, city_id, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(code, login, hashPassword(password), full_name, phone, maxPhone, email || null, legal_form || null, inn || null, bank_details || null, cityId);

    const cityRow = db.prepare('SELECT name FROM cities WHERE id = ?').get(cityId);
    await sendTelegram([
      '🌟 <b>Новый менеджер</b>',
      '',
      '👤 ' + full_name + ' (' + code + ')',
      '📞 ' + phone,
      '🔑 Логин: ' + login,
      '🏙 ' + (cityRow ? cityRow.name : cityId),
      '👤 Создал администратор: ' + payload.login,
      '🕐 ' + new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Krasnoyarsk' }),
    ].join('\n'));

    sendJson(res, 201, { ok: true, mgr_code: code, id: info.lastInsertRowid });
  });

  // GET /api/managers — список для админки, можно отфильтровать по городу (?city=krsk)
  router.get('/api/managers', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const cityFilter = ctx.query.city || null;
    // Assignment forms need names and identifiers, not sales or payout data.
    if(ctx.query.view==='options'){
      const rows=cityFilter
        ?db.prepare('SELECT id,full_name,mgr_code FROM managers WHERE archived_at IS NULL AND city_id=? ORDER BY id DESC').all(cityFilter)
        :db.prepare('SELECT id,full_name,mgr_code FROM managers WHERE archived_at IS NULL ORDER BY id DESC').all();
      return sendJson(res,200,{managers:rows});
    }
    const where=[],args=[];
    if(ctx.query.include_archived!=='1')where.push('archived_at IS NULL');
    if(cityFilter){where.push('city_id=?');args.push(cityFilter);}
    const rows=db.prepare('SELECT * FROM managers'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY id DESC').all(...args);
    const ids=rows.map(row=>Number(row.id));
    const unpaid=readUnpaidSummaries(db,'manager',ids);
    const details=readManagerRegistryDetails(db,ids);
    sendJson(res,200,{managers:rows.map(row=>mgrWithPoints(row,unpaid.get(Number(row.id)),details.get(Number(row.id))))});
  });

  // Единая история фактических выплат менеджерам: 7% и бонусы за запуск.
  router.get('/api/manager-payouts', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(500, parseInt(ctx.query.limit, 10) || 100));
    sendJson(res, 200, { payouts: listManagerPayouts(limit) });
  });

  router.get('/api/managers/:id/payout-preview', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const preview = previewManagerCommissionPayout(Number(ctx.params.id));
    if (!preview) return sendJson(res, 404, { error: 'Менеджер не найден' });
    if (preview.amount <= 0 || preview.orders_count <= 0) {
      return sendJson(res, 409, { error: 'У менеджера нет невыплаченного вознаграждения 7%' });
    }
    sendJson(res, 200, { preview });
  });

  router.post('/api/managers/:id/payouts', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try {
      const managerId = Number(ctx.params.id);
      const preview = previewManagerCommissionPayout(managerId);
      if (!preview) return sendJson(res, 404, { error: 'Менеджер не найден' });
      const expectedAmount = Number(ctx.body && ctx.body.expected_amount);
      const expectedOrders = Number(ctx.body && ctx.body.expected_orders_count);
      const expectedMessage = String((ctx.body && ctx.body.expected_message) || '');
      const sendNotifications = !(ctx.body && ctx.body.send_notifications === false);
      if (preview.amount !== expectedAmount || preview.orders_count !== expectedOrders || preview.message !== expectedMessage) {
        return sendJson(res, 409, {
          code: 'PAYOUT_CHANGED',
          error: 'Данные выплаты изменились. Проверьте обновлённое сообщение и подтвердите ещё раз.',
          preview,
        });
      }
      const payout = createManagerCommissionPayout(managerId, payload,{payout_method:ctx.body?.payout_method});
      let deliveries = [];
      if (sendNotifications) {
        try {
          deliveries = await sendManagerPayoutNotification(managerId, payout, expectedMessage, 'commission');
        } catch (error) {
          console.error('[manager-payout] Выплата записана, но уведомление не обработано:', error);
        }
      }
      sendJson(res, 201, { ok: true, payout, deliveries, notifications_skipped: !sendNotifications });
    } catch (error) {
      if (error.statusCode===400&&error.publicMessage) return sendJson(res,400,{error:error.message});
      if (error.code === 'MANAGER_NOT_FOUND') return sendJson(res, 404, { error: error.message });
      if (error.code === 'NOTHING_TO_PAY') return sendJson(res, 409, { error: error.message });
      console.error('[manager-payout] Не удалось зафиксировать выплату 7%:', error);
      sendJson(res, 500, { error: 'Не удалось зафиксировать выплату менеджеру' });
    }
  });

  router.get('/api/manager-points/:id/launch-bonus-payout-preview', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const preview = previewManagerLaunchBonusPayout(Number(ctx.params.id));
    if (!preview) return sendJson(res, 404, { error: 'Точка менеджера не найдена' });
    if (!preview.bonus_accrued) return sendJson(res, 409, { error: 'Бонус за запуск ещё не начислен' });
    if (preview.already_paid) return sendJson(res, 409, { error: 'Бонус за запуск уже выплачен' });
    sendJson(res, 200, { preview });
  });

  router.post('/api/manager-points/:id/launch-bonus-payouts', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try {
      const managerPointId = Number(ctx.params.id);
      const preview = previewManagerLaunchBonusPayout(managerPointId);
      if (!preview) return sendJson(res, 404, { error: 'Точка менеджера не найдена' });
      const expectedAmount = Number(ctx.body && ctx.body.expected_amount);
      const expectedMessage = String((ctx.body && ctx.body.expected_message) || '');
      const sendNotifications = !(ctx.body && ctx.body.send_notifications === false);
      if (preview.amount !== expectedAmount || preview.message !== expectedMessage || preview.already_paid || !preview.bonus_accrued) {
        return sendJson(res, 409, {
          code: 'PAYOUT_CHANGED',
          error: 'Данные выплаты изменились. Проверьте обновлённое сообщение и подтвердите ещё раз.',
          preview,
        });
      }
      const payout = createManagerLaunchBonusPayout(managerPointId, payload,{payout_method:ctx.body?.payout_method});
      let deliveries = [];
      if (sendNotifications) {
        try {
          deliveries = await sendManagerPayoutNotification(payout.manager_id, payout, expectedMessage, 'launch_bonus');
        } catch (error) {
          console.error('[manager-launch-bonus] Выплата записана, но уведомление не обработано:', error);
        }
      }
      sendJson(res, 201, { ok: true, payout, deliveries, notifications_skipped: !sendNotifications });
    } catch (error) {
      if (error.statusCode===400&&error.publicMessage) return sendJson(res,400,{error:error.message});
      if (error.code === 'POINT_NOT_FOUND') return sendJson(res, 404, { error: error.message });
      if (['NOT_ACCRUED', 'ALREADY_PAID'].includes(error.code)) return sendJson(res, 409, { error: error.message });
      console.error('[manager-launch-bonus] Не удалось зафиксировать выплату:', error);
      sendJson(res, 500, { error: 'Не удалось зафиксировать бонус за запуск' });
    }
  });

  // PUT /api/managers/:id — админ меняет активность/данные
  router.put('/api/managers/:id', (req, res, ctx) => {
    const payload = requireActiveAdmin(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM managers WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Менеджер не найден' });
    const patch=ctx.body||{};
    const restoring=patch.restore===true;
    if(existing.archived_at&&!restoring)return sendJson(res,409,{error:'Сначала восстановите менеджера из архива'});
    if(restoring&&!existing.archived_at)return sendJson(res,409,{error:'Менеджер уже в рабочем списке'});
    const nextActive=restoring?1:patch.active!==undefined?(patch.active?1:0):existing.active;
    const value=(key,optional=false)=>{
      if(!Object.hasOwn(patch,key))return existing[key]??null;
      const raw=patch[key];
      if(raw===null&&optional)return null;
      if(typeof raw!=='string')throw managerPhoneError('Неверный формат поля '+key);
      const clean=raw.trim();
      return optional?(clean||null):clean;
    };
    let next;
    try{
      next={full_name:value('full_name'),phone:value('phone'),login:value('login'),
        email:value('email',true),legal_form:value('legal_form',true),
        inn:value('inn',true),bank_details:value('bank_details',true),city_id:value('city_id')};
      if(!next.full_name||next.full_name.length>200)throw managerPhoneError('Укажите ФИО (до 200 символов)');
      if(next.phone!==existing.phone&&(!mobilePhone(next.phone)||next.phone.length>40||
         !/^[+0-9\s().-]+$/u.test(next.phone)))throw managerPhoneError('Укажите корректный российский мобильный номер');
      if(next.login!==existing.login&&!/^[\p{L}\p{N}._@-]{3,64}$/u.test(next.login))
        throw managerPhoneError('Логин: 3–64 символа, без пробелов');
      if(db.prepare('SELECT id FROM managers WHERE login=? AND id<>?').get(next.login,existing.id))
        throw managerPhoneError('Такой логин уже занят',409);
      if(next.email!==existing.email&&next.email&&(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.email)||next.email.length>254))
        throw managerPhoneError('Укажите корректный email');
      if(next.legal_form!==existing.legal_form&&next.legal_form&&!['npd','ip','ooo'].includes(next.legal_form))
        throw managerPhoneError('Неизвестная форма работы');
      if(next.inn!==existing.inn&&next.inn&&!/^(?:\d{10}|\d{12})$/.test(next.inn))
        throw managerPhoneError('ИНН должен содержать 10 или 12 цифр');
      if(next.bank_details!==existing.bank_details&&(next.bank_details||'').length>3000)
        throw managerPhoneError('Реквизиты не должны превышать 3000 символов');
      if(next.city_id!==existing.city_id&&!db.prepare('SELECT id FROM cities WHERE id=?').get(next.city_id))
        throw managerPhoneError('Выберите существующий город');
      if((restoring||mobilePhone(next.phone)!==mobilePhone(existing.phone))&&otherManagerPhone(mobilePhone(next.phone),existing.id,true))
        throw managerPhoneError('Основной номер уже указан у другого менеджера',409);
      next.max_phone=managerPhonePlan(existing,next.phone,patch.max_phone,nextActive);
    }catch(error){if(!error.statusCode)throw error;return sendJson(res,error.statusCode,{error:error.message});}
    db.prepare(`UPDATE managers SET active=?,archived_at=?,full_name=?,phone=?,max_phone=?,
      login=?,email=?,legal_form=?,inn=?,bank_details=?,city_id=? WHERE id=?`).run(
      nextActive,restoring?null:existing.archived_at,next.full_name,next.phone,next.max_phone,
      next.login,next.email,next.legal_form,next.inn,next.bank_details,next.city_id,existing.id);
    const changed=Object.keys(next).filter(key=>next[key]!==existing[key]);
    if(restoring||changed.length||nextActive!==existing.active)
      logManagerAction(existing.id,restoring?'Восстановление из архива администратором':'Корректировка данных администратором',
        {type:'manager',id:existing.id,name:next.full_name,details:JSON.stringify({admin_id:payload.id,fields:changed})});
    sendJson(res, 200, { ok: true });
  });

  // POST /api/managers/:id/reset-password — админ сбрасывает пароль менеджеру
  router.post('/api/managers/:id/reset-password', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT id FROM managers WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Менеджер не найден' });
    const newPassword = crypto.randomBytes(6).toString('hex');
    db.prepare('UPDATE managers SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), ctx.params.id);
    sendJson(res, 200, { ok: true, new_password: newPassword });
  });

  // POST /api/managers/:id/points — добавить привлечённую точку.
  // Если передан address — точка сразу заводится в общий справочник points
  // с полноценным складским учётом (нужно для еженедельных заявок на пополнение).
  router.post('/api/managers/:id/points', (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager'])(req, res, ctx);
    if (!payload) return;
    if (payload.role === 'manager' && String(payload.id) !== String(ctx.params.id)) {
      return sendJson(res, 403, { error: 'Можно добавлять точки только себе' });
    }
    const { point_name, point_type, address, icon } = ctx.body || {};
    if (!point_name || !point_type) return sendJson(res, 400, { error: 'Укажите point_name и point_type' });

    let pointId = null;
    if (address) {
      // This legacy route has no city input and creates points in the default
      // city (krsk). Prevent a repeated registration from making a second
      // point and therefore another welcome draft.
      const normalize=value=>String(value||'').normalize('NFKC').toLocaleLowerCase('ru-RU')
        .replace(/[.,;]+/g,' ').replace(/\s+/g,' ').trim();
      if(db.prepare("SELECT name,addr FROM points WHERE city_id='krsk'").all()
        .some(p=>normalize(p.name)===normalize(point_name)&&normalize(p.addr)===normalize(address)))
        return sendJson(res,409,{error:'Минимаркет с таким названием и адресом уже зарегистрирован.'});
      const { slugify } = require('./routes-warehouse');
      let base = slugify(point_name);
      let candidate = base, i = 1;
      while (db.prepare('SELECT id FROM points WHERE id = ?').get(candidate)) candidate = base + '-' + (++i);
      pointId = candidate;
      db.prepare('INSERT INTO points (id, name, addr, icon, manager_id) VALUES (?, ?, ?, ?, ?)')
        .run(pointId, point_name, address, icon || '📍', ctx.params.id);
      const products = db.prepare('SELECT id FROM products').all();
      for (const p of products) {
        const variants = db.prepare('SELECT id FROM product_variants WHERE product_id = ?').all(p.id);
        for (const v of variants) {
          db.prepare('INSERT OR IGNORE INTO stock (variant_id, point_id, qty) VALUES (?, ?, 0)').run(v.id, pointId);
        }
      }
    }

    const info = db.prepare(`
      INSERT INTO manager_points (manager_id, point_id, point_name, point_type, revenue, commission_rate, active, bonus_paid)
      VALUES (?, ?, ?, ?, 0, ?, 1, 0)
    `).run(ctx.params.id, pointId, point_name, point_type, computeManagerCommissionRate());
    // A manager-only lead without a real retail point is not a registration.
    if(pointId){
      try { require('./routes-partner-club').welcomeNewPoint({id:pointId}); }
      catch(error){console.error('[partner-club] Welcome draft failed:',error.message);}
    }
    if (payload.role === 'manager') {
      logManagerAction(payload.id, 'Создание точки', {
        type: 'point', id: pointId || info.lastInsertRowid, name: point_name,
        details: address ? String(address) : String(point_type),
      });
    }
    sendJson(res, 201, { ok: true, id: info.lastInsertRowid, point_id: pointId });
  });

  // GET /api/managers/me — собственный кабинет менеджера
  router.get('/api/managers/me', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const mgr = db.prepare('SELECT * FROM managers WHERE id = ?').get(payload.id);
    if (!mgr) return sendJson(res, 404, { error: 'Не найдено' });
    sendJson(res, 200, { manager: mgrWithPoints(mgr) });
  });

  // PUT /api/manager/profile — менеджер сохраняет собственные контактные данные.
  // Отдельный путь исключает пересечение с административным /api/managers/:id.
  // и реквизиты. Запись идёт в SQLite в /data, поэтому переживает новый деплой.
  router.put('/api/manager/profile', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM managers WHERE id = ?').get(payload.id);
    if (!existing) return sendJson(res, 404, { error: 'Менеджер не найден' });

    const body = ctx.body || {};
    if(Object.hasOwn(body,'max_phone'))return sendJson(res,403,{error:'Дополнительный номер MAX меняет только администратор'});
    const fullName = body.full_name !== undefined ? String(body.full_name).trim() : existing.full_name;
    const phone = body.phone !== undefined ? String(body.phone).trim() : existing.phone;
    const email = body.email !== undefined ? String(body.email).trim().toLowerCase() : (existing.email || '');
    const legalForm = body.legal_form !== undefined ? String(body.legal_form).trim() : (existing.legal_form || '');
    const inn = body.inn !== undefined ? String(body.inn).replace(/\D/g, '') : (existing.inn || '');
    const bankDetails = body.bank_details !== undefined ? String(body.bank_details).trim() : (existing.bank_details || '');

    if (!fullName) return sendJson(res, 400, { error: 'Укажите ФИО' });
    if (phone.replace(/\D/g, '').length < 10) return sendJson(res, 400, { error: 'Укажите корректный телефон' });
    try{managerPhonePlan(existing,phone,undefined,existing.active);}
    catch(e){if(!e.statusCode)throw e;return sendJson(res,e.statusCode,{error:e.message});}
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { error: 'Укажите корректный email' });
    }
    if (legalForm && !['npd', 'ip', 'ooo'].includes(legalForm)) {
      return sendJson(res, 400, { error: 'Неизвестная форма работы' });
    }
    if (inn && ![10, 12].includes(inn.length)) {
      return sendJson(res, 400, { error: 'ИНН должен содержать 10 или 12 цифр' });
    }
    if (fullName.length > 200 || phone.length > 40 || email.length > 254 || bankDetails.length > 3000) {
      return sendJson(res, 400, { error: 'Одно из полей слишком длинное' });
    }

    db.prepare(`
      UPDATE managers
      SET full_name = ?, phone = ?, email = ?, legal_form = ?, inn = ?, bank_details = ?
      WHERE id = ?
    `).run(fullName, phone, email || null, legalForm || null, inn || null, bankDetails || null, payload.id);
    const updated = db.prepare('SELECT * FROM managers WHERE id = ?').get(payload.id);
    logManagerAction(payload.id, 'Обновление профиля', { type: 'manager', id: payload.id, name: fullName });
    sendJson(res, 200, { ok: true, manager: mgrWithPoints(updated) });
  });

  // GET /api/managers/me/orders?days=N — заказы только с точек текущего
  // менеджера. Имя грумера берём из снимка в заказе, а для старых записей
  // используем действующую карточку партнёра.
  router.get('/api/managers/me/orders', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const days = Math.max(1, Math.min(365, parseInt(ctx.query.days, 10) || 30));
    const limit = Math.max(1, Math.min(500, parseInt(ctx.query.limit, 10) || 200));
    const orders = db.prepare(`
      SELECT o.id, o.order_code, o.customer_name, o.customer_lname,
             o.pickup_point, o.point_id, o.total, o.payment_method,
             o.status, o.refund_status, o.refunded_amount, o.created_at,
             pt.name AS point_name,
             COALESCE(o.partner_name, pr.full_name) AS partner_name
      FROM orders o
      JOIN points pt ON pt.id = o.point_id
      LEFT JOIN partners pr ON pr.id = o.partner_id
      WHERE pt.manager_id = ?
        AND o.created_at >= datetime('now', '-' || ? || ' days')
      ORDER BY o.id DESC
      LIMIT ?
    `).all(payload.id, days, limit);
    const itemsByOrder=readStaffOrderItems(db,orders);
    sendJson(res, 200, {
      orders: orders.map((order) => ({ ...order, items: itemsByOrder.get(order.id) || [] })),
      days,
    });
  });

  // Removing a manager from the work list is an archive operation, never a
  // cascade delete. Financial accruals still use the current point assignment,
  // so keep it until an administrator settles and reassigns it explicitly.
  router.delete('/api/managers/:id', (req, res, ctx) => {
    const payload=requireActiveAdmin(req,res,ctx);
    if(!payload)return;
    const id=ctx.params.id;
    const existing=db.prepare('SELECT * FROM managers WHERE id=?').get(id);
    if(!existing)return sendJson(res,404,{error:'Менеджер не найден'});
    if(existing.archived_at)return sendJson(res,200,{ok:true,archived:true,already_archived:true});
    let unassignedLeads=0,assignedPoints=0;
    db.exec('BEGIN IMMEDIATE');
    try{
      assignedPoints=db.prepare('SELECT COUNT(*) AS n FROM points WHERE manager_id=?').get(id).n;
      // Preserve every lead and note; release responsibility so it is available
      // to the city team, instead of violating the CRM foreign key.
      unassignedLeads=db.prepare("UPDATE partner_leads SET assigned_manager_id=NULL,updated_at=datetime('now') WHERE assigned_manager_id=?").run(id).changes;
      db.prepare("UPDATE managers SET active=0,archived_at=datetime('now') WHERE id=?").run(id);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    logManagerAction(existing.id,'Архивирование менеджера администратором',
      {type:'manager',id:existing.id,name:existing.full_name,details:JSON.stringify({admin_id:payload.id,unassigned_leads:unassignedLeads,assigned_points:assignedPoints})});
    sendJson(res,200,{ok:true,archived:true,unassigned_leads:unassignedLeads,assigned_points:assignedPoints});
  });

  // GET /api/managers/me/compensation?days=N — одно происхождение цифр
  // для Telegram Mini App и полного кабинета. Начислено за период отдельно
  // от НЕВЫПЛАЧЕННОГО с учётом зафиксированных выплат. Никаких записей в БД.
  router.get('/api/managers/me/compensation', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const manager = db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(payload.id);
    if (!manager) return sendJson(res, 401, { error: 'Доступ менеджера отключён' });
    const period = getManagerPeriodAccrual(payload.id, ctx.query.days);
    const commission = getManagerUnpaidSummary(payload.id);
    const bonuses = db.prepare(`
      SELECT COALESCE(SUM(COALESCE(mp.bonus_manager_amount, 2000)),0) AS amount
      FROM manager_points mp
      LEFT JOIN manager_launch_bonus_payouts bp ON bp.manager_point_id = mp.id
      WHERE mp.manager_id = ? AND mp.bonus_paid = 1 AND bp.id IS NULL
    `).get(payload.id);
    const paidBonuses = db.prepare(
      'SELECT COUNT(*) AS count FROM manager_launch_bonus_payouts WHERE manager_id = ?'
    ).get(payload.id);
    const commissionUnpaid = Number(commission.amount || 0);
    const launchUnpaid = Number(bonuses.amount || 0);
    const hourly=require('./manager-hour-summary').readManagerHours(db,payload.id);
    sendJson(res, 200, {
      ...period,
      commission_unpaid: commissionUnpaid,
      commission_unpaid_orders: commission.orders_count,
      launch_bonus_unpaid: launchUnpaid,
      paid_launch_bonus_count: paidBonuses.count,
      hourly_unpaid:hourly.pending,hourly_paid:hourly.paid,
      hourly_unpaid_minutes:hourly.pending_minutes,hourly_paid_minutes:hourly.paid_minutes,
      total_unpaid: commissionUnpaid + launchUnpaid + hourly.pending,
      compensation_mode: 'hourly',
      hourly_rate_rub: require('./manager-compensation-policy').MANAGER_HOURLY_RATE_RUB,
      hourly_from_utc: require('./manager-compensation-policy').MANAGER_HOURLY_FROM_UTC,
    });
  });

  // Backward-compatible daily chart, from the exact same periodic calculation.
  router.get('/api/managers/me/daily-residual', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const period = getManagerPeriodAccrual(payload.id, ctx.query.days);
    sendJson(res, 200, { labels: period.labels, earn: period.earn });
  });
  // GET /api/managers/me/registration-options — Telegram manager Mini App.
  // All IDs come from the canonical, active salon table. Never use the
  // request's manager_id or historical manager_points as an access grant.
  router.get('/api/managers/me/registration-options', (req, res, ctx) => {
    const actor = requireAuth(['manager'])(req, res, ctx);
    if (!actor) return;
    const manager = db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(actor.id);
    if (!manager) return sendJson(res, 401, { error: 'Учётная запись менеджера отключена' });
    const points = db.prepare(`
      SELECT p.id, p.name, p.addr, p.icon,
             EXISTS(SELECT 1 FROM salon_owners so WHERE so.point_id = p.id) AS has_owner
      FROM points p
      WHERE p.manager_id = ? AND p.active = 1 AND COALESCE(p.is_hub, 0) = 0
      ORDER BY p.name COLLATE NOCASE, p.id
    `).all(actor.id);
    const groomers = db.prepare(`
      SELECT g.id, g.point_id, g.full_name
      FROM partners g JOIN points p ON p.id = g.point_id
      WHERE p.manager_id = ? AND p.active = 1
        AND COALESCE(p.is_hub, 0) = 0 AND g.active = 1
      ORDER BY g.full_name COLLATE NOCASE, g.id
    `).all(actor.id);
    const cleanPoints = points.map(({ has_owner, ...point }) => point);
    sendJson(res, 200, {
      groomer_points: cleanPoints,
      owner_points: points.filter(point => !point.has_owner).map(({ has_owner, ...point }) => point),
      groomers,
    });
  });

  // Read only: one active point at a time, no new payment or QR scheme.
  router.get('/api/managers/me/sale-qr', (req,res,ctx)=>{
    res.setHeader('Cache-Control','private, no-store');
    const actor=requireAuth(['manager'])(req,res,ctx);
    if(!actor)return;
    const points=db.prepare('SELECT id,name,addr FROM points WHERE manager_id=? AND active=1 AND COALESCE(is_hub,0)=0 ORDER BY name,id').all(actor.id);
    const requested=ctx.query?.point_id;
    if(requested===undefined||requested==='')return sendJson(res,200,{points});
    if(typeof requested!=='string'||requested.length>160)return sendJson(res,400,{error:'Выберите точку'});
    const point=points.find(p=>p.id===requested);
    if(!point)return sendJson(res,404,{error:'Точка не найдена или больше не закреплена за вами'});
    const rows=db.prepare("SELECT p.slug,p.name,p.icon,v.id AS variant_id,v.weight,v.price,s.qty "+
      "FROM stock s JOIN product_variants v ON v.id=s.variant_id JOIN products p ON p.id=v.product_id "+
      "WHERE s.point_id=? AND s.qty>0 AND p.active=1 AND p.archived_at IS NULL AND v.active=1 AND v.price>0 "+
      "AND p.slug<>'strizhka-so-vkusom-gift-lung-30g' ORDER BY p.name,p.slug,v.sort_order,v.id").all(point.id);
    const products=new Map();
    for(const row of rows){
      if(!products.has(row.slug))products.set(row.slug,{slug:row.slug,name:row.name,icon:row.icon,variants:[]});
      products.get(row.slug).variants.push({id:row.variant_id,weight:row.weight,price:row.price,qty:row.qty});
    }
    return sendJson(res,200,{points,point,products:[...products.values()]});
  });

  // GET /api/managers/me/stock — остатки по ВСЕМ точкам менеджера сразу,
  // сгруппированные по точке. Товары с нулевым остатком тоже показываем —
  // это как раз то, что менеджеру нужно увидеть в первую очередь (что
  // закончилось, куда нужно везти пополнение).
  router.get('/api/managers/me/stock', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const points = db.prepare('SELECT id, name, icon, first_purchase_promo_code, active, is_hub FROM points WHERE manager_id = ? ORDER BY name').all(payload.id);
    // Fixed number of reads even when a manager has many points.
    const rows = db.prepare(`
      SELECT s.point_id, s.variant_id, s.qty, v.weight, p.name AS product_name
      FROM stock s
      JOIN points pt ON pt.id = s.point_id
      JOIN product_variants v ON v.id = s.variant_id
      JOIN products p ON p.id = v.product_id
      WHERE pt.manager_id = ?
      ORDER BY p.name, v.sort_order
    `).all(payload.id);
    const byPoint = new Map(points.map(point => [point.id, []]));
    for (const row of rows) {
      const { point_id, ...item } = row;
      byPoint.get(point_id)?.push(item);
    }
    // One catalog read for every active SKU, plus the deliberately inactive
    // free haircut gift (physically stocked, never sold). No per-point queries.
    const stockCatalog = db.prepare(`
      SELECT v.id AS variant_id, v.weight, p.slug, p.name,
        CASE WHEN p.slug = 'strizhka-so-vkusom-gift-lung-30g'
          THEN 'gifts' ELSE p.category END AS category
      FROM product_variants v JOIN products p ON p.id = v.product_id
      WHERE p.archived_at IS NULL AND (
        (p.slug <> 'strizhka-so-vkusom-gift-lung-30g' AND p.active = 1 AND v.active = 1)
        OR (p.slug = 'strizhka-so-vkusom-gift-lung-30g' AND v.weight = '30 г' AND v.price = 0)
      )
      ORDER BY p.category, p.name, v.sort_order, v.id
    `).all();
    const keyCatalog = stockCatalog.filter(v => v.category === 'treats')
      .map(({category,...v}) => v);
    const result = points.map(point => ({
      point_id: point.id, point_name: point.name, point_icon: point.icon,
      first_purchase_promo_code: point.first_purchase_promo_code, active: point.active, is_hub: point.is_hub,
      items: byPoint.get(point.id)
    }));
    sendJson(res, 200, { points: result, key_catalog: keyCatalog, stock_catalog: stockCatalog });
  });
  // GET /api/managers/me/partners — партнёры на ВСЕХ точках менеджера, с
  // реальными результатами продаж за период. Показывает менеджеру, кто
  // сейчас работает на его точках и как у них идут дела — без этого
  // менеджер видел только свою собственную выручку по точке в целом, не
  // видя, кто конкретно из партнёров её приносит.
  router.get('/api/managers/me/partners', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const days = Math.max(1, Math.min(365, parseInt(ctx.query.days, 10) || 30));

    const points = db.prepare('SELECT id, name, icon FROM points WHERE manager_id = ? ORDER BY name').all(payload.id);
    // Fetch the entire authorized roster and period statistics together.
    // Preserve the legacy gross period metrics and per-order rounding; the
    // unpaid balance still uses the canonical refund-aware payout calculation.
    const partners=db.prepare(`
      SELECT p.point_id,p.id,p.partner_code,p.first_purchase_promo_code,
        p.full_name,p.phone,p.commission_rate,p.active,
        COUNT(o.id) AS orders_count,COALESCE(SUM(o.total),0) AS revenue,
        COALESCE(SUM(ROUND(o.total * COALESCE(o.commission_rate,p.commission_rate,0))),0) AS commission_earned
      FROM points pt
      JOIN partners p ON p.point_id=pt.id
      LEFT JOIN orders o ON o.partner_id=p.id AND o.status='paid'
        AND o.created_at>=datetime('now','-' || ? || ' days')
      WHERE pt.manager_id=?
      GROUP BY p.id
      ORDER BY p.point_id,p.full_name
    `).all(days,payload.id);
    const unpaid=readUnpaidSummaries(db,'partner',partners.map(p=>Number(p.id)));
    const byPoint=new Map(points.map(point=>[point.id,[]]));
    for(const {point_id,...partner} of partners){
      byPoint.get(point_id)?.push({...partner,active:!!partner.active,
        unpaid_earnings:unpaid.get(Number(partner.id)).amount});
    }
    const result=points.map(point=>({
      point_id:point.id,point_name:point.name,point_icon:point.icon,
      first_purchase_promo_code:point.first_purchase_promo_code,
      partners:byPoint.get(point.id)
    }));
    sendJson(res, 200, { points: result });
  });

  // Выплаты грумерам, закреплённым за точками этого менеджера. manager_id и
  // имя фиксируются в момент выплаты, поэтому история не меняется при
  // последующем переназначении точки другому менеджеру.
  router.get('/api/managers/me/partner-payouts', (req, res, ctx) => {
    const payload = requireAuth(['manager'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(200, parseInt(ctx.query.limit, 10) || 100));
    sendJson(res, 200, { payouts: listManagerPartnerPayouts(payload.id, limit) });
  });
}

module.exports = { registerManagerRoutes, computeManagerCommissionRate, listCurrentManagerPoints };
