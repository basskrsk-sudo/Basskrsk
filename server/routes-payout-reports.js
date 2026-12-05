'use strict';
const fs=require('node:fs');
const {pipeline}=require('node:stream/promises');
const db = require('./db');
const { requireAuth, requireSuperAdmin, requireActiveAdmin } = require('./routes-auth');
const {cancelPayout,assertReportActive}=require('./payout-cancellations');
const { sendJson } = require('./http-utils');
const { roleConfig, validatePeriod, metadata, generatePeriodReport, saveReport, fromPayout, printableReport, enrichReportOrders } = require('./payout-reports');
const { getBonuses, createReferralBonusPayout } = require('./report-bonuses');
const { calculateLifetimeEarnings } = require('./payout-report-lifetime');
const withLifetime = report => ({...report, lifetime_earned: calculateLifetimeEarnings(db,report.role,report.recipient?.id)});

function registerPayoutReportRoutes(router) {
  const positiveId = (value) => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw Object.assign(new Error('Некорректный идентификатор'), { statusCode: 400 });
    return id;
  };
  const handler = (fn) => (req, res, ctx) => {
    const admin = requireAuth(['admin'])(req, res, ctx);
    if (!admin) return;
    res.setHeader('Cache-Control', 'no-store');
    try { fn(req, res, ctx, admin); }
    catch (err) {
      if (!err.statusCode) console.error('[payout-report]', err);
      sendJson(res, err.statusCode || 500, { error: err.statusCode ? err.message : 'Не удалось сформировать отчёт' });
    }
  };
  router.post('/api/payout-reports/cancel-payment',(req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);
    if(!admin)return;
    res.setHeader('Cache-Control','no-store');
    try{sendJson(res,200,cancelPayout(db,ctx.body,admin.id));}
    catch(error){
      if(!error.statusCode)console.error('[payout-cancellation]',error);
      sendJson(res,error.statusCode||500,{error:error.statusCode?error.message:'Не удалось отменить выплату. Изменения не сохранены.'});
    }
  });
  router.get('/api/payout-reports/:id/telegram', handler((req,res,ctx) => {
    const id = positiveId(ctx.params.id);
    if (!db.prepare('SELECT id FROM payout_reports WHERE id = ?').get(id)) return sendJson(res,404,{error:'Отчёт не найден'});
    assertReportActive(db,id);
    sendJson(res,200,require('./payout-report-telegram').deliveryStatus(db,id));
  }));
  router.post('/api/payout-reports/:id/telegram', async (req,res,ctx) => {
    const admin = requireAuth(['admin'])(req,res,ctx);
    if (!admin) return;
    res.setHeader('Cache-Control','no-store');
    try {
      const id = positiveId(ctx.params.id);
      const row = db.prepare('SELECT id,snapshot_json FROM payout_reports WHERE id=?').get(id);
      if (!row) return sendJson(res,404,{error:'Отчёт не найден'});
      assertReportActive(db,id);
      const result = await require('./payout-report-telegram').sendWorkReport(db,{...withLifetime(enrichReportOrders(db,JSON.parse(row.snapshot_json))),id:row.id},admin,ctx.body);
      sendJson(res,200,result);
    } catch(e) {
      if (!e.statusCode) console.error('[payout-telegram]',e);
      sendJson(res,e.statusCode || 500,{error:e.statusCode ? e.message : 'Не удалось отправить отчёт. Проверьте рабочий чат перед повтором.',code:e.code});
    }
  });
  router.get('/api/payout-reports/:id/pdf', async (req, res, ctx) => {
    if (!requireAuth(['admin'])(req, res, ctx)) return;
    res.setHeader('Cache-Control', 'no-store');
    try {
      const id = positiveId(ctx.params.id);
      const row = db.prepare('SELECT id, snapshot_json FROM payout_reports WHERE id = ?').get(id);
      if (!row) return sendJson(res, 404, { error:'Отчёт не найден' });
      assertReportActive(db,id);
      const report = { ...enrichReportOrders(db,JSON.parse(row.snapshot_json)), id:row.id };
      const filename='HvostMarket_report_' + id + '.pdf';
      if(res.destroyed)return;
      await require('./payout-report-pdf').withPayoutPdfFile(report,async file=>{
        if(res.destroyed)return;
        const stat=await fs.promises.stat(file);
        if(res.destroyed)return;
        assertReportActive(db,id);
        res.writeHead(200, { 'Content-Type':'application/pdf', 'Content-Length':stat.size,
          'Content-Disposition':'attachment; filename="' + filename + '"' });
        await pipeline(fs.createReadStream(file),res);
      },{filename});
    } catch (e) {
      if(res.destroyed&&e.code==='ERR_STREAM_PREMATURE_CLOSE')return;
      if (!e.statusCode) console.error('[payout-pdf]', e);
      if (!res.destroyed&&!res.headersSent) sendJson(res, e.statusCode || 500, { error:e.statusCode ? e.message : 'Не удалось сформировать PDF. Попробуйте ещё раз или используйте печать отчёта.' });
    }
  });
  router.get('/api/payout-reports/recipients', handler((req, res, ctx) => {
    const role = ctx.query.role;
    const c = roleConfig(role);
    const recipients = db.prepare(`SELECT id, full_name, ${c.code} AS code, ${role==='manager'?'NULL':'payout_method'} AS payout_method FROM ${c.table} ORDER BY full_name`).all();
    sendJson(res, 200, { recipients });
  }));
  router.get('/api/payout-reports/bonuses',handler((req,res,ctx)=>{
    roleConfig(ctx.query.role);
    const bonuses=getBonuses(db,ctx.query.role,positiveId(ctx.query.recipient_id));
    sendJson(res,200,bonuses);
  }));
  // One administrator API for desktop, Telegram and MAX; no actual transfer.
  const manual=require('./manual-bonuses');
  const manualHandler=fn=>(req,res,ctx)=>{
    const admin=requireActiveAdmin(req,res,ctx);
    if(!admin)return;
    res.setHeader('Cache-Control','no-store');
    try{fn(req,res,ctx,admin);}catch(error){if(!error.statusCode)console.error('[manual-bonus]',error);sendJson(res,error.statusCode||500,{error:error.statusCode?error.message:'Не удалось обработать начисление'});}
  };
  router.get('/api/payout-reports/manual-bonuses/recipients',manualHandler((req,res,ctx)=>{
    sendJson(res,200,{recipients:manual.listRecipients(db)});
  }));
  router.get('/api/payout-reports/manual-bonuses',manualHandler((req,res,ctx)=>{
    const role=ctx.query.role,id=positiveId(ctx.query.recipient_id);
    sendJson(res,200,{history:manual.history(db,role,id),pending_total:manual.manualBonusTotals(db,role).get(id)?.pending||0});
  }));
  router.post('/api/payout-reports/manual-bonuses',manualHandler((req,res,ctx,admin)=>{
    sendJson(res,201,{ok:true,bonus:manual.createManualBonus(db,ctx.body,admin)});
  }));
  router.post('/api/payout-reports/manual-bonuses/void',manualHandler((req,res,ctx,admin)=>{
    sendJson(res,200,manual.voidManualBonus(db,ctx.body,admin));
  }));
  router.post('/api/payout-reports/manual-bonuses/paid',manualHandler((req,res,ctx,admin)=>{
    const b=ctx.body||{};
    if(b.confirm_transferred!==true)throw Object.assign(new Error('Подтвердите фактический перевод'),{statusCode:400});
    const result=manual.createManualBonusPayout(db,b.role,positiveId(b.manual_bonus_id),positiveId(b.recipient_id),positiveId(b.expected_amount),admin,{payout_method:b.payout_method});
    sendJson(res,201,{ok:true,...result});
  }));
  router.post('/api/payout-reports/bonus-payouts',handler((req,res,ctx,admin)=>{
    const b=ctx.body||{};
    if(b.confirm_transferred !== true) throw Object.assign(new Error('Подтвердите фактический перевод'),{statusCode:400});
    const result=createReferralBonusPayout(db,b.role,positiveId(b.manager_point_id),positiveId(b.recipient_id),positiveId(b.expected_amount),admin,{payout_method:b.payout_method});
    const report=withLifetime(result.report);
    sendJson(res,201,{...result,report,html:printableReport(report)});
  }));
  router.get('/api/payout-reports', handler((req, res, ctx) => {
    const role = ctx.query.role;
    roleConfig(role);
    const recipientId = ctx.query.recipient_id ? positiveId(ctx.query.recipient_id) : null;
    const reports = db.prepare(`SELECT id, recipient_id,
      (SELECT c.created_at FROM payout_cancelled_reports cr JOIN payout_cancellations c ON c.id=cr.cancellation_id WHERE cr.report_id=payout_reports.id) AS cancelled_at,
      COALESCE(payout_id,json_extract(snapshot_json,'$.bonus_payout_id')) AS payout_id,
      period_start, period_end, created_at,
      json_extract(snapshot_json, '$.recipient.name') AS recipient_name,
      json_extract(snapshot_json, '$.bonus_payout_id') AS bonus_payout_id,
      json_extract(snapshot_json, '$.payout_type') AS payout_type
      FROM payout_reports WHERE role = ? ${recipientId ? 'AND recipient_id = ?' : ''} ORDER BY id DESC LIMIT 100`).all(...(recipientId ? [role, recipientId] : [role]));
    sendJson(res, 200, { reports });
  }));
  router.post('/api/payout-reports/period', async (req, res, ctx) => {
    const admin=requireAuth(['admin'])(req,res,ctx);
    if(!admin)return;
    res.setHeader('Cache-Control','no-store');
    try{
      const b=ctx.body||{};
      const id=positiveId(b.recipient_id);
      roleConfig(b.role);
      validatePeriod(b.start,b.end);
      // A concurrent read transaction in DELETE journal mode may block a
      // checkout write. Only offload on a WAL database; never change its mode.
      if(b.save!==true&&db.JOURNAL_MODE==='wal'){
        const body=await require('./payout-period-preview').readPeriodPreview(db.DB_PATH,{
          role:b.role,id,start:b.start,end:b.end,metadata:metadata(b.metadata),
        });
        if(res.destroyed)return;
        if(!requireAuth(['admin'])(req,res,ctx))return;
        // Already serialized in the worker: do not parse and stringify it again.
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(body)});
        res.end(body);
        return;
      }
      let report=generatePeriodReport(db,b.role,id,b.start,b.end,b.metadata);
      if(b.save===true)report=saveReport(db,report,admin.id);
      report=withLifetime(report);
      sendJson(res,b.save===true?201:200,{report,html:printableReport(report)});
    }catch(error){
      if(!error.statusCode)console.error('[payout-period]',error);
      if(!res.destroyed&&!res.headersSent)sendJson(res,error.statusCode||500,{error:error.statusCode?error.message:'Не удалось сформировать отчёт'});
    }
  });
  router.post('/api/payout-reports/from-payout', handler((req, res, ctx, admin) => {
    const b = ctx.body || {};
    const report = withLifetime(enrichReportOrders(db,fromPayout(db, b.role, positiveId(b.payout_id), admin.id,b.payout_type || 'commission')));
    sendJson(res, 200, { report, html: printableReport(report) });
  }));
  router.get('/api/payout-reports/:id', handler((req, res, ctx) => {
    const id = positiveId(ctx.params.id);
    const row = db.prepare('SELECT id, snapshot_json FROM payout_reports WHERE id = ?').get(id);
    if (!row) return sendJson(res, 404, { error: 'Отчёт не найден' });
    assertReportActive(db,id);
    const report = { ...enrichReportOrders(db,JSON.parse(row.snapshot_json)), id: row.id };
    sendJson(res, 200, { report, html: printableReport(report) });
  }));
}
module.exports = { registerPayoutReportRoutes };
