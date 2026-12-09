// backup.js — резервное копирование базы данных на почту компании.
// Создаёт консистентный снимок базы через SQL-команду VACUUM INTO
// не чаще раза в сутки после последней успешной отправки. Перезапуск
// Node.js не вызывает повторный бэкап, если предыдущий уже свежий.
// и отправляет вложением на BACKUP_EMAIL (или BUSINESS_COPY_EMAIL, если
// отдельный адрес для бэкапов не задан).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTemporaryBackupWorkspace, sendTemporaryBackup } = require('./backup-temp-storage');
const { createDatabaseSnapshot } = require('./database-snapshot');
const { createBackupScheduleStore } = require('./backup-schedule-storage');
const { trackAsync } = require('./runtime-diagnostics');
const db = require('./db');
const { sendEmail } = require('./email');
const { getRestorePaths, validateDatabaseFile } = require('./database-restore');

const BACKUP_EMAIL = process.env.BACKUP_EMAIL || process.env.BUSINESS_COPY_EMAIL || '';
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // раз в сутки
const BACKUP_START_DELAY_MS = 2 * 60 * 1000;
const BACKUP_RETRY_MS = 60 * 60 * 1000;
// After the initial safety snapshot, target 03:00 Krasnoyarsk (20:00 UTC).
const BACKUP_NIGHT_UTC_HOUR = 20;
const BACKUP_MIN_SUCCESS_GAP_MS = 20 * 60 * 60 * 1000;

// The single successful-send timestamp lives in persistent SQLite /data.
// A deploy or crash must not reset the daily SMTP/snapshot budget.
db.exec(`CREATE TABLE IF NOT EXISTS backup_email_schedule (
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_attempt_at TEXT,
  last_success_at TEXT
)`);

// Health diagnostics reuse the state already read or written by the backup job.
let cachedBackupSchedule=null;
let cachedBackupScheduleAt=null;
function rememberBackupSchedule(schedule){
  cachedBackupSchedule={last_attempt_at:schedule.last_attempt_at||null,
    last_success_at:schedule.last_success_at||null};
  cachedBackupScheduleAt=new Date().toISOString();
}
const backupScheduleStore=createBackupScheduleStore(db.DB_PATH);
async function backupScheduleState() {
  const schedule=await backupScheduleStore.read();
  rememberBackupSchedule(schedule);
  return schedule;
}
async function markBackupAttempt() {
  rememberBackupSchedule(await backupScheduleStore.markAttempt(new Date().toISOString()));
}
async function markBackupSuccess() {
  rememberBackupSchedule(await backupScheduleStore.markSuccess(new Date().toISOString()));
}
function nextNightBackupAt(earliestAt) {
  const dayMs=24*60*60*1000;
  const startOfDay=Math.floor(earliestAt/dayMs)*dayMs;
  const candidate=startOfDay+BACKUP_NIGHT_UTC_HOUR*60*60*1000;
  return candidate < earliestAt ? candidate+dayMs : candidate;
}
function nextBackupDelay(state = {}, nowMs = Date.now()) {
  const sentAt=Date.parse(state.last_success_at||'');
  const attemptedAt=Date.parse(state.last_attempt_at||'');
  // New installations still get their initial safety copy immediately.
  // If a later copy fails, retry hourly rather than waiting another day.
  if (!Number.isFinite(sentAt) ||
      (Number.isFinite(attemptedAt) && attemptedAt > sentAt)) {
    const retryWait=Number.isFinite(attemptedAt)
      ?attemptedAt+BACKUP_RETRY_MS-nowMs : 0;
    return Math.max(BACKUP_START_DELAY_MS,retryWait);
  }
  const allowedAt=Math.max(sentAt+BACKUP_MIN_SUCCESS_GAP_MS,
    Number.isFinite(attemptedAt)?attemptedAt+BACKUP_RETRY_MS:0);
  const nightlyAt=nextNightBackupAt(allowedAt);
  // If an instance missed the night window during restart, catch up once.
  return Math.max(BACKUP_START_DELAY_MS,nightlyAt-nowMs);
}

