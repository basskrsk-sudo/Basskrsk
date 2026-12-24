// routes-partners.js — регистрация и управление партнёрами (грумерами).
'use strict';

const db = require('./db');
const referralProgram = require('./referral-program');
const {readPublicGroomerChoices,hasActiveGroomerPhone}=require('./groomer-choices');
const crypto = require('node:crypto');
const { hashPassword } = require('./auth');
const { parsePayoutMethod } = require('./payout-methods');
const {readUnpaidSummaries}=require('./payout-read-batches');
const {readStaffOrderItems}=require('./staff-order-items');
const { sendJson } = require('./http-utils');
const { requireAuth, requireActiveAdmin, tryAuth } = require('./routes-auth');
const { reverseAndDeleteOrdersBy } = require('./order-reversal');
const { sendTelegram } = require('./telegram');
const { computeManagerCommissionRate } = require('./routes-managers');
const { normalizePhone } = require('./routes-customers');
const { logManagerAction } = require('./audit-log');
const { normalizeProfile, isLoginAvailable, logProfileCorrection, ProfileCorrectionError } = require('./profile-corrections');
const {
  createPartnerPayout,
  getUnpaidSummary,
  listAllPartnerPayouts,
  listPartnerPayouts,
} = require('./partner-payouts');
const {
  previewPartnerPayout,
  sendPartnerPayoutNotification,
} = require('./payout-reminders');

function nextPartnerCode() {
  // Shared sequence for groomers and referral-only partners, independent of
  // record insertion order. Must run inside a write transaction for referrers.
  const row = db.prepare(
    "SELECT MAX(CAST(SUBSTR(partner_code,4) AS INTEGER)) AS n FROM partners WHERE partner_code GLOB 'GR-[0-9]*'"
  ).get();
  return 'GR-' + String(Number(row?.n||0) + 1).padStart(3, '0');
}

function safePartner(p) {
  const { password_hash, telegram_chat_id, max_chat_id, ...rest } = p;
  // The technical NOT NULL login of a referrer is not a sign-in method.
  if(p.partner_type==='referrer')rest.login=null;
  return { ...rest, telegram_connected: !!telegram_chat_id, max_connected: !!max_chat_id };
}

