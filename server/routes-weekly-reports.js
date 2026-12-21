// routes-weekly-reports.js — создание и скачивание управленческих отчётов.
'use strict';

const path = require('node:path');
const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth, requireActiveAdmin } = require('./routes-auth');
// Neither the comparison engine nor PDF/Excel report modules are needed
// while the HTTP server starts or serves checkout requests.
const readComparison = (...args) => require('./week-over-week').readComparison(...args);
const customPeriod = (...args) => require('./weekly-report').customPeriod(...args);
const listWeeklyReports = (...args) => require('./weekly-report').listWeeklyReports(...args);
const previousCompletedWeek = (...args) => require('./weekly-report').previousCompletedWeek(...args);
const {createArchiveDownload}=require('./weekly-report-archive.cjs');
const downloadArchive=createArchiveDownload({allow:()=>require('./site-health').canInspectPersistentStorage()});
const archiveRoot=()=>path.resolve(process.env.DATA_DIR||path.join(__dirname,'..','data'),'reports');
// Preserve the old 100-record archive window, without parsing all summary JSON.
function findArchivedReport(id){
  return Number.isSafeInteger(id)&&id>0?db.prepare('SELECT id,excel_file,pdf_file FROM (SELECT id,excel_file,pdf_file FROM weekly_reports ORDER BY week_start DESC LIMIT 100) WHERE id=?').get(id):null;
}

function safeRecord(record) {
  let summary = record.summary || {};
  if (!record.summary && record.summary_json) {
    try { summary = JSON.parse(record.summary_json); } catch (_) { summary = {}; }
  }
  const { summary_json, excel_file, pdf_file, ...rest } = record;
  return { ...rest, summary, has_excel: !!excel_file, has_pdf: !!pdf_file };
}

function registerWeeklyReportRoutes(router) {
  // Live, read-only business comparison, unlike the PDF/Excel generator.
  // A limited time window and city filtering keep the API lightweight.
  router.get('/api/weekly-reports/comparison', (req, res, ctx) => {
    if (!requireActiveAdmin(req, res, ctx)) return;
    const query=ctx.query||{};
    const rawOffset=String(query.offset ?? '0');
    if (!/^(0|[1-9][0-9]?)$/.test(rawOffset) || Number(rawOffset)>52)
      return sendJson(res,400,{error:'Можно сравнивать не более 52 завершённых недель назад'});
    const city=String(query.city||'').trim();
    if (city && !/^[a-zA-Z0-9_-]{1,64}$/.test(city))
      return sendJson(res,400,{error:'Некорректный код города'});
    const fields=['current_start','current_end','previous_start','previous_end'];
    const provided=fields.filter(key=>Object.prototype.hasOwnProperty.call(query,key));
    if(provided.length && provided.length!==fields.length)
      return sendJson(res,400,{error:'Укажите начало и конец обоих периодов'});
    const custom=provided.length ? Object.fromEntries(fields.map(key=>[key,query[key]])) : null;
    try {
      const comparison=readComparison({offset:Number(rawOffset),city,custom});
      res.setHeader('Cache-Control','private, no-store');
      sendJson(res,200,comparison);
    } catch(error) {
      if (error instanceof RangeError) return sendJson(res,400,{error:error.message});
      throw error;
    }
  });

  router.get('/api/weekly-reports', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const limit = Math.max(1, Math.min(100, Number(ctx.query.limit) || 30));
    sendJson(res, 200, {
      period: previousCompletedWeek(),
      reports: listWeeklyReports(limit).map(safeRecord),
    });
  });

  router.post('/api/weekly-reports', async (req, res, ctx) => {
    const admin = requireAuth(['admin'])(req, res, ctx);
    if (!admin) return;
    try {
      const body = ctx.body || {};
      if (!!body.start !== !!body.end) return sendJson(res,400,{error:'Укажите обе даты периода'});
      if (body.start && body.end) customPeriod(String(body.start),String(body.end));
      const account=db.prepare('SELECT telegram_chat_id FROM admins WHERE id=? AND active=1').get(admin.id);
      if (!account?.telegram_chat_id)
        return sendJson(res,409,{error:'Сначала подключите личный Telegram в кабинете администратора'});
      const params={...(body.start?{start:String(body.start),end:String(body.end)}:{}),
        skipTelegram:body.skip_telegram===true};
      const approval=await require('./report-approvals').requestReport(account.telegram_chat_id,'gdweek',params);
      if(!approval.ok)return sendJson(res,502,{error:approval.error});
      sendJson(res,202,{ok:true,pending_approval:true,message:approval.message});
    } catch(error) {
      const clientError=error instanceof RangeError;
      if(!clientError)console.error('[weekly-report] Ошибка запроса согласования:',error.message);
      sendJson(res,clientError?400:500,{error:clientError?error.message:'Не удалось запросить отчёт'});
    }
  });

  router.get('/api/weekly-reports/:id/download', async (req, res, ctx) => {
    if (!requireActiveAdmin(req, res, ctx)) return;
    const format = ctx.query.format === 'excel' ? 'excel' : 'pdf';
    const id=Number(ctx.params.id),record=findArchivedReport(id);
    if (!record) return sendJson(res, 404, { error: 'Отчёт не найден' });
    await downloadArchive(res,{root:archiveRoot(),record,format,authorize:()=>{
      if(!requireActiveAdmin(req,res,ctx))return false;
      const current=findArchivedReport(id),key=format==='excel'?'excel_file':'pdf_file';
      if(!current||current[key]!==record[key]){
        sendJson(res,409,{error:'Архив обновился. Повторите скачивание.'});return false;
      }
      return true;
    }});
  });
}

module.exports = { registerWeeklyReportRoutes };