let backupInFlight = null;
// Timings only. Dates of attempts and successful backups stay in SQLite.
let backupDiagnostics = {phase:'idle',started_at:null,finished_at:null,
  result:null,duration_ms:null,snapshot_ms:null,email_ms:null,size_kb:null};
function getBackupRuntimeStatus(includeSchedule=true) {
  // Diagnostics must not perform blocking SQLite reads.
  const schedule=includeSchedule===true||includeSchedule==='cached'?cachedBackupSchedule||{}:{};
  return {configured:Boolean(BACKUP_EMAIL),running:backupDiagnostics.phase!=='idle',
    ...backupDiagnostics,
    last_attempt_at:schedule.last_attempt_at||null,
    last_success_at:schedule.last_success_at||null,
    schedule_known:cachedBackupSchedule!==null,
    schedule_checked_at:cachedBackupScheduleAt,
    last_success_at_cached:cachedBackupSchedule?.last_success_at||null,
    next_due_at:includeSchedule&&BACKUP_EMAIL&&cachedBackupSchedule!==null
      ?new Date(Date.now()+nextBackupDelay(schedule)).toISOString():null,
  };
}
async function performDatabaseBackup() {
  if (!BACKUP_EMAIL) {
    console.warn('Резервное копирование пропущено: не задан BACKUP_EMAIL или BUSINESS_COPY_EMAIL');
    return { ok: false, skipped: true };
  }

  let workspace;
  let tempPath;
  const startedAt = Date.now();
  let successful=false;
  backupDiagnostics={phase:'preparing',started_at:new Date(startedAt).toISOString(),
    finished_at:null,result:null,duration_ms:null,snapshot_ms:null,email_ms:null,size_kb:null};
  try {
    workspace = await createTemporaryBackupWorkspace();
    tempPath = workspace.path;
    console.log('[backup] Snapshot started at ' + new Date(startedAt).toISOString());
    try { await markBackupAttempt(); }
    catch (error) { console.warn('[backup] Не удалось сохранить время попытки:', error.code || 'unknown'); }
    // VACUUM INTO — создаёт полноценный, консистентный снимок базы отдельным
    // файлом прямо средствами SQLite, безопасно при параллельной работе сервера.
    backupDiagnostics.phase='snapshot';
    const snapshotStart=Date.now();
    await createDatabaseSnapshot(db.DB_PATH, tempPath);
    backupDiagnostics.snapshot_ms=Date.now()-snapshotStart;
    // Keep the SQLite file on disk and stream Base64 chunks to SMTP. The
    // snapshot is not copied into the Node.js heap on a small Amvera plan.
    const stat = await fs.promises.stat(tempPath);
    const sizeKb = Math.round(stat.size / 1024);
    backupDiagnostics.size_kb=sizeKb;

    const today = new Date().toLocaleDateString('ru-RU');
    backupDiagnostics.phase='sending';
    const emailStart=Date.now();
    const result = await sendEmail({
      to: BACKUP_EMAIL,
      subject: 'Резервная копия базы Тайга — ' + today,
      text: 'Во вложении — резервная копия базы данных сайта на ' + today + ' (размер ~' + sizeKb + ' КБ).\n\n' +
            'Это автоматическое письмо, отвечать на него не нужно. Файл можно открыть любой программой для просмотра SQLite (например, DB Browser for SQLite).',
      attachments: [{ filename: 'taiga-backup-' + today.replace(/\./g, '-') + '.db', filePath: tempPath, contentType: 'application/x-sqlite3' }],
    });
    backupDiagnostics.email_ms=Date.now()-emailStart;
    successful=!!result.ok;

    if (result.ok) {
      try { await markBackupSuccess(); }
      catch (error) { console.warn('[backup] Не удалось сохранить время успешной отправки:', error.code || 'unknown'); }
      console.log('Резервная копия базы отправлена на почту (' + sizeKb + ' КБ)');
    } else {
      console.error('Не удалось отправить резервную копию:', result.error || 'неизвестная ошибка');
    }
    return result;
  } catch (e) {
    console.error('Ошибка создания резервной копии:', e.message);
    return { ok: false, error: e.message };
  } finally {
    if (workspace) await workspace.cleanup().catch(() => {});
    backupDiagnostics.phase='idle';
    backupDiagnostics.finished_at=new Date().toISOString();
    backupDiagnostics.duration_ms=Date.now()-startedAt;
    backupDiagnostics.result=successful?'success':'failed';
    console.log('[backup] Snapshot attempt finished in ' + (Date.now() - startedAt) + ' ms');
  }
}

