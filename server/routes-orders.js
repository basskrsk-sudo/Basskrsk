// routes-orders.js — просмотр заказов для админки.
// Обычное создание заказов происходит через routes-payment.js:
// сначала /api/create-payment (status='pending'), затем вебхук ЮKassa
// подтверждает оплату и переводит заказ в 'paid'. Прямого способа
// восстановление утраченного заказа доступно супер-админу после проверки
// реального платежа ЮKassa и фиксируется отдельным журналом.
'use strict';

const db = require('./db');
const { sendJson } = require('./http-utils');
const { loadSaleProfitEstimate } = require('./sale-profit-estimate');
const { requireAuth, requireSuperAdmin } = require('./routes-auth');
const { numberForId } = require('./order-display-number');
const yookassa = require('./yookassa');
const { initializeRecovery, verifyRecoveryPayment, recoverOrder } = require('./order-recovery');
const {previewReserveImport,importReserveOrder,discoverReserveOrders,previewReserveOrders,importReserveOrders}=require('./reserve-order-import');
const { reverseOrderSideEffects } = require('./order-reversal');
const {
  releaseOrderReservation,
  releaseOrderReservationInTransaction,
  restorePaidOrderInventory,
} = require('./reservations');

function registerOrderRoutes(router) {
  initializeRecovery(db);
  require('./admin-payment-diagnostics.cjs').registerOrderPaymentDiagnostics(router);
  router.get('/api/orders/recovery-log', (req, res, ctx) => {
    if (!requireSuperAdmin(req, res, ctx)) return;
    sendJson(res, 200, { entries: db.prepare('SELECT order_code, payment_id, admin_login, reason, created_at FROM order_recovery_log ORDER BY id DESC LIMIT 100').all() });
  });
  router.post('/api/orders/recovery/check', async (req, res, ctx) => {
    if (!requireSuperAdmin(req, res, ctx)) return;
    try {
      const p = await verifyRecoveryPayment(db, yookassa, ctx.body?.payment_id);
      sendJson(res, 200, { payment_id: p.id, order_code: p.metadata?.order_code || '', total: Number(p.amount.value), created_at: p.created_at, captured_at: p.captured_at });
    } catch (e) { sendJson(res, e.statusCode || 502, { error: e.message }); }
  });
  router.post('/api/orders/recovery', async (req, res, ctx) => {
    const admin = requireSuperAdmin(req, res, ctx);
    if (!admin) return;
    try {
      sendJson(res, 201, { ok: true, order: await recoverOrder(db, yookassa, ctx.body || {}, admin) });
    } catch (e) { sendJson(res, e.statusCode || 500, { error: e.message }); }
  });
  // On-demand bounded discovery, preview and atomic import.
  for(const [suffix,operation] of [
    ['discover',async(body)=>discoverReserveOrders(db,yookassa,body)],
    ['batch-preview',async(body)=>{
      if(!body||Object.keys(body).join(',')!=='payment_ids')throw Object.assign(Error('Выберите платежи'),{statusCode:400});
      return {read_only:true,orders:await previewReserveOrders(db,yookassa,body.payment_ids)};
    }],
    ['batch',async(body,admin)=>{
      if(!body||Object.keys(body).join(',')!=='orders')throw Object.assign(Error('Подтвердите список продаж'),{statusCode:400});
      return {ok:true,orders:await importReserveOrders(db,yookassa,body.orders,admin)};
    }]
  ]){
    router.post('/api/orders/reserve-import/'+suffix,async(req,res,ctx)=>{
      const admin=requireSuperAdmin(req,res,ctx);
      if(!admin)return;
      if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(admin.id))
        return sendJson(res,403,{error:'Доступ отключён'});
      try{sendJson(res,suffix==='batch'?201:200,await operation(ctx.body,admin));}
      catch(e){sendJson(res,e.statusCode||502,{error:e.statusCode?e.message:'Сверка не подтверждена. Проверьте журнал перед повтором.'});}
    });
  }
  // Explicit superadmin-only import. No changes until a verified preview is confirmed.
  router.post('/api/orders/reserve-import/preview',async(req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);
    if(!admin)return;
    if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(admin.id))
      return sendJson(res,403,{error:'Доступ отключён'});
    try{
      if(!ctx.body||Object.keys(ctx.body).join(',')!=='payment_id')return sendJson(res,400,{error:'Укажите только ID платежа'});
      sendJson(res,200,await previewReserveImport(db,yookassa,ctx.body.payment_id));
    }catch(e){sendJson(res,e.statusCode||502,{error:e.statusCode?e.message:'Не удалось проверить резервный платёж'});}
  });
  router.post('/api/orders/reserve-import',async(req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);
    if(!admin)return;
    if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(admin.id))
      return sendJson(res,403,{error:'Доступ отключён'});
    try{sendJson(res,201,{ok:true,order:await importReserveOrder(db,yookassa,ctx.body,admin)});}
    catch(e){sendJson(res,e.statusCode||500,{error:e.statusCode?e.message:'Импорт не выполнен. Проверьте журнал и повторите сверку.'});}
  });
  // Minimal SQL aggregation for the admin overview. Never transfers 500 full
  // customer/order records just to show revenue, orders and points.
  router.get('/api/admin/sales-summary', (req, res, ctx) => {
    if (!requireAuth(['admin'])(req, res, ctx)) return;
    const days = Number(ctx.query.days || 7);
    if (![7, 30, 90].includes(days)) {
      return sendJson(res, 400, { error: 'Период 7, 30 или 90 дней' });
    }
    const cutoff = new Date(Date.now() - days * 86400000)
      .toISOString().slice(0, 19).replace('T', ' ');
    const grouped = db.prepare(`
      SELECT substr(created_at, 1, 10) AS day, point_id,
        COUNT(*) AS orders_count, COALESCE(SUM(total), 0) AS revenue
      FROM orders
      WHERE status = 'paid' AND created_at >= ?
      GROUP BY substr(created_at, 1, 10), point_id
      ORDER BY day, point_id
    `).all(cutoff);
    let revenue = 0, ordersCount = 0;
    const byDay = new Map();
    const byPoint = new Map();
    for (const row of grouped) {
      const count = Number(row.orders_count);
      const amount = Number(row.revenue);
      revenue += amount;
      ordersCount += count;
      const d = byDay.get(row.day) || { day: row.day, revenue: 0, orders_count: 0 };
      d.revenue += amount;
      d.orders_count += count;
      byDay.set(row.day, d);
      if (row.point_id != null) {
        const p = byPoint.get(row.point_id) ||
          { point_id: row.point_id, revenue: 0, orders_count: 0 };
        p.revenue += amount;
        p.orders_count += count;
        byPoint.set(row.point_id, p);
      }
    }
    // Main dashboard needs only the count, not a complete public point list.
    const activePointsCount = db.prepare(
      'SELECT COUNT(*) AS count FROM points WHERE active = 1 AND COALESCE(is_hub, 0) = 0'
    ).get().count;
    sendJson(res, 200, {
      days, revenue, orders_count: ordersCount, active_points_count: activePointsCount,
      daily: [...byDay.values()], points: [...byPoint.values()],
    });
  });

  // Compact MAX admin overview. Preserve the existing window of the last
  // 100 orders by id (all statuses), counting only positive net paid sales.
  // Never read order contents, customer contacts or payment identifiers.
  router.get('/api/admin/miniapp-summary', (req,res,ctx)=>{
    const actor=requireAuth(['admin'])(req,res,ctx);
    if(!actor)return;
    if(!db.prepare('SELECT id FROM admins WHERE id=? AND active=1').get(actor.id))
      return sendJson(res,401,{error:'Учётная запись администратора отключена'});
    const metrics=db.prepare(`
      WITH recent AS (
        SELECT status,total,refund_status,refunded_amount
        FROM orders ORDER BY id DESC LIMIT 100
      ), amounts AS (
        SELECT CASE WHEN status <> 'paid' THEN 0
          WHEN refund_status='refunded' AND refunded_amount IS NULL THEN 0
          ELSE MAX(0,COALESCE(total,0)-COALESCE(refunded_amount,0))
        END AS net FROM recent
      )
      SELECT COUNT(CASE WHEN net>0 THEN 1 END) AS paid_orders_count,
        COALESCE(SUM(net),0) AS revenue FROM amounts
    `).get();
    const points=db.prepare(
      'SELECT COUNT(*) AS count FROM points WHERE active=1 AND COALESCE(is_hub,0)=0'
    ).get();
    const orders=db.prepare(
      'SELECT pickup_point,created_at,status,total,refund_status,refunded_amount '+
      'FROM orders ORDER BY id DESC LIMIT 8'
    ).all();
    res.setHeader('Cache-Control','private, no-store');
    return sendJson(res,200,{active_points_count:points.count,
      paid_orders_count:metrics.paid_orders_count,revenue:metrics.revenue,orders});
  });

  // Lightweight superadmin-only reference data for historical recovery and
  // attribution correction. Never calculate commissions or transfer a ledger.
  router.get('/api/orders/partner-options', (req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);
    if(!admin)return;
    if(!db.prepare("SELECT id FROM admins WHERE id=? AND active=1 AND role='super'").get(admin.id))
      return sendJson(res,403,{error:'Доступ отключён'});
    const pointId=ctx.query.point_id;
    const activeOnly=ctx.query.active_only;
    if(pointId!==undefined&&(typeof pointId!=='string'||!pointId.trim()||pointId.length>200))
      return sendJson(res,400,{error:'Некорректная точка'});
    if(activeOnly!==undefined&&activeOnly!=='1')
      return sendJson(res,400,{error:'Некорректный фильтр активности'});
    const where=["point_id IS NOT NULL","point_id<>''"],args=[];
    if(pointId!==undefined){where.push('point_id=?');args.push(pointId);}
    if(activeOnly==='1')where.push('active=1');
    const partners=db.prepare('SELECT id,full_name,point_id,active,commission_rate FROM partners WHERE '+
      where.join(' AND ')+' ORDER BY id DESC').all(...args);
    sendJson(res,200,{partners});
  });

  // GET /api/orders — список заказов для админки (последние сверху)
  router.get('/api/orders', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    // Opt-in keyset pagination: legacy callers keep their response and 500
    // maximum, but the admin table fetches at most 50 orders and their items.
    const paged=ctx.query.paged==='1';
    const limit=Math.max(1,Math.min(parseInt(ctx.query.limit,10)||(paged?50:100),paged?50:500));
    const status=ctx.query.status;
    const where=[],args=[];
    if(paged&&status&&!['all','problem','pending','paid','failed','cancelled'].includes(status))
      return sendJson(res,400,{error:'Неизвестный статус заказа'});
    if(paged&&status==='problem')where.push("o.status IN ('pending','failed')");
    else if(status&&(!paged||status!=='all')){where.push('o.status=?');args.push(status);}
    if(paged&&ctx.query.before_id!==undefined){
      const raw=String(ctx.query.before_id),before=Number(raw);
      if(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(before))
        return sendJson(res,400,{error:'Некорректная страница заказов'});
      where.push('o.id<?');args.push(before);
    }
    if(paged&&ctx.query.q!==undefined){
      const q=String(ctx.query.q).trim();
      if(q.length>100)return sendJson(res,400,{error:'Слишком длинный номер заказа'});
      if(q){
        let display=q.toUpperCase();
        const match=q.match(/^(?:(?:ХМ|XM|HM)-)?0*(\d+)$/i);
        if(match&&Number.isSafeInteger(Number(match[1]))&&Number(match[1])>0)
          display=numberForId(Number(match[1]));
        // Exact full technical or human-readable order number, including
        // historical orders without display_number; no wildcard table scan.
        where.push('(o.order_code=? OR o.display_number=?)');args.push(q,display);
      }
    }
    const selected=db.prepare("SELECT o.*, COALESCE(o.partner_name,p.full_name) AS partner_name,"+
      " EXISTS(SELECT 1 FROM order_recovery_log r WHERE r.order_id=o.id) AS recovered"+
      " FROM orders o LEFT JOIN partners p ON p.id=o.partner_id"+
      (where.length?" WHERE "+where.join(' AND '):"")+" ORDER BY o.id DESC LIMIT ?")
      .all(...args,limit+(paged?1:0));
    const hasMore=paged&&selected.length>limit;
    const orders=hasMore?selected.slice(0,limit):selected;
    // One indexed batch fetch replaces up to 500 per-order SELECTs. Keep
    // item order and the exact response shape expected by the admin UI.
    const itemsByOrder = new Map();
    if (orders.length > 0) {
      const ids = orders.map((order) => order.id);
      const markers = ids.map(() => '?').join(',');
      const items = db.prepare(`
        SELECT order_id, variant_id, name, weight, price, qty, is_custom, physical_stock_added_qty
        FROM order_items
        WHERE order_id IN (${markers})
        ORDER BY order_id, id
      `).all(...ids);
      for (const { order_id, ...item } of items) {
        if(!item.physical_stock_added_qty)delete item.physical_stock_added_qty;
        if (!itemsByOrder.has(order_id)) itemsByOrder.set(order_id, []);
        itemsByOrder.get(order_id).push(item);
      }
    }
    sendJson(res, 200, {
      orders: orders.map((o) => ({ ...o, items: itemsByOrder.get(o.id) || [] })),
      ...(paged?{next_before_id:hasMore?orders[orders.length-1].id:null}:{}),
    });
  });

  // GET /api/orders/:id — один заказ
  router.get('/api/orders/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const order = db.prepare(`
      SELECT o.*, COALESCE(o.partner_name, p.full_name) AS partner_name
      FROM orders o LEFT JOIN partners p ON p.id = o.partner_id
      WHERE o.id = ?
    `).get(ctx.params.id);
    if (!order) return sendJson(res, 404, { error: 'Заказ не найден' });
    const items = db.prepare('SELECT variant_id, name, weight, price, qty, is_custom, physical_stock_added_qty FROM order_items WHERE order_id = ?').all(order.id);
    for(const item of items)if(!item.physical_stock_added_qty)delete item.physical_stock_added_qty;
    sendJson(res, 200, { order: { ...order, items } });
  });

  // Private owner-profit drilldown, only when a superadmin explicitly opens
  // a paid order. Never aggregate all 500 orders during the order list fetch.
  router.get('/api/orders/:id/profit', (req, res, ctx) => {
    const payload = requireSuperAdmin(req, res, ctx);
    if (!payload) return;
    const permitted = db.prepare(
      "SELECT id FROM admins WHERE id=? AND role='super' AND active=1"
    ).get(payload.id);
    if (!permitted) return sendJson(res, 403, { error:'Доступ отключён' });
    const orderId = Number(ctx.params.id);
    if (!Number.isSafeInteger(orderId) || orderId < 1)
      return sendJson(res, 400, { error:'Неверный номер заказа' });
    const order = db.prepare("SELECT * FROM orders WHERE id=? AND status='paid'").get(orderId);
    if (!order) return sendJson(res, 404, { error:'Оплаченный заказ не найден' });
    try {
      const sale = loadSaleProfitEstimate(db, order);
      res.setHeader('Cache-Control','private, no-store');
      sendJson(res, 200, { sale });
    } catch(error) {
      console.error('[sale-profit] Не удалось рассчитать заказ:',error.message);
      sendJson(res, 500, { error:'Не удалось получить расчётную прибыль заказа' });
    }
  });

  // PUT /api/orders/:id/partner — исправление атрибуции уже оплаченного
  // заказа. Это влияет на сумму к выплате, поэтому доступно только супер-
  // администратору, фиксируется в журнале и запрещено после выплаты.
  router.put('/api/orders/:id/partner', (req, res, ctx) => {
    const payload = requireSuperAdmin(req, res, ctx);
    if (!payload) return;

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
    if (!order) return sendJson(res, 404, { error: 'Заказ не найден' });
    if (order.status !== 'paid') {
      return sendJson(res, 409, { error: 'Назначить грумера можно только оплаченному заказу' });
    }
    if (order.refund_status === 'refunded') {
      return sendJson(res, 409, { error: 'Нельзя менять грумера у возвращённого заказа' });
    }
    if (order.fulfillment_type === 'home_delivery' || order.needs_delivery || !order.point_id) {
      return sendJson(res, 409, { error: 'Грумера можно назначить только заказу на самовывоз из точки' });
    }
    const paidOut = db.prepare(`
      SELECT pi.id, pp.paid_at
      FROM partner_payout_items pi
      JOIN partner_payouts pp ON pp.id = pi.payout_id
      WHERE pi.order_id = ?
    `).get(order.id);
    if (paidOut) {
      return sendJson(res, 409, {
        error: 'Этот заказ уже вошёл в выплату грумеру. Сначала разберите выплату вручную — автоматическое переназначение заблокировано.',
        code: 'PARTNER_PAYOUT_ALREADY_PAID',
      });
    }

    // Do not turn a new, explicitly non-commissionable promo self-order
    // into a commission-bearing sale via the attribution correction form.
    // Previously paid historical orders are not rewritten.
    if (order.promo_code === require('./personal-promo').MARKER) {
      return sendJson(res,409,{error:'Персональная скидка «Для своих» исключает комиссию грумеру. Переназначение запрещено.',code:'PERSONAL_PROMO_NO_COMMISSION'});
    }
    if (order.is_partner_self_order && order.promo_code && order.commission_rate === 0) {
      return sendJson(res, 409, { error: 'Самозаказ со скидкой на первую покупку не предусматривает комиссию грумеру. Переназначение запрещено.', code: 'SELF_ORDER_PROMO_NO_COMMISSION' });
    }

    const rawPartnerId = ctx.body && ctx.body.partner_id;
    const reason = String((ctx.body && ctx.body.reason) || '').trim();
    if (reason.length < 3) {
      return sendJson(res, 400, { error: 'Укажите причину исправления' });
    }
    let partner = null;
    if (rawPartnerId !== null && rawPartnerId !== undefined && rawPartnerId !== '' && rawPartnerId !== 'self') {
      const partnerId = Number(rawPartnerId);
      if (!Number.isInteger(partnerId) || partnerId <= 0) {
        return sendJson(res, 400, { error: 'Некорректный идентификатор грумера' });
      }
      partner = db.prepare(`
        SELECT id, full_name, commission_rate, point_id, active
        FROM partners WHERE id = ?
      `).get(partnerId);
      if (!partner) return sendJson(res, 404, { error: 'Грумер не найден' });
      if (!partner.active) return sendJson(res, 409, { error: 'Нельзя назначить неактивного грумера' });
      if (String(partner.point_id || '') !== String(order.point_id)) {
        return sendJson(res, 409, { error: 'Этот грумер не привязан к точке заказа' });
      }
    }

    const newPartnerId = partner ? partner.id : null;
    const newPartnerName = partner ? partner.full_name : null;
    // Явный вариант «Выбрал всё сам» фиксируется ставкой 0, чтобы не
    // смешивать его со старыми заказами, где атрибуция просто отсутствует.
    const newRate = partner ? Number(partner.commission_rate || 0) : 0;
    if (Number(order.partner_id || 0) === Number(newPartnerId || 0)
        && String(order.partner_name || '') === String(newPartnerName || '')
        && Number(order.commission_rate) === newRate
        && !order.is_partner_self_order) {
      return sendJson(res, 200, {
        ok: true,
        unchanged: true,
        partner_id: newPartnerId,
        partner_name: newPartnerName,
        commission_rate: newRate,
        commission_amount: Math.round(Number(order.total || 0) * newRate),
      });
    }

    try {
      db.exec('BEGIN IMMEDIATE');
      db.prepare(`
        UPDATE orders
        SET partner_id = ?, partner_name = ?, commission_rate = ?, is_partner_self_order = 0
        WHERE id = ?
      `).run(newPartnerId, newPartnerName, newRate, order.id);
      db.prepare(`
        INSERT INTO order_partner_change_log
          (order_id, order_code, old_partner_id, old_partner_name,
           old_commission_rate, new_partner_id, new_partner_name,
           new_commission_rate, admin_id, admin_login, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        order.id,
        order.order_code,
        order.partner_id || null,
        order.partner_name || null,
        order.commission_rate == null ? null : Number(order.commission_rate),
        newPartnerId,
        newPartnerName,
        newRate,
        payload.id || null,
        payload.login || null,
        reason || null
      );
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      console.error('[orders] Не удалось переназначить грумера:', error.message);
      return sendJson(res, 500, { error: 'Не удалось переназначить грумера. Изменения отменены.' });
    }

    sendJson(res, 200, {
      ok: true,
      partner_id: newPartnerId,
      partner_name: newPartnerName,
      commission_rate: newRate,
      commission_amount: Math.round(Number(order.total || 0) * newRate),
    });
  });

  // POST /api/orders/:id/refund — оформление возврата (полного или частичного)
  router.post('/api/orders/:id/refund', async (req, res, ctx) => {
    // Денежный возврат через ЮKassa — критичное действие. Одного наличия
    // админского токена недостаточно: сервер проверяет роль супер-админа,
    // поэтому ограничение нельзя обойти ручным запросом к API.
    const payload = requireSuperAdmin(req, res, ctx);
    if (!payload) return;
    const yookassa = require('./yookassa');
    const { sendTelegram, buildOrderMessage } = require('./telegram');

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
    if (!order) return sendJson(res, 404, { error: 'Заказ не найден' });
    if (order.status !== 'paid') return sendJson(res, 400, { error: 'Возврат возможен только для оплаченного заказа' });
    if (order.refund_status === 'refunded') return sendJson(res, 400, { error: 'По этому заказу уже оформлен возврат' });

    const { amount, reason, restore_stock } = ctx.body || {};
    const refundAmount = typeof amount === 'number' && amount > 0 ? amount : order.total;
    if (refundAmount > order.total) {
      return sendJson(res, 400, { error: 'Сумма возврата не может быть больше суммы заказа' });
    }

    // Реальный платёж (не демо) — оформляем настоящий возврат через ЮKassa.
    let yookassaRefundId = null;
    if (order.yookassa_payment_id && yookassa.isConfigured()) {
      try {
        const refund = await yookassa.createRefund({
          paymentId: order.yookassa_payment_id,
          amount: refundAmount,
          description: reason || undefined,
          orderCode: order.order_code,
        });
        yookassaRefundId = refund.id;
      } catch (e) {
        return sendJson(res, 502, { error: 'Не удалось оформить возврат в ЮKassa: ' + e.message });
      }
    }
    // Демо-заказ (или ЮKassa ещё не подключена) — возврат фиксируется только локально.

    db.prepare(`
      UPDATE orders SET refund_status = 'refunded', refunded_amount = ?, refund_reason = ?,
        refunded_at = datetime('now'), yookassa_refund_id = ?
      WHERE id = ?
    `).run(refundAmount, reason || null, yookassaRefundId, order.id);

    // Возврат не должен засчитываться в лояльность клиента — откатываем счётчики.
    const custPhone = order.customer_phone.replace(/\D/g, '');
    const customer = db.prepare('SELECT * FROM customers WHERE phone = ?').get(custPhone);
    if (customer) {
      db.prepare('UPDATE customers SET orders_count = MAX(0, orders_count - 1), total_spent = MAX(0, total_spent - ?) WHERE id = ?')
        .run(refundAmount, customer.id);
    }
    // Если заказ был частично или полностью оплачен косточками — возвращаем
    // их клиенту на баланс (сам возврат денег/скидок это не отменяет).
    if (order.bones_used > 0 && customer) {
      const { refundBones } = require('./bones');
      refundBones(customer.id, order.bones_used, order.id, 'Возврат косточек по заказу ' + order.order_code);
    }

    // Восстановление остатка — по желанию (галочка), по сохранённому variant_id.
    // Для заказов, созданных до появления этого поля, оставлен безопасный
    // best-effort поиск по названию и весу.
    let restoredCount = 0;
    if (restore_stock) {
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? AND is_custom = 0').all(order.id);
      restoredCount = restorePaidOrderInventory(order, items);
    }

    const updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    await sendTelegram(
      '↩️ <b>Оформлен возврат</b>\n\n' +
      buildOrderMessage(updatedOrder, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id)) +
      '\n💸 Возвращено: ' + refundAmount + ' ₽' + (reason ? '\n📝 Причина: ' + reason : '')
    ).catch(() => {});

    sendJson(res, 200, { ok: true, refunded_amount: refundAmount, restored_items: restoredCount, yookassa_refund_id: yookassaRefundId });
  });

  // DELETE /api/orders/:id — удаление одного заказа (для очистки тестовых
  // данных). Оплаченные заказы по умолчанию удалять нельзя — по ним уже
  // могла пройти реальная выплата грумеру/менеджеру (комиссия считается от
  // истории заказов, а не хранится отдельной пометкой на каждом заказе,
  // поэтому единственный надёжный признак «деньги уже были» — статус 'paid').
  // { force: true, restore_stock: true } в теле запроса обходит эту защиту —
  // для случаев вроде тестовых оплаченных заказов, которые нужно стереть
  // целиком: сначала откатывает статистику клиента/косточки/остаток (как
  // при возврате), затем реально удаляет запись.
  router.delete('/api/orders/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ctx.params.id);
    if (!order) return sendJson(res, 404, { error: 'Заказ не найден' });
    const { force, restore_stock } = ctx.body || {};
    // Возвращённый заказ содержит финансовую историю и связанные операции
    // косточек. Удалять его как тестовый может только супер-администратор.
    if (order.refund_status === 'refunded' && payload.adminRole !== 'super') {
      return sendJson(res, 403, { error: 'Удалять возвращённые заказы может только супер-администратор' });
    }
    if (order.status === 'paid' && !force) {
      return sendJson(res, 400, {
        error: 'Заказ оплачен — по нему уже могла пройти выплата грумеру или менеджеру. Сначала оформите возврат, если заказ нужно аннулировать.',
        paid: true,
      });
    }
    try {
      db.exec('BEGIN IMMEDIATE');
      if (order.status === 'paid' && force) {
        reverseOrderSideEffects(order, !!restore_stock);
      } else if (order.reservation_status === 'active') {
        releaseOrderReservationInTransaction(order.id, null, 'Заказ удалён — резерв освобождён');
      }
      // bone_transactions намеренно не имеет ON DELETE CASCADE: обычное
      // удаление заказа не должно бесследно стирать историю лояльности.
      // Здесь удаление уже явно подтверждено как очистка тестовых данных.
      // Для возвращённого заказа связанные списание и возврат имеют нулевой
      // суммарный эффект, поэтому баланс клиента повторно не корректируем.
      db.prepare('DELETE FROM bone_transactions WHERE order_id = ?').run(order.id);
      db.prepare('DELETE FROM orders WHERE id = ?').run(order.id);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      console.error('[orders] Не удалось удалить заказ и связанные записи:', error.message);
      return sendJson(res, 500, { error: 'Не удалось удалить заказ. Изменения отменены.' });
    }
    sendJson(res, 200, { ok: true });
  });

  // POST /api/orders/bulk-delete — массовая очистка заказов разом (для
  // тестовых данных). По умолчанию оплаченные не трогает — просто пропускает
  // и сообщает, сколько штук пропущено. { force: true } откатывает и удаляет
  // вообще все заказы без исключения — только для полной очистки тестовой
  // базы, использовать с осторожностью на реальном сервере.
  router.post('/api/orders/bulk-delete', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const { force, restore_stock } = ctx.body || {};
    // Полная очистка захватывает в том числе оплаченные и возвращённые
    // заказы, поэтому она также доступна только супер-администратору.
    if (force && payload.adminRole !== 'super') {
      return sendJson(res, 403, { error: 'Полностью удалять оплаченные и возвращённые заказы может только супер-администратор' });
    }
    if (!force) {
      const paidCount = db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'paid'").get().c;
      const active = db.prepare("SELECT id FROM orders WHERE status != 'paid' AND reservation_status = 'active'").all();
      for (const order of active) releaseOrderReservation(order.id, null, 'Заказ удалён — резерв освобождён');
      const info = db.prepare("DELETE FROM orders WHERE status != 'paid'").run();
      return sendJson(res, 200, { ok: true, deleted: info.changes, skipped_paid: paidCount });
    }
    const allOrders = db.prepare('SELECT * FROM orders').all();
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const order of allOrders) {
        if (order.status === 'paid') reverseOrderSideEffects(order, !!restore_stock);
        else if (order.reservation_status === 'active') {
          releaseOrderReservationInTransaction(order.id, null, 'Заказ удалён — резерв освобождён');
        }
        db.prepare('DELETE FROM bone_transactions WHERE order_id = ?').run(order.id);
      }
      const info = db.prepare('DELETE FROM orders').run();
      db.exec('COMMIT');
      return sendJson(res, 200, { ok: true, deleted: info.changes, skipped_paid: 0 });
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      console.error('[orders] Не удалось выполнить полную очистку заказов:', error.message);
      return sendJson(res, 500, { error: 'Не удалось удалить заказы. Изменения отменены.' });
    }
  });
}

module.exports = { registerOrderRoutes };