function registerPartnerRoutes(router) {
  // Explicit registration for an independent referral-only partner. They use
  // the existing 'partner' identity and GR- code (same referral ledger), but
  // never receive a physical point, display format, sales commission or promo.
  // Public forms and managers cannot create this status.
  router.post('/api/admin/referral-partners', (req,res,ctx)=>{
    const admin=requireActiveAdmin(req,res,ctx);
    if(!admin)return;
    const body=ctx.body||{};
    const name=String(body.full_name||'').trim().replace(/\s+/g,' ');
    const phone=String(body.phone||'').trim();
    const digits=phone.replace(/\D/g,'');
    const normalizedPhone=digits.length===10&&digits.startsWith('9')
      ?'7'+digits:digits.length===11&&/^[78]9\d{9}$/.test(digits)
        ?'7'+digits.slice(1):null;
    const last10=normalizedPhone?.slice(-10)||'';
    if(name.length<3||name.length>120 || !/^\+?[\d ()-]{10,25}$/.test(phone) ||
      !normalizedPhone)
      return sendJson(res,400,{error:'Укажите фамилию, имя и мобильный номер +7 (9XX) XXX-XX-XX'});
    if(body.personal_data_consent!==true)
      return sendJson(res,400,{error:'Нужно подтверждённое согласие партнёра на обработку персональных данных'});
    if(body.point_id!=null&&body.point_id!=='')
      return sendJson(res,400,{error:'У рекомендателя нет своей точки; для грумера используйте обычную регистрацию'});
    let payoutMethod;
    try{payoutMethod=parsePayoutMethod(body.payout_method);}
    catch(e){return sendJson(res,400,{error:e.message});}
    try{
      db.exec('BEGIN IMMEDIATE');
      if(db.prepare('SELECT id FROM partners WHERE phone_last10=?').get(last10))
        throw Object.assign(new Error('Партнёр с таким телефоном уже зарегистрирован. Используйте его существующий реферальный код'),{statusCode:409});
      // SQLite has legacy NOT NULL constraints. Keep random internal fields
      // private; there is no issued password or user-supplied login.
      const internalLogin='referrer-'+crypto.randomBytes(16).toString('hex');
      const disabledPasswordHash=hashPassword(crypto.randomBytes(32).toString('hex'));
      const code=nextPartnerCode();
      const result=db.prepare(`
        INSERT INTO partners
          (partner_code,login,password_hash,full_name,phone,point_id,point_name,
           commission_rate,partner_type,display_stand,display_poster,display_basket,
           payout_method,active)
        VALUES (?,?,?,?,?,NULL,'Рекомендатель (без точки)',0,'referrer',0,0,0,?,1)
      `).run(code,internalLogin,disabledPasswordHash,name,normalizedPhone,payoutMethod);
      db.exec('COMMIT');
      sendJson(res,201,{ok:true,id:Number(result.lastInsertRowid),
        partner_code:code,partner_type:'referrer',
        referral_url:'https://хвостмаркет.рф/partner-invite.html?ref='+encodeURIComponent(code),
        message:'Рекомендатель создан без логина и пароля. Вход через Telegram-мини-приложение (с подтверждением своего телефона) или через MAX на сайте. Реферальные бонусы начисляются по действующим правилам.'});
    }catch(e){
      try{db.exec('ROLLBACK');}catch(_){}
      if(!e.statusCode)console.error('[register-referral-partner]',e);
      sendJson(res,e.statusCode||500,{error:e.statusCode?e.message:'Не удалось зарегистрировать рекомендателя'});
    }
  });
  // POST /api/partners/register — публичная регистрация (форма на сайте)
  // GET /api/points/:pointId/partners — публичный, список активных партнёров
  // (грумеров) на этой точке. Нужен для чекаута: если на точке несколько
  // грумеров, клиент выбирает, кто его обслуживал.
  router.get('/api/points/:pointId/partners', (req, res, ctx) => {
    sendJson(res,200,readPublicGroomerChoices(db,ctx.params.pointId));
  });

  // GET /api/points/:pointId/is-self-order?phone=... — публичный, для
  // предупреждения В ЧЕКАУТЕ: вознаграждение будет по тарифу, но косточки
  // недоступны. Намеренно отдаём только true/false, а не сам телефон
  // партнёра — иначе с этого эндпоинта можно было бы вытягивать чужие
  // номера подбором точек.
  router.get('/api/points/:pointId/is-self-order', (req, res, ctx) => {
    sendJson(res,200,{isSelfOrder:hasActiveGroomerPhone(db,ctx.params.pointId,ctx.query.phone)});
  });

  // Shared validation and insertion for public, manager and admin signup.
  // Privileged endpoints never silently fall back to the public flow.
  const registerPartner = (req, res, ctx, mode = 'public') => {
    const managerOnly = mode === 'manager';
    const adminOnly = mode === 'admin';
    const managerPayload = managerOnly
      ? requireAuth(['manager'])(req, res, ctx)
      : adminOnly ? null : tryAuth(['manager'])(req);
    const adminPayload = adminOnly ? requireActiveAdmin(req, res, ctx) : null;
    if (managerOnly && !managerPayload || adminOnly && !adminPayload) return;
    if (managerPayload && !db.prepare(
      'SELECT id FROM managers WHERE id = ? AND active = 1'
    ).get(managerPayload.id)) {
      return sendJson(res, 401, { error: 'Доступ менеджера отключён' });
    }
    const {
      full_name, phone, point_id,
      legal_form, inn, bank_details, payout_method, manager_code, referral_code,
      login, password,
      display_stand, display_poster, display_basket,
    } = ctx.body || {};

    if (!full_name || !phone || !point_id || !login || !password) {
      return sendJson(res, 400, { error: 'Заполните ФИО, телефон, выберите минимаркет, укажите логин и пароль' });
    }
    if (String(password).length < 6) {
      return sendJson(res, 400, { error: 'Пароль должен быть не короче 6 символов' });
    }
    let payoutMethod;
    try { payoutMethod = parsePayoutMethod(payout_method); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    const existingLogin = db.prepare('SELECT id FROM partners WHERE login = ?').get(login);
    if (existingLogin) return sendJson(res, 409, { error: 'Такой логин уже занят' });

    // Регистрация возможна только на уже существующий минимаркет — его
    // заранее создаёт администратор или менеджер. Свободный ввод названия
    // и адреса убран: раньше грумер мог "создать" точку прямо в форме, что
    // приводило к дублям и точкам без реального контроля со стороны сети.
    const point = db.prepare('SELECT * FROM points WHERE id = ? AND active = 1').get(point_id);
    if (!point) return sendJson(res, 400, { error: 'Минимаркет не найден или отключён' });
    if (managerPayload && (
      String(point.manager_id) !== String(managerPayload.id) ||
      Number(point.is_hub) === 1
    )) return sendJson(res, 403, { error: 'Можно регистрировать грумеров только на своих действующих точках' });
    if (Number(point.is_hub) !== 0) {
      return sendJson(res, 403, { error: 'Нельзя регистрировать грумера на служебную точку' });
    }
    if ((managerOnly || adminOnly) && manager_code) return sendJson(res, 400, {
      error: 'Менеджер определяется автоматически по выбранной точке',
    });
    if ((managerOnly || adminOnly) && ctx.body?.personal_data_consent !== true) {
      return sendJson(res, 400, { error: 'Подтвердите согласие грумера на обработку персональных данных' });
    }
    if (managerOnly || adminOnly) {
      const phoneDigits = String(phone).replace(/\D/g, '').slice(-10);
      if (phoneDigits.length !== 10) return sendJson(res, 400, { error: 'Укажите корректный номер телефона' });
      const alreadyHere = db.prepare(
        'SELECT id, phone FROM partners WHERE point_id = ? AND active = 1'
      ).all(point.id).some(p => String(p.phone || '').replace(/\D/g, '').slice(-10) === phoneDigits);
      if (alreadyHere) return sendJson(res, 409, {
        error: 'Грумер с этим номером уже зарегистрирован на выбранной точке',
      });
    }
    // На одной точке может работать несколько партнёров одновременно (см.
    // orders.partner_id и выбор грумера в чекауте на сайте — это штатный,
    // уже реализованный сценарий, не ограничение "один партнёр на точку").
    // Раньше здесь была жёсткая блокировка второй и последующей регистрации
    // на ту же точку — реального технического или бизнес-ограничения под
    // ней не было, только историческая случайность первой версии формы.

    // Формат размещения на точке — стойка/постер/корзинка, можно сочетать.
    // Если ничего явно не передали (старые клиенты формы, прямые вызовы API) —
    // по умолчанию считаем, что это классическая стойка, как было всегда.
    const dStand = display_stand === undefined ? true : !!display_stand;
    const dPoster = !!display_poster;
    const dBasket = !!display_basket;
    if (!dStand && !dPoster && !dBasket) {
      return sendJson(res, 400, { error: 'Выберите хотя бы один формат размещения: стойка, картинка или корзинка' });
    }

    // A new point can have one inviting groomer or owner, never several.
    const recorded = referralProgram.storedReferral(point.id);
    let effectiveReferralCode = String(referral_code || '').trim().toUpperCase();
    if (!effectiveReferralCode && recorded && recorded.role !== 'none') {
      effectiveReferralCode = recorded.recipient_code || '';
    }
    let referrerPartner = null;
    let referrerOwner = null;
    if (effectiveReferralCode) {
      const inviting = referralProgram.referralFromCode(effectiveReferralCode);
      if (!inviting) return sendJson(res,400,{error:'Код пригласившего не найден или неактивен'});
      try {
        referralProgram.assertReferralRules(inviting,point.id,phone);
        if (recorded) referralProgram.firstGroomerReferral(point,effectiveReferralCode,phone);
      } catch (e) {
        return sendJson(res,e.statusCode||409,{error:e.message});
      }
      if (inviting.role === 'partner') referrerPartner = {id:inviting.recipient_id};
      else referrerOwner = {id:inviting.recipient_id};
    }

    // Менеджер — берётся у самой точки (назначается при её создании),
    // если явно не передан код другого менеджера.
    let managerRow = null;
    if (manager_code) {
      managerRow = db.prepare('SELECT id, city_id, mgr_code FROM managers WHERE mgr_code = ? AND active = 1').get(manager_code);
      if (!managerRow) return sendJson(res, 400, { error: 'Код менеджера не найден или неактивен' });
    } else if (point.manager_id) {
      managerRow = db.prepare('SELECT id, city_id, mgr_code FROM managers WHERE id = ?').get(point.manager_id);
    }

    const pointId = point.id;

    const partnerCode = nextPartnerCode();
    const info = db.prepare(`
      INSERT INTO partners
        (partner_code, login, password_hash, full_name, phone, point_id, point_name, point_address,
         legal_form, inn, bank_details, payout_method, commission_rate, manager_code, referred_by_partner_id, referred_by_owner_id, active,
         display_stand, display_poster, display_basket)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.15, ?, ?, ?, 1, ?, ?, ?)
    `).run(
      partnerCode, login, hashPassword(password), full_name, phone, pointId, point.name, point.addr,
      legal_form || null, inn || null, bank_details || null, payoutMethod, managerRow ? managerRow.mgr_code : null,
      referrerPartner ? referrerPartner.id : null, referrerOwner ? referrerOwner.id : null,
      dStand ? 1 : 0, dPoster ? 1 : 0, dBasket ? 1 : 0
    );
    // SQLite-триггер присваивает уникальный персональный промокод сразу после
    // добавления грумера. Возвращаем его в форме регистрации и админ-уведомлении.
    // Промокод привлечения других партнёров (GR-...) остаётся отдельным.
    const firstPurchasePromoCode = db.prepare(
      'SELECT first_purchase_promo_code FROM partners WHERE id = ?'
    ).get(info.lastInsertRowid)?.first_purchase_promo_code;

    // Привязываем ту же точку к менеджеру — раньше это приходилось делать
    // вручную по Telegram-уведомлению. Если точку создавал администратор
    // вручную, запись в manager_points могла ещё не появиться — заводим её
    // здесь при первой регистрации партнёра, но не дублируем, если она
    // почему-то уже есть.
    if (managerRow) {
      const existingLink = db.prepare('SELECT id FROM manager_points WHERE point_id = ?').get(pointId);
      if (!existingLink) {
        db.prepare(`
          INSERT INTO manager_points (manager_id, point_id, point_name, point_type, revenue, commission_rate, active, bonus_paid)
          VALUES (?, ?, ?, 'Грумминг', 0, ?, 1, 0)
        `).run(managerRow.id, pointId, point.name, computeManagerCommissionRate());
      }
    }

    // Грумеры тоже клиенты «Тайги» — заводим (или находим) карточку клиента
    // с тем же номером телефона. Косточек за саму регистрацию НЕ начисляем
    // (убрано по решению — только customer-registration-бонус остаётся
    // общим механизмом), но карточка нужна, чтобы уже с первого заказа
    // сработал автоматический Gold-кэшбэк для партнёров (см. isActivePartnerPhone
    // в routes-customers.js) — без неё первый заказ ушёл бы по ветке "совсем
    // новый клиент", где кэшбэк вообще не считается.
    const partnerPhoneDigits = normalizePhone(phone);
    if (partnerPhoneDigits) {
      const custRow = db.prepare('SELECT id FROM customers WHERE phone = ?').get(partnerPhoneDigits);
      if (!custRow) {
        db.prepare(`
          INSERT INTO customers (phone, name, orders_count, total_spent)
          VALUES (?, ?, 0, 0)
        `).run(partnerPhoneDigits, full_name || null);
      }
    }

    if (managerPayload && Number(point.manager_id) === Number(managerPayload.id)) {
      logManagerAction(managerPayload.id, 'Регистрация партнёра', {
        type: 'partner', id: info.lastInsertRowid, name: full_name,
        details: partnerCode + ' · точка: ' + point.name,
      });
    }

    sendJson(res, 201, {
      ok: true,
      partner_code: partnerCode,
      first_purchase_promo_code: require('./first-purchase-promo-policy').UNIVERSAL_PROMO_CODE,
      id: info.lastInsertRowid,
      message: 'Партнёр зарегистрирован и уже может входить в свой кабинет.',
    });

    // Уведомление уходит уже после ответа клиенту — не задерживаем регистрацию
    sendTelegram([
      '🖊 <b>Новая заявка партнёра — ХвостМаркет</b>',
      '',
      '📋 Код партнёра: ' + partnerCode,
      firstPurchasePromoCode ? '🎁 Промокод −' + require('./first-purchase-promo-policy').NEW_PERCENT + '% для первой покупки: ' + require('./first-purchase-promo-policy').UNIVERSAL_PROMO_CODE : '',
      '👤 ' + full_name,
      '📞 ' + phone,
      '📍 Точка: ' + point.name + ' — ' + point.addr,
      legal_form ? '⚖️ Форма: ' + legal_form : '',
      inn ? '🧾 ИНН: ' + inn : '',
      manager_code ? '🌟 Менеджер: ' + manager_code : '',
      referrerPartner ? '🤝 Приведён по промокоду грумера: ' + referral_code + ' (бонус пригласившему 1 000 ₽ после 1 000 ₽ оплаченной выручки новой точки; менеджеру отдельная премия после 2 000 ₽ выручки)' : '',
      referrerOwner ? '🏠 Приведён по промокоду владельца салона: ' + referral_code + ' (бонус владельцу 1 000 ₽ после 1 000 ₽ оплаченной выручки за вычетом возвратов; менеджеру отдельная премия 1 000 ₽ после 2 000 ₽ выручки)' : '',
      '📐 Формат: ' + [dStand && 'стойка', dPoster && 'картинка', dBasket && 'корзинка'].filter(Boolean).join(', '),
      '',
      '→ Проверьте заявку в админке (раздел «Партнёры») и активируйте, если всё в порядке.',
    ].filter(Boolean).join('\n')).catch(function() {});
  };
  // Public signup continues unchanged; this one is available only for a
  // verified manager and enforces their existing active point assignment.
  router.post('/api/partners/register', (req, res, ctx) =>
    registerPartner(req, res, ctx, 'public'));
  router.post('/api/managers/me/register-groomer', (req, res, ctx) =>
    registerPartner(req, res, ctx, 'manager'));
  router.post('/api/miniapp/admin/register-groomer', (req, res, ctx) =>
    registerPartner(req, res, ctx, 'admin'));

  // GET /api/partners — список всех (для админки)
  router.get('/api/partners', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const requestedDays = Number.parseInt(ctx.query && ctx.query.days, 10);
    const days = Number.isFinite(requestedDays) && requestedDays >= 1 && requestedDays <= 365
      ? requestedDays
      : 7;
    const rows = db.prepare('SELECT * FROM partners ORDER BY id DESC').all();
    // Считаем начисление так же, как в кабинете грумера: только оплаченные
    // заказы, а процент берём из снимка commission_rate самого заказа.
    // Округление выполняется по каждому заказу отдельно, поэтому итог в
    // админке совпадает с суммой строк в партнёрском кабинете.
    const paidOrders = db.prepare(`
      SELECT partner_id, total, commission_rate
      FROM orders
      WHERE status = 'paid'
        AND partner_id IS NOT NULL
        AND created_at >= datetime('now', '-' || ? || ' days')
    `).iterate(days);
    const earningsByPartner = new Map();
    const orderCountByPartner = new Map();
    for(const order of paidOrders) {
      const partnerId = Number(order.partner_id);
      const commission = Math.round(Number(order.total || 0) * Number(order.commission_rate || 0));
      earningsByPartner.set(partnerId, (earningsByPartner.get(partnerId) || 0) + commission);
      orderCountByPartner.set(partnerId, (orderCountByPartner.get(partnerId) || 0) + 1);
    }
    const unpaidByPartner=readUnpaidSummaries(db,'partner',rows.map(row=>Number(row.id)));
    const partners = rows.map((row) => {
      const unpaid = unpaidByPartner.get(Number(row.id));
      return {
        ...safePartner(row),
        current_earnings: unpaid.amount,
        unpaid_orders_count: unpaid.orders_count,
        period_earnings: earningsByPartner.get(Number(row.id)) || 0,
        period_paid_orders_count: orderCountByPartner.get(Number(row.id)) || 0,
      };
    });
    sendJson(res, 200, { partners, period_days: days });
  });

  // История всех выплат грумерам для административного кабинета.
  router.get('/api/partner-payouts', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(500, parseInt(ctx.query.limit, 10) || 100));
    sendJson(res, 200, { payouts: listAllPartnerPayouts(limit) });
  });

  // Перед фиксацией выплаты администратор видит точный текст и каналы,
  // в которые сообщение будет отправлено после подтверждения.
  router.get('/api/partners/:id/payout-preview', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try{require('./partner-deposit-ledger').assertNoOutstandingAdvance(db,'partner',Number(ctx.params.id));}
    catch(error){if(error.code==='DEPOSIT_SETTLEMENT_REQUIRED')return sendJson(res,409,{code:error.code,error:error.message});throw error;}
    const preview = previewPartnerPayout(Number(ctx.params.id));
    if (!preview) return sendJson(res, 404, { error: 'Партнёр не найден' });
    if (preview.amount <= 0 || preview.orders_count <= 0) {
      return sendJson(res, 409, { error: 'У партнёра нет невыплаченного вознаграждения' });
    }
    sendJson(res, 200, { preview });
  });

  // Администратор подтверждает фактическую выплату. В одну транзакцию
  // записываем саму выплату и все заказы, комиссия по которым в неё вошла.
  router.post('/api/partners/:id/payouts', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    try {
      const partnerId = Number(ctx.params.id);
      const preview = previewPartnerPayout(partnerId);
      if (!preview) return sendJson(res, 404, { error: 'Партнёр не найден' });
      const expectedAmount = Number(ctx.body && ctx.body.expected_amount);
      const expectedOrders = Number(ctx.body && ctx.body.expected_orders_count);
      const expectedMessage = String((ctx.body && ctx.body.expected_message) || '');
      const sendNotifications = !(ctx.body && ctx.body.send_notifications === false);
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
      const payout = createPartnerPayout(partnerId, payload,{payout_method:ctx.body?.payout_method});
      let deliveries = [];
      if (sendNotifications) {
        try {
          deliveries = await sendPartnerPayoutNotification(partnerId, payout, expectedMessage);
        } catch (notificationError) {
          console.error('[partner-payout] Выплата записана, но уведомление не обработано:', notificationError);
          deliveries = [{ channel: 'system', ok: false, error: 'Не удалось обработать отправку уведомлений' }];
        }
      }
      sendJson(res, 201, { ok: true, payout, deliveries, notifications_skipped: !sendNotifications });
    } catch (error) {
      if (error.statusCode===400&&error.publicMessage) return sendJson(res,400,{error:error.message});
      if (error.code === 'PARTNER_NOT_FOUND') return sendJson(res, 404, { error: error.message });
      if (error.code === 'DEPOSIT_SETTLEMENT_REQUIRED') return sendJson(res, 409, { code:error.code,error:error.message });
      if (error.code === 'NOTHING_TO_PAY') return sendJson(res, 409, { error: error.message });
      console.error('[partner-payout] Не удалось зафиксировать выплату:', error);
      sendJson(res, 500, { error: 'Не удалось зафиксировать выплату' });
    }
  });

  require('./payout-mode-preferences').registerPayoutModeRoutes(router,'partner',{db,requireAuth,sendJson});

  // PUT /api/partners/me/payout-method — only the authenticated groomer can edit
  // their own payout channel. Does not alter balances, commissions or pay-outs.
  router.put('/api/partners/me/payout-method', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    if (!db.prepare('SELECT id FROM partners WHERE id = ? AND active = 1').get(payload.id)) {
      return sendJson(res, 404, { error: 'Грумер не найден' });
    }
    let method;
    try { method = parsePayoutMethod(ctx.body?.payout_method, { required: true }); }
    catch (error) { return sendJson(res, 400, { error: error.message }); }
    db.prepare('UPDATE partners SET payout_method = ? WHERE id = ?').run(method, payload.id);
    sendJson(res, 200, { ok: true, payout_method: method });
  });

  // PUT /api/partners/me — партнёр сам меняет формат размещения на своей точке
  // (стойка/картинка/корзинка, можно сочетать). Больше ничего через этот
  // эндпоинт менять нельзя — остальные поля (тариф, статус и т.п.) правит
  // только админ через /api/partners/:id.
  // ВАЖНО: регистрируется ДО '/api/partners/:id' — иначе роутер (простое
  // сопоставление по порядку регистрации) примет 'me' за :id и эта ручка
  // никогда не сработает.
  router.put('/api/partners/me', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM partners WHERE id = ?').get(payload.id);
    if (!existing) return sendJson(res, 404, { error: 'Партнёр не найден' });
    if(existing.partner_type==='referrer')
      return sendJson(res,409,{error:'У рекомендателя нет торгового оборудования. Можно изменить только способ выплаты'});
    const { display_stand, display_poster, display_basket } = ctx.body || {};

    const nextStand = display_stand !== undefined ? !!display_stand : !!existing.display_stand;
    const nextPoster = display_poster !== undefined ? !!display_poster : !!existing.display_poster;
    const nextBasket = display_basket !== undefined ? !!display_basket : !!existing.display_basket;
    if (!nextStand && !nextPoster && !nextBasket) {
      return sendJson(res, 400, { error: 'Нужно оставить хотя бы один формат размещения: стойка, картинка или корзинка' });
    }

    db.prepare('UPDATE partners SET display_stand = ?, display_poster = ?, display_basket = ? WHERE id = ?')
      .run(nextStand ? 1 : 0, nextPoster ? 1 : 0, nextBasket ? 1 : 0, payload.id);
    sendJson(res, 200, { ok: true });
  });

  // PUT /api/partners/:id — админ активирует/меняет тариф/деактивирует
  router.put('/api/partners/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM partners WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Грумер не найден' });
    const patch = ctx.body || {};
    const {
      active, commission_rate, point_id, point_name, point_address,
      display_stand, display_poster, display_basket,
    } = patch;
    if(existing.partner_type==='referrer' &&
      ((point_id!==undefined && point_id!==null && point_id!=='') ||
       (commission_rate!==undefined && Number(commission_rate)!==0) ||
       display_stand===true || display_poster===true || display_basket===true))
      return sendJson(res,409,{error:'Рекомендатель работает только с приглашениями: торговая точка, ставка продаж и оборудование недоступны'});

    let profile;
    try { profile = normalizeProfile(existing, patch); }
    catch (error) {
      if (error instanceof ProfileCorrectionError) return sendJson(res, 400, { error: error.message });
      throw error;
    }
    if (!isLoginAvailable(db, 'partners', profile.values.login, existing.id)) {
      return sendJson(res, 409, { error: 'Такой логин грумера уже занят' });
    }

    let targetPointId = existing.point_id;
    let pointRow = null;
    const pointTouched = point_id !== undefined;
    if (pointTouched) {
      if (point_id !== null && typeof point_id !== 'string') {
        return sendJson(res, 400, { error: 'Неверный идентификатор точки' });
      }
      targetPointId = String(point_id || '').trim() || null;
      if (targetPointId) {
        pointRow = db.prepare('SELECT id, name, addr, is_hub FROM points WHERE id = ?').get(targetPointId);
        if (!pointRow) return sendJson(res, 400, { error: 'Точка не найдена' });
        if (Number(pointRow.is_hub) !== 0 && String(targetPointId) !== String(existing.point_id || '')) {
          return sendJson(res, 400, { error: 'Нельзя назначить грумера на старую демонстрационную запись' });
        }
      }
    }
    const pointChanged = String(targetPointId || '') !== String(existing.point_id || '');
    if (pointChanged) {
      const linkedOwners = db.prepare(
        'SELECT so.id, so.full_name FROM salon_owners so WHERE so.groomer_partner_id = ? AND (so.point_id IS NULL OR so.point_id != ?)'
      ).all(existing.id, targetPointId || '');
      if (linkedOwners.length) {
        return sendJson(res, 409, {
          error: 'Этот грумер привязан как грумер-владелец салона. Сначала исправьте привязку в карточке владельца.',
        });
      }
    }

    const formatTouched = display_stand !== undefined || display_poster !== undefined || display_basket !== undefined;
    const nextStand = display_stand !== undefined ? !!display_stand : !!existing.display_stand;
    const nextPoster = display_poster !== undefined ? !!display_poster : !!existing.display_poster;
    const nextBasket = display_basket !== undefined ? !!display_basket : !!existing.display_basket;
    if (formatTouched && !nextStand && !nextPoster && !nextBasket) {
      return sendJson(res, 400, { error: 'Нужно оставить хотя бы один формат размещения' });
    }
    const nextName = pointChanged && pointRow ? pointRow.name :
      (point_name !== undefined ? String(point_name || '').trim() : existing.point_name);
    const nextAddress = pointChanged && pointRow ? pointRow.addr :
      (point_address !== undefined ? point_address : existing.point_address);
    if (!nextName) return sendJson(res, 400, { error: 'Название точки не может быть пустым' });

    let transactionOpen = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
      db.prepare(
        'UPDATE partners SET active=?, commission_rate=?, full_name=?, phone=?, login=?, ' +
        'legal_form=?, inn=?, bank_details=?, payout_method=?, point_id=?, point_name=?, point_address=?, ' +
        'display_stand=?, display_poster=?, display_basket=?, ' +
        'telegram_chat_id=?, max_chat_id=? WHERE id=?'
      ).run(
        active !== undefined ? (active ? 1 : 0) : existing.active,
        commission_rate ?? existing.commission_rate,
        profile.values.full_name, profile.values.phone, profile.values.login,
        profile.values.legal_form, profile.values.inn, profile.values.bank_details, profile.values.payout_method,
        targetPointId, nextName, nextAddress,
        nextStand ? 1 : 0, nextPoster ? 1 : 0, nextBasket ? 1 : 0,
        profile.phoneChanged ? null : existing.telegram_chat_id,
        profile.phoneChanged ? null : existing.max_chat_id,
        existing.id
      );
      const updated = { ...existing, ...profile.values, point_id: targetPointId };
      logProfileCorrection(db, payload, 'partner', existing, updated);
      db.exec('COMMIT');
      transactionOpen = false;
      sendJson(res, 200, { ok: true, telegram_reconnect_required: profile.phoneChanged });
    } catch (error) {
      if (transactionOpen) {
        try { db.exec('ROLLBACK'); } catch (_) {}
      }
      console.error('[admin] Correction of groomer failed:', error);
      sendJson(res, 500, { error: 'Не удалось сохранить исправления грумера' });
    }
  });

  // POST /api/partners/:id/reset-password — админ сбрасывает пароль партнёру,
  // видит новый пароль один раз и сообщает лично (email/телефон в базе нет).
  router.post('/api/partners/:id/reset-password', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT id, partner_type FROM partners WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Партнёр не найден' });
    if (existing.partner_type === 'referrer') return sendJson(res, 409, {
      error: 'Для рекомендателя парольный вход отключён. Используйте Telegram или MAX.'
    });
    const newPassword = crypto.randomBytes(6).toString('hex');
    db.prepare('UPDATE partners SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), ctx.params.id);
    sendJson(res, 200, { ok: true, new_password: newPassword });
  });

  // GET /api/partners/me/referral-bonuses — сколько заработал за приведённых грумеров
  router.get('/api/partners/me/referral-bonuses', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const rows = db.prepare(`
      SELECT ap.point_name, ap.referred_groomer_amount,
        COALESCE(invited.full_name,
          (SELECT p.full_name FROM partners p WHERE p.point_id=ap.point_id ORDER BY p.id LIMIT 1),
          'новую точку') AS referred_partner_name,
        (SELECT bp.id FROM referral_bonus_payouts bp
          WHERE bp.manager_point_id=ap.id AND bp.role='partner'
          AND bp.recipient_id=? LIMIT 1) AS payout_id
      FROM manager_points ap
      LEFT JOIN point_referrals pr ON pr.point_id=ap.point_id
      LEFT JOIN partners invited ON invited.id=pr.invited_partner_id
      WHERE ap.referred_groomer_id = ? AND ap.referred_groomer_amount > 0
    `).all(payload.id,payload.id);
    const total = rows.reduce((s, r) => s + (r.referred_groomer_amount || 0), 0);
    sendJson(res, 200, { bonuses: rows, total });
  });

  // GET /api/partners/me — собственный кабинет партнёра
  router.get('/api/partners/me', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(payload.id);
    if (!partner) return sendJson(res, 404, { error: 'Не найдено' });
    // city_id живёт на самой точке, не на партнёре — подтягиваем отдельно,
    // чтобы кабинет мог показать город, в котором физически работает грумер.
    const point = partner.point_id ? db.prepare(
      'SELECT id,name,addr,city_id,first_purchase_promo_code FROM points WHERE id = ? AND active = 1'
    ).get(partner.point_id) : null;
    sendJson(res, 200, { partner: {
      ...safePartner(partner),
      payout_preference:require('./payout-mode-preferences').state(db,'partner',partner.id,Number(partner.active)===1&&partner.partner_type!=='referrer'),
      referrals: referralProgram.referralSummary('partner',partner.id),
      city_id: point ? point.city_id : null,
      current_point: point || null,
      point_unavailable: !!(partner.point_id && !point),
    } });
  });

  // GET /api/partners/me/tier-progress — сколько осталось до следующего
  // уровня комиссии (по выручке за 30 дней или числу рефералов).
  router.get('/api/partners/me/tier-progress', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const { getTierProgress } = require('./partner-tiers');
    const progress = getTierProgress(payload.id);
    if (!progress) return sendJson(res, 404, { error: 'Не найдено' });
    sendJson(res, 200, progress);
  });

  // GET /api/partners/me/stock — остатки на своей точке (только если включён складской учёт)
  router.get('/api/partners/me/stock', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(payload.id);
    if (!partner) return sendJson(res, 404, { error: 'Не найдено' });
    const assignedPoint = partner.point_id ? db.prepare(
      'SELECT id FROM points WHERE id = ? AND active = 1'
    ).get(partner.point_id) : null;
    if (!assignedPoint) return sendJson(res, 200, {
      stock: [], point_id: null, point_unavailable: !!partner.point_id,
    });
    const rows = db.prepare(`
      SELECT s.variant_id, s.qty, v.weight, v.price, p.name AS product_name
      FROM stock s
      JOIN product_variants v ON v.id = s.variant_id
      JOIN products p ON p.id = v.product_id
      WHERE s.point_id = ?
      ORDER BY p.name, v.sort_order
    `).all(partner.point_id);
    sendJson(res, 200, { stock: rows, point_id: partner.point_id });
  });

  // POST /api/partners/me/restock-signal — грумер сигнализирует о нехватке товара на своей точке.
  // Заявка автоматически привязывается к менеджеру, ответственному за точку
  // (если он есть) — именно он физически привезёт пополнение.
  router.post('/api/partners/me/restock-signal', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(payload.id);
    if (!partner) return sendJson(res, 404, { error: 'Не найдено' });
    if (!partner.point_id) {
      return sendJson(res, 400, { error: 'У вашей точки не включён складской учёт — обратитесь к администратору' });
    }
    const { items } = ctx.body || {}; // [{ variant_id, qty }]
    if (!Array.isArray(items) || items.length === 0) {
      return sendJson(res, 400, { error: 'Укажите items — список variant_id и qty' });
    }
    const point = db.prepare('SELECT * FROM points WHERE id = ?').get(partner.point_id);
    const info = db.prepare(`
      INSERT INTO restock_requests (manager_id, point_id, initiated_by, status)
      VALUES (?, ?, 'partner', 'pending')
    `).run(point.manager_id || null, partner.point_id);
    const requestId = info.lastInsertRowid;
    const insItem = db.prepare('INSERT INTO restock_request_items (request_id, variant_id, qty_requested) VALUES (?, ?, ?)');
    for (const item of items) insItem.run(requestId, item.variant_id, item.qty);

    sendTelegram([
      '📦 <b>Грумер запросил пополнение — ХвостМаркет</b>',
      '',
      '👤 ' + partner.full_name + ' (' + partner.partner_code + ')',
      '📍 Точка: ' + partner.point_name,
      '',
      items.length + ' позиций — подробности в админке, раздел «Заявки на пополнение»',
    ].join('\n')).catch(() => {});

    sendJson(res, 201, { ok: true, request_id: requestId });
  });

  // DELETE /api/partners/:id — админ удаляет партнёра безвозвратно (для
  // очистки тестовых данных). Если по партнёру уже прошли реальные оплаченные
  // заказы (комиссия начисляется от истории заказов, а не хранится отдельной
  // пометкой) или ему уже выплачен реферальный бонус за привлечение точки —
  // удаление запрещено, чтобы не потерять эту историю. Точка, к которой был
  // привязан партнёр, НЕ удаляется — просто теряет партнёра, как раньше было
  // с менеджером на точке.
  router.delete('/api/partners/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const id = ctx.params.id;
    const existing = db.prepare('SELECT id FROM partners WHERE id = ?').get(id);
    if (!existing) return sendJson(res, 404, { error: 'Партнёр не найден' });

    if(require('./manual-bonuses').hasManualBonusHistory(db,'partner',Number(id)))return sendJson(res,409,{error:'Есть история ручных начислений. Деактивируйте партнёра вместо удаления.'});
    const { force, restore_stock } = ctx.body || {};
    const paidOrders = db.prepare("SELECT COUNT(*) AS c FROM orders WHERE partner_id = ? AND status = 'paid'").get(id).c;
    if (paidOrders > 0 && !force) {
      return sendJson(res, 400, {
        error: 'По партнёру есть ' + paidOrders + ' оплаченных заказ(ов) — удаление скроет эту историю. Деактивируйте вместо удаления, либо удалите принудительно (это также откатит и удалит эти заказы).',
        hasPaidOrders: true,
        paidOrders,
      });
    }
    // Never discard a referral-only partner who already has attributable leads
    // or points: source of truth and payout history must remain immutable.
    const type=db.prepare('SELECT partner_type FROM partners WHERE id=?').get(id)?.partner_type;
    if(type==='referrer' && (db.prepare('SELECT 1 FROM point_referrals WHERE role=? AND recipient_id=? LIMIT 1')
      .get('partner',id) || db.prepare('SELECT 1 FROM partner_leads WHERE referred_by_role=? AND referred_by_id=? LIMIT 1')
      .get('partner',id))) {
      return sendJson(res,409,{error:'За рекомендателем уже закреплены приглашения. Для прекращения сотрудничества отключите аккаунт, не удаляя историю'});
    }
    const paidReferralBonus = db.prepare('SELECT COUNT(*) AS c FROM manager_points WHERE referred_groomer_id = ? AND bonus_paid = 1').get(id).c;
    if (paidReferralBonus > 0 && !force) {
      return sendJson(res, 400, {
        error: 'Партнёру уже выплачен реферальный бонус за привлечённую точку — удаление скроет эту историю. Деактивируйте вместо удаления, либо удалите принудительно.',
        hasPaidReferralBonus: true,
      });
    }

    // Принудительное удаление — сначала откатываем последствия (статистика
    // клиента, косточки, опционально остаток) и удаляем все оплаченные
    // заказы партнёра, как при принудительном удалении отдельного заказа.
    // Только для тестовых данных.
    if (paidOrders > 0 && force) {
      reverseAndDeleteOrdersBy('partner_id', id, !!restore_stock);
    } else {
      db.prepare('UPDATE orders SET partner_id = NULL WHERE partner_id = ?').run(id);
    }
    db.prepare('UPDATE partners SET referred_by_partner_id = NULL WHERE referred_by_partner_id = ?').run(id);
    db.prepare('UPDATE manager_points SET referred_groomer_id = NULL WHERE referred_groomer_id = ?').run(id);
    db.prepare('DELETE FROM partners WHERE id = ?').run(id);
    sendJson(res, 200, { ok: true });
  });

  // GET /api/partners/me/orders?days=N — реальные заказы партнёра за период,
  // с реальной комиссией по каждому. Раньше кабинет грумера (Главная, Мои
  // начисления, Мои продажи) показывал СЛУЧАЙНО СГЕНЕРИРОВАННЫЕ демо-данные
  // (genOrders/genDays на фронтенде) — партнёр никогда не видел настоящих
  // продаж, сколько бы их ни было. Теперь отдаём реальную историю.
  router.get('/api/partners/me/orders', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const days = Math.max(1, Math.min(365, parseInt(ctx.query.days, 10) || 7));

    const orders = db.prepare(`
      SELECT id, order_code, customer_name, customer_lname,
        CASE WHEN refund_status = 'refunded' AND refunded_amount IS NULL THEN 0
          ELSE MAX(0,total - COALESCE(refunded_amount,0)) END AS net_total,
        commission_rate, status, created_at
      FROM orders
      WHERE partner_id = ? AND status = 'paid'
        AND created_at >= datetime('now', '-' || ? || ' days')
        AND CASE WHEN refund_status = 'refunded' AND refunded_amount IS NULL THEN 0
          ELSE MAX(0,total - COALESCE(refunded_amount,0)) END > 0
      ORDER BY created_at DESC
    `).all(payload.id, days);

    const itemsByOrder=readStaffOrderItems(db,orders,{catalogOnly:true});
    const result = orders.map((o) => {
      const items=itemsByOrder.get(o.id)||[];
      const productLabel = items.map((i) => i.name + ' (' + i.weight + ')' + (i.qty > 1 ? ' ×' + i.qty : '')).join(', ') || 'Товар не из каталога';
      const commission = Math.round(o.net_total * (o.commission_rate ?? 0));
      return {
        id: o.id,
        order_code: o.order_code,
        customer_name: (o.customer_name + ' ' + (o.customer_lname || '')).trim(),
        product: productLabel,
        items: items.map((i) => ({ name: i.name, qty: i.qty, commission: Math.round(i.price * i.qty * (o.commission_rate ?? 0)) })),
        sum: o.net_total,
        commission,
        date: o.created_at,
      };
    });

    sendJson(res, 200, { orders: result });
  });

  // Текущий невыплаченный баланс и история фактических выплат для кабинета
  // самого грумера. Начисления за выбранный период остаются в /me/orders.
  router.get('/api/partners/me/payouts', (req, res, ctx) => {
    const payload = requireAuth(['partner'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(200, parseInt(ctx.query.limit, 10) || 100));
    const unpaid = getUnpaidSummary(payload.id);
    sendJson(res, 200, {
      unpaid_amount: unpaid.amount,
      manual_bonus_unpaid: require('./manual-bonuses').manualPendingTotal(db,'partner',payload.id),
      unpaid_orders_count: unpaid.orders_count,
      payouts: listPartnerPayouts(payload.id, limit),
    });
  });
}


module.exports = { registerPartnerRoutes };