// Manual and scheduled copies share a single snapshot + SMTP send. This
// prevents duplicate mail and overlapping memory use after a restart.
function sendDatabaseBackup() {
  if (backupInFlight) return backupInFlight;
  backupInFlight = trackAsync('database_backup', performDatabaseBackup)
    .finally(() => { backupInFlight = null; });
  return backupInFlight;
}

function createBackupScheduler({
  readState = backupScheduleState,
  send = sendDatabaseBackup,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  enabled = Boolean(BACKUP_EMAIL),
} = {}) {
  let started=false,timer=null,generation=0,tickInFlight=null;
  function current(epoch){return started&&generation===epoch;}
  async function scheduleNext(epoch,observed) {
    if(!current(epoch))return;
    let delay=BACKUP_START_DELAY_MS;
    try{delay=nextBackupDelay(observed===undefined?await readState():observed,now());}
    catch(error){console.warn('[backup] Не удалось прочитать расписание:',error.code||'unknown');}
    if(!current(epoch))return;
    timer=setTimer(()=>{
      if(!current(epoch))return;
      timer=null;
      return runTick(epoch);
    },delay);
    timer?.unref?.();
  }
  async function runTick(epoch) {
    if(!current(epoch)||tickInFlight)return;
    let observed;
    const job=(async()=>{
      try{
        const state=await readState();
        if(!current(epoch))return;
        if(nextBackupDelay(state,now())<=BACKUP_START_DELAY_MS)await send();
        else observed=state;
      }catch(error){console.warn('[backup] Фоновая отправка не удалась:',error.code||error.message);}
    })();
    tickInFlight=job;
    try{await job;}
    finally{
      if(tickInFlight===job)tickInFlight=null;
      if(current(epoch))await scheduleNext(epoch,observed);
    }
  }
  return {
    async start(){
      if(!enabled||started)return;
      started=true;
      const epoch=++generation;
      if(tickInFlight)await tickInFlight;
      await scheduleNext(epoch);
    },
    stop(){
      started=false;
      generation++;
      if(timer)clearTimer(timer);
      timer=null;
    }
  };
}
const scheduledBackup = createBackupScheduler();
function stopBackups(){scheduledBackup.stop();}
function scheduleBackups() {
  if (!BACKUP_EMAIL) {
    console.warn('Автоматическое резервное копирование выключено — не задан BACKUP_EMAIL/BUSINESS_COPY_EMAIL');
    return;
  }
  void scheduledBackup.start().catch(error=>console.warn('[backup] Не удалось запустить расписание:',error.code||error.message));
  console.log('Резервное копирование базы настроено: по факту последней успешной отправки, раз в сутки на ' + BACKUP_EMAIL);
}

