'use strict';

// Aggregated, privacy-safe Mini App reliability metrics. We never retain
// phone numbers, Telegram IDs, IP addresses, URLs, tokens, initData or
// client error messages. Clients can submit only strict enumerated labels.
const db = require('./db');
const {sendJson} = require('./http-utils');
const {requireActiveAdmin} = require('./routes-auth');
const {createDiagnosticWriter}=require('./miniapp-diagnostic-writer');

db.exec("CREATE TABLE IF NOT EXISTS miniapp_diagnostic_aggregate (" +
  "day TEXT NOT NULL,stage TEXT NOT NULL,result TEXT NOT NULL," +
  "code TEXT NOT NULL,platform TEXT NOT NULL,build TEXT NOT NULL," +
  "telegram_version TEXT NOT NULL,occurrences INTEGER NOT NULL DEFAULT 0," +
  "duration_sum_ms INTEGER NOT NULL DEFAULT 0," +
  "PRIMARY KEY(day,stage,result,code,platform,build,telegram_version))");
const STAGES=new Set(['startup','authorization','catalog','cabinet','network','recovery','runtime','payment']);
const RESULTS=new Set(['success','failure']);
const CODES=new Set(['ok','timeout','offline','network','server','forbidden','runtime','invalid_response','unknown']);
const PLATFORMS=new Set(['ios','android','desktop','unknown']);
const ALLOWED=new Set(['stage','result','code','platform','build','telegram_version','duration_ms']);
// Global admission rate limiting for public, anonymous telemetry (not per user).
let windowStart=0, windowEvents=0;
const diagnosticWriter=createDiagnosticWriter(db.DB_PATH,{
  maintenance:require('./maintenance-gate').maintenanceGate,
  // The health sampler already owns all probes. Never start a probe merely
  // because a telemetry event arrived; the lazy import avoids a startup cycle.
  optionalWritesPaused:()=>require('./site-health').optionalAnalyticsPaused(),
});
const MAX_CLIENT_BATCH=8;
function validDiagnosticEvents(body){
  // A legacy object is still a valid single event. A batch must contain
  // exactly one key and every entry must pass the same strict allow-list.
  if(body&&typeof body==='object'&&!Array.isArray(body)&&Object.hasOwn(body,'events')){
    if(Object.keys(body).length!==1||!Array.isArray(body.events)||
       body.events.length<1||body.events.length>MAX_CLIENT_BATCH)return null;
    const events=body.events.map(validPayload);
    return events.every(Boolean)?events:null;
  }
  const event=validPayload(body);
  return event?[event]:null;
}
function validPayload(body){
  if (!body || typeof body!=='object' || Array.isArray(body) ||
      Object.keys(body).some(k=>!ALLOWED.has(k)))return null;
  const {stage,result,code,platform,build,telegram_version,duration_ms}=body;
  if (![STAGES.has(stage),RESULTS.has(result),CODES.has(code),PLATFORMS.has(platform)].every(Boolean))return null;
  if(typeof build!=='string'||!/^[a-zA-Z0-9._-]{1,40}$/.test(build))return null;
  if(typeof telegram_version!=='string'||!/^(?:unknown|[0-9.]{1,20})$/.test(telegram_version))return null;
  if(!Number.isInteger(duration_ms)||duration_ms<0||duration_ms>120000)return null;
  return {stage,result,code,platform,build,telegram_version,duration_ms};
}
function registerMiniAppDiagnosticRoutes(router,{writer=diagnosticWriter}={}) {
  router.post('/api/miniapp/diagnostics',async(req,res,ctx)=>{
    const events=validDiagnosticEvents(ctx.body);
    if(!events)return sendJson(res,400,{error:'Некорректная диагностическая метрика'});
    const now=Date.now();
    if(now-windowStart>=60000){windowStart=now;windowEvents=0;}
    // Rate limit events, not HTTP requests: batching must never multiply
    // the previous admission limit.
    if(windowEvents+events.length>1200)return sendJson(res,429,{error:'Превышен лимит телеметрии'});
    windowEvents+=events.length;
    const day=new Date(now).toISOString().slice(0,10);
    try{
      if(events.length===1)await writer.enqueue({day,...events[0]});
      else await writer.enqueueBatch(events.map(event=>({day,...event})));
    }catch(error){
      // A stalled volume must not allow an unbounded telemetry queue, nor
      // return success for a batch that was not durably committed.
      return sendJson(res,503,{error:'Диагностические данные временно не сохранены'});
    }
    sendJson(res,200,{ok:true});
  });
  router.get('/api/miniapp/diagnostics-summary',(req,res,ctx)=>{
    if(!requireActiveAdmin(req,res,ctx))return;
    const rows=db.prepare(
      "SELECT day,stage,result,code,platform,build,telegram_version,occurrences,"+
      "duration_sum_ms FROM miniapp_diagnostic_aggregate "+
      "WHERE day>=date('now','-6 days') ORDER BY day DESC,occurrences DESC LIMIT 250"
    ).all();
    const totals=db.prepare(
      "SELECT SUM(CASE WHEN stage='startup' AND result='success' THEN occurrences ELSE 0 END) AS successful_launches,"+
      "SUM(CASE WHEN result='failure' THEN occurrences ELSE 0 END) AS reported_errors,"+
      "SUM(occurrences) AS events FROM miniapp_diagnostic_aggregate WHERE day>=date('now','-6 days')"
    ).get();
    sendJson(res,200,{range:'7d',summary:{
      successful_launches:Number(totals.successful_launches||0),
      reported_errors:Number(totals.reported_errors||0),
      events:Number(totals.events||0),
    },rows});
  });
}
module.exports={registerMiniAppDiagnosticRoutes,validPayload,validDiagnosticEvents,
  diagnosticWriterStats:()=>diagnosticWriter.snapshot(),
  enqueueQrAnalyticsEvent:diagnosticWriter.enqueueQrEvent,
  enqueueSampleQrScan:diagnosticWriter.enqueueSampleScan};
