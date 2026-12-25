// routes-stock-movements.js — немедленное перемещение товара менеджером.
// Старые отчёты pending остаются доступны для ручной проверки.
'use strict';

const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth } = require('./routes-auth');
const { hydrateStockMovements } = require('./stock-movement-batch');
const { trackSync } = require('./runtime-diagnostics');
const { approveStockMovement, createStockMovement } = require('./stock-inventory-transactions');

function submitStockMovement(req,res,ctx) {
  const payload=requireAuth(['manager'])(req,res,ctx);
  if(!payload) return;
  const {point_id,items,comment}=ctx.body||{};
  let result;
  try {
    result=trackSync('stock_movement_submit',()=>createStockMovement(db,{
      managerId:payload.id,pointId:point_id,items,comment,
    }));
  } catch(error) {
    console.error('[stock movement] Transaction failed:',error.message);
    return sendJson(res,500,{error:'Не удалось провести перемещение. Остатки не изменены.'});
  }
  if(!result.ok) {
    if(result.code==='STOCK_UNAVAILABLE') {
      const item=db.prepare('SELECT p.name,v.weight FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=?').get(result.variantId);
      return sendJson(res,400,{error:'На складе не хватает «'+
        (item?item.name+' ('+item.weight+')':'товара #'+result.variantId)+
        '» — нужно '+result.required+', на складе '+result.available});
    }
    return sendJson(res,result.status,{error:result.message});
  }
  return sendJson(res,201,result);
}

function registerStockMovementRoutes(router) {
  require('./routes-point-receipts').registerPointReceiptRoutes(router);
  router.post('/api/stock-movements',submitStockMovement);

  // GET /api/stock-movements — менеджер видит только свои отчёты; админ —
  // все (можно отфильтровать по городу и/или статусу).
  router.get('/api/stock-movements', (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager'])(req, res, ctx);
    if (!payload) return;

    let rows;
    if (payload.role === 'manager') {
      rows = db.prepare('SELECT * FROM stock_movements WHERE manager_id = ? ORDER BY id DESC').all(payload.id);
    } else {
      const cityFilter = ctx.query.city || null;
      const statusFilter = ctx.query.status || null;
      let sql = 'SELECT * FROM stock_movements WHERE 1=1';
      const params = [];
      if (cityFilter) { sql += ' AND city_id = ?'; params.push(cityFilter); }
      if (statusFilter) { sql += ' AND status = ?'; params.push(statusFilter); }
      sql += ' ORDER BY id DESC';
      rows = db.prepare(sql).all(...params);
    }

    // Batch related rows without changing the existing response or access rules.
    const movements = trackSync('stock_movements_hydrate',
      () => hydrateStockMovements(db, rows));
    sendJson(res, 200, { movements });
  });

  // PUT /api/stock-movements/:id/approve — администратор подтверждает: ровно
  // в этот момент, одной операцией, товар списывается со склада города и
  // зачисляется на точку. Если на складе не хватает — согласовать нельзя,
  // приходится либо скорректировать отчёт, либо сначала оприходовать нужное
  // количество.
  router.put('/api/stock-movements/:id/approve', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    // Keep the compatibility registration in sync with the primary
    // warehouse router. No duplicate approval algorithm remains.
    const result = trackSync('stock_movement_approval',
      () => approveStockMovement(db,ctx.params.id,payload.login));
    if (!result.ok) {
      if (result.code === 'STOCK_UNAVAILABLE') {
        const item = db.prepare(
          'SELECT p.name,v.weight FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=?'
        ).get(result.variantId);
        return sendJson(res,400,{
          error:'Не хватает на складе города: '+
            (item ? item.name+' ('+item.weight+')':'товар #'+result.variantId)+
            ' — на складе '+result.available+', в отчёте '+result.required+
            '. Пополните склад или скорректируйте отчёт.',
        });
      }
      return sendJson(res,result.status,{error:result.message});
    }
    sendJson(res,200,{ok:true});
  });

  // PUT /api/stock-movements/:id/reject — администратор отклоняет отчёт
  // (например, менеджер ошибся в количестве) — остатки нигде не меняются.
  router.put('/api/stock-movements/:id/reject', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const movement = db.prepare('SELECT * FROM stock_movements WHERE id = ?').get(ctx.params.id);
    if (!movement) return sendJson(res, 404, { error: 'Отчёт не найден' });
    if (movement.status !== 'pending') return sendJson(res, 400, { error: 'Отчёт уже обработан' });

    const { reason } = ctx.body || {};
    db.prepare("UPDATE stock_movements SET status = 'rejected', reviewed_at = datetime('now'), reviewed_by = ?, reject_reason = ? WHERE id = ?")
      .run(payload.login || null, (reason || '').trim() || null, movement.id);
    sendJson(res, 200, { ok: true });
  });
}

module.exports = { registerStockMovementRoutes, submitStockMovement };