function registerBackupRoutes(router) {
  const { sendJson } = require('./http-utils');
  const { requireAuth, requireSuperAdmin } = require('./routes-auth');
  // POST /api/backup/run — админ может запустить резервное копирование вручную, не дожидаясь суток
  router.post('/api/backup/run', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const result = await sendDatabaseBackup();
    sendJson(res, result.ok ? 200 : 500, result);
  });

  // GET /api/backup/download — прямое скачивание файла базы в браузер, без
  // почты (не зависит от BACKUP_EMAIL/SMTP — работает всегда). Тот же
  // безопасный снимок через VACUUM INTO, что и у email-версии выше, просто
  // отдаётся сразу как файл. Удобно перед заливкой новой версии сайта —
  // один клик в админке, файл сразу на компьютере.
  router.get('/api/backup/download', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    try {
      await sendTemporaryBackup(res,{
        stamp,
        createSnapshot:(tempPath,signal)=>trackAsync('database_snapshot_download', () =>
          createDatabaseSnapshot(db.DB_PATH,tempPath,{signal})),
      });
    } catch (e) {
      if(res.destroyed&&e.code==='ERR_STREAM_PREMATURE_CLOSE')return;
      console.error('[backup] Не удалось создать бэкап для скачивания:', e.message);
      if (!res.destroyed&&!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Не удалось создать бэкап: ' + e.message }));
      }
    }
  });

  // POST /api/backup/restore — супер-админ загружает файл SQLite целиком.
  // Открытую базу здесь не заменяем: проверяем файл, создаём страховочную
  // копию текущего состояния и кладём загрузку в pending. После ответа
  // процесс завершается; на следующем запуске database-restore.js установит
  // pending-файл до открытия основного SQLite-соединения.
  router.post('/api/backup/restore', async (req, res, ctx) => {
    const payload = ctx.authenticatedPayload || requireSuperAdmin(req, res, ctx);
    if (!payload) return;

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/octet-stream' && contentType !== 'application/x-sqlite3') {
      return sendJson(res, 415, { error: 'Загрузите файл базы данных в формате .db' });
    }
    if (!ctx.rawBody || ctx.rawBody.length < 100) {
      return sendJson(res, 400, { error: 'Файл базы данных пуст или повреждён' });
    }

    const paths = getRestorePaths();
    const uploadPath = path.join(paths.dataDir, 'restore-upload-' + Date.now() + '.db');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safetyBackupPath = path.join(paths.dataDir, 'taiga-before-restore-' + stamp + '-' + randomUUID() + '.db');

    try {
      fs.mkdirSync(paths.dataDir, { recursive: true });
      fs.writeFileSync(uploadPath, ctx.rawBody, { mode: 0o600 });
      validateDatabaseFile(uploadPath);

      await createDatabaseSnapshot(db.DB_PATH, safetyBackupPath);
      if (fs.existsSync(paths.pending)) fs.unlinkSync(paths.pending);
      fs.renameSync(uploadPath, paths.pending);

      sendJson(res, 202, {
        ok: true,
        message: 'Файл проверен. База будет восстановлена после перезапуска приложения.',
        safety_backup: path.basename(safetyBackupPath),
      });
      res.once('finish', () => {
        setTimeout(() => process.exit(0), 800);
      });
    } catch (e) {
      console.error('[backup] Не удалось подготовить восстановление:', e.message);
      try { if (fs.existsSync(uploadPath)) fs.unlinkSync(uploadPath); } catch (_) {}
      try { if (fs.existsSync(paths.pending)) fs.unlinkSync(paths.pending); } catch (_) {}
      sendJson(res, 400, { error: 'Не удалось восстановить базу: ' + e.message });
    }
  });
}

module.exports = {
  sendDatabaseBackup, scheduleBackups, stopBackups, getBackupRuntimeStatus,
  refreshBackupSchedule:backupScheduleState,
  registerBackupRoutes,
  createBackupScheduler, nextBackupDelay, BACKUP_INTERVAL_MS,
  BACKUP_START_DELAY_MS, BACKUP_RETRY_MS,
  BACKUP_NIGHT_UTC_HOUR, BACKUP_MIN_SUCCESS_GAP_MS, nextNightBackupAt,
};
