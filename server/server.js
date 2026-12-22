// server.js — точка входа. Отдаёт статические файлы сайта и обслуживает API.
// Запуск: node server/server.js  (или через npm start, см. package.json)
'use strict';
const {captureStartupMemory}=require('./container-memory');
captureStartupMemory('before_db');

// Отложенную замену базы выполняем раньше любых импортов, которые открывают
// db.js. Загруженный файл проверяется на предыдущем запуске, после чего
// сервер перезапускается и устанавливает его до открытия SQLite-соединения.
require('./database-restore').applyPendingDatabaseRestore();
// Inert unless an operator explicitly schedules an offline journal change.
// Must run before any module opens the live database or starts HTTP.
require('./sqlite-journal-maintenance').maybeMigrateJournalAtBoot();

const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { recordApiRequest } = require('./api-performance');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { createStaticCache, uploadedImageResponse } = require('./static-cache');
const {redirect:redirectVerifiedPublicImage}=require('./public-media-redirect.cjs');
const {launchProbe}=require('./miniapp-launch-probe');
const { installGracefulShutdown } = require('./graceful-shutdown');

const { Router, readBinaryBody, parseJsonBody, sendJson } = require('./http-utils');
const { registerAuthRoutes, requireSuperAdmin } = require('./routes-auth');
const { registerTelegramConnectionRoutes } = require('./routes-telegram-connections');
const { registerMiniAppRoutes } = require('./routes-miniapp');
const { registerMiniAppDiagnosticRoutes } = require('./miniapp-diagnostics');
const { registerMiniAppAdminRegistrationRoutes } = require('./routes-miniapp-admin-registration');
const { registerMiniAppAdminWarehouseRoutes } = require('./routes-miniapp-admin-warehouse');
const { registerNotificationPreferenceRoutes } = require('./routes-notification-preferences');
const { registerBusinessFounderRoutes } = require('./routes-business-founders');
const { registerProductRoutes } = require('./routes-products');
const { registerGiftRoutes } = require('./routes-gifts');
const { registerQrAnalyticsRoutes } = require('./routes-qr-analytics');
const { registerQrWeeklyTelegramRoutes } = require('./qr-weekly-telegram');
const { registerSampleQrRoutes } = require('./routes-sample-qr');
const { registerReviewRoutes } = require('./routes-reviews');
const { registerPartnerRoutes } = require('./routes-partners');
const { registerManagerRoutes } = require('./routes-managers');
const { registerOrderRoutes } = require('./routes-orders');
const { registerPaymentRoutes,getHostedPaymentSeed } = require('./routes-payment');
const {codeValid:hostedCodeValid,hostedDirectPayment,renderHandoff,sendPaymentHtml}=require('./hosted-direct-payment');
const { registerWarehouseRoutes } = require('./routes-warehouse');
const { registerStockMovementRoutes } = require('./routes-stock-movements');
const { registerCustomerRestockRoutes } = require('./customer-restock-requests');
const { registerWarehouseKeeperRoutes } = require('./routes-warehouse-keepers');
const { registerOwnerRoutes } = require('./routes-owners');
const { registerCustomerRoutes } = require('./routes-customers');
const { registerSettingsRoutes } = require('./routes-settings');
const { registerNewsRoutes } = require('./routes-news');
const { registerBackupRoutes } = require('./backup');
const { registerLaunchTaskRoutes } = require('./routes-launch-tasks');
const { registerBacklogRoutes } = require('./routes-backlog');
const { registerPayoutReportRoutes } = require('./routes-payout-reports');
const { registerPartnerLeadRoutes } = require('./routes-partner-leads');
const { registerAdminReferralRoutes } = require('./routes-admin-referrals');
const { registerWinbackRoutes } = require('./winback');
const { registerEconomicsRoutes } = require('./routes-economics');
const { registerCompactFinanceRoutes } = require('./routes-finance-compact');
const { registerExpenseDocumentRoutes } = require('./expense-documents');
const { registerAuditRoutes } = require('./routes-audit');
const { registerPublicMessageRoutes } = require('./routes-public-messages');
const { registerMaxWebhookRoutes } = require('./routes-max-webhook');
const { registerMaxMiniAppRoutes } = require('./max-miniapp');
const { registerMaxAdminRoutes } = require('./routes-max-admin');
const { registerAdminPointWorkspaceRoutes } = require('./routes-admin-point-workspace');
const { registerAdminReportCenterRoutes } = require('./routes-admin-report-center');
const { registerWeeklyReportRoutes } = require('./routes-weekly-reports');
const { registerTaskRoutes } = require('./routes-tasks');
const { registerTaskPageRoutes } = require('./routes-task-page');
const { registerMiniAppTaskRoutes, ensureTaskAccountBindings } = require('./routes-miniapp-tasks');
const { registerMiniAppManagerMessageRoutes } = require('./miniapp-manager-messages');
const { registerOperationsRoutes } = require('./routes-operations');
const { registerSiteHealthRoutes, startHealthWatcher, stopHealthWatcher, setStaticCacheStatsReader } = require('./site-health');
const {maintenanceGate}=require('./maintenance-gate');
const {automaticTierReviewEnabled,dailyTierReviewEnabled}=require('./partner-tier-policy');
const { registerPointLaunchRoutes } = require('./routes-point-launch');
const { registerPointEquipmentRoutes } = require('./routes-point-equipment');
const { registerPartnerClubRoutes } = require('./routes-partner-club');
captureStartupMemory('after_imports');

require('./seed-bootstrap').runVersionedSeed(); // повторно применяем только после изменения seed.js
// Historical meeting imports are only loaded when their migration versions are missing.
require('./task-seed-bootstrap').runPendingTaskSeeds();
ensureTaskAccountBindings();
// Страницы партнёрских салонов дополнительно сохраняются отдельным снимком
// в /data и при необходимости восстанавливаются до запуска HTTP-сервера.
require('./salon-page-storage').initializeSalonPagePersistence();

// Daily tier timer is owned by the HTTP server lifecycle.
let partnerTierReviewTimer = null;
let partnerTierReviewEnabled=false;
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const hostedPayTemplate=fs.readFileSync(path.join(PUBLIC_DIR,'pay.html'),'utf8');
// Тот же путь, что и в routes-products.js — фото товаров живут в постоянном
// хранилище (DATA_DIR), не внутри public/, которая пересобирается заново
// при каждом деплое. См. подробный комментарий там же.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const router = new Router();
registerAuthRoutes(router);
registerTelegramConnectionRoutes(router);
registerMiniAppRoutes(router);
registerMiniAppDiagnosticRoutes(router);
registerMiniAppAdminRegistrationRoutes(router);
registerMiniAppAdminWarehouseRoutes(router);
registerNotificationPreferenceRoutes(router);
registerBusinessFounderRoutes(router);
registerProductRoutes(router);
registerGiftRoutes(router);
registerQrAnalyticsRoutes(router);
registerQrWeeklyTelegramRoutes(router);
registerSampleQrRoutes(router);
registerReviewRoutes(router);
registerPartnerRoutes(router);
registerManagerRoutes(router);
registerOrderRoutes(router);
registerPaymentRoutes(router);
registerWarehouseRoutes(router);
registerStockMovementRoutes(router);
registerCustomerRestockRoutes(router);
registerWarehouseKeeperRoutes(router);
registerOwnerRoutes(router);
registerCustomerRoutes(router);
registerSettingsRoutes(router);
registerNewsRoutes(router);
registerBackupRoutes(router);
registerLaunchTaskRoutes(router);
registerBacklogRoutes(router);
registerPayoutReportRoutes(router);
registerPartnerLeadRoutes(router);
registerAdminReferralRoutes(router);
registerWinbackRoutes(router);
registerEconomicsRoutes(router);
registerCompactFinanceRoutes(router);
registerExpenseDocumentRoutes(router);
registerAuditRoutes(router);
registerPublicMessageRoutes(router);
registerMaxWebhookRoutes(router);
registerMaxMiniAppRoutes(router);
registerMaxAdminRoutes(router);
registerAdminPointWorkspaceRoutes(router);
registerAdminReportCenterRoutes(router);
registerWeeklyReportRoutes(router);
registerTaskRoutes(router);
registerTaskPageRoutes(router);
registerMiniAppTaskRoutes(router);
registerMiniAppManagerMessageRoutes(router);
registerOperationsRoutes(router);
registerSiteHealthRoutes(router);
registerPointLaunchRoutes(router);
registerPointEquipmentRoutes(router);
registerPartnerClubRoutes(router);

const staticCache = createStaticCache(PUBLIC_DIR);
setStaticCacheStatsReader(staticCache.stats,staticCache.pruneIdle);
captureStartupMemory('routes_ready');
// Image/file POST bodies are base64 encoded and can hold tens of megabytes
// until conversion completes. Admit only one such request per Node process.
let activeHeavyUploads = 0;
function isHeavyUpload(method, pathname) {
  return method === 'POST' && (pathname === '/api/products/upload-image' ||
    /^\/api\/points\/[^/]+\/salon-photos\/?$/.test(pathname) ||
    /^\/api\/expenses\/\d+\/documents\/?$/.test(pathname));
}

function serveStatic(req, res, pathname) {
  if(redirectVerifiedPublicImage(req,res,pathname))return;
  const decoded = decodeURIComponent(pathname);
  // Фото товаров — особый случай: физически лежат в постоянном хранилище
  // (DATA_DIR/uploads), а не в public/images/uploads, но по URL для сайта
  // и админки должны выглядеть так же, как обычный статический файл — чтобы
  // не переписывать пути во всех местах, где они уже сохранены в базе.
  let filePath;
  if (decoded.startsWith('/images/uploads/')) {
    filePath = path.join(UPLOADS_DIR, decoded.slice('/images/uploads/'.length));
    if (!filePath.startsWith(UPLOADS_DIR)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
  } else {
    filePath = path.join(PUBLIC_DIR, decoded);
    // Защита от выхода за пределы public/ через '../'
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
  }
  if (pathname === '/' || pathname === '') filePath = path.join(PUBLIC_DIR, 'index.html');

  // Extra restrictions apply ONLY to the optional empty analytics frame.
  if(filePath===path.join(PUBLIC_DIR,'analytics-metrika-frame.html')){
    res.setHeader('Content-Security-Policy',"sandbox allow-scripts; frame-ancestors https://xn--80adktilqfjfx.xn--p1ai");
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
  }
  fs.stat(filePath, async (err, stat) => {
    if (err || !stat.isFile()) {
      const notFoundPath = path.join(PUBLIC_DIR, '404.html');
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(notFoundPath)
        .on('error', () => res.end('Страница не найдена'))
        .pipe(res);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    // Uploaded originals can be large and must not fill the asset memory cache.
    if (decoded.startsWith('/images/uploads/')) {
      const isPublishedImage=['.jpg','.jpeg','.png','.webp','.gif'].includes(ext)&&
        !path.basename(filePath).startsWith('tmp-');
      const result=isPublishedImage?uploadedImageResponse(stat,req,MIME[ext]||'application/octet-stream'):
        {status:200,headers:{'Content-Type':MIME[ext]||'application/octet-stream','Cache-Control':'no-cache'}};
      res.writeHead(result.status,result.headers);
      if (result.status===304||req.method === 'HEAD') return res.end();
      const stream=fs.createReadStream(filePath);
      stream.on('error',error=>{if(!res.destroyed)res.destroy(error);});
      res.once('close',()=>stream.destroy());
      stream.pipe(res);
      return;
    }
    try {
      const result = await staticCache.responseAsync(filePath, req, MIME[ext] || 'application/octet-stream', stat);
      res.writeHead(result.status, result.headers);
      if (result.status === 304 || req.method === 'HEAD') return res.end();
      if (result.streamPath) {
        const stream = fs.createReadStream(result.streamPath);
        stream.on('error', (error) => { if (!res.destroyed) res.destroy(error); });
        stream.pipe(res);
      } else {
        res.end(result.body);
      }
    } catch (error) {
      res.writeHead(500, { 'Cache-Control': 'no-store' });
      res.end('Не удалось загрузить страницу');
    }
  });
}

// Домены-псевдонимы (например, латинское написание для тех, кто не может
// переключить раскладку) — перенаправляются на основной домен. Так проще для
// SEO, чем показывать один и тот же сайт на двух доменах одновременно.
const CANONICAL_HOST = process.env.CANONICAL_HOST || 'xn--80adktilqfjfx.xn--p1ai'; // хвостмаркет.рф
const ALIAS_HOSTS = (process.env.ALIAS_HOSTS || 'xn----7sbal3ajopsm.xn--p1ai,www.xn----7sbal3ajopsm.xn--p1ai,taiga-feed.ru,www.taiga-feed.ru')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

const server = http.createServer(async (req, res) => {
  const hostHeader = (req.headers.host || '').split(':')[0].toLowerCase();
  // Перенаправляем браузерные переходы, сохраняя старые POST-адреса
  // вебхуков ЮKassa и ботов до обновления настроек интеграций.
  if (ALIAS_HOSTS.includes(hostHeader) && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(301, { Location: `https://${CANONICAL_HOST}${req.url}` });
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  // Private synthetic Telegram ingress probe. Authenticate before reading
  // any body; never dispatch this path through the live bot or generic parser.
  if(pathname==='/api/telegram/webhook-preflight')
    return require('./telegram-webhook-preflight.cjs').handleProbe(req,res,url);
  if(launchProbe.handleHttp(req,res,url))return;
  launchProbe.observeMain(req,res,url);
  const query = Object.fromEntries(url.searchParams.entries());

  // CORS — на случай если фронтенд когда-нибудь будет обращаться с другого домена
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // Public, read-only gate for both QR generators. No DB access or payment writes.
  if (req.method === 'GET' && pathname === '/api/product-qr-route') {
    res.setHeader('Cache-Control', 'no-store');
    return sendJson(res, 200, { independent: process.env.HVOSTMARKET_INDEPENDENT_PRODUCT_QR === '1' });
  }

  if(req.method==='GET'&&pathname==='/pay.html'&&url.searchParams.getAll('order').length===1&&hostedCodeValid(query.order)){
    let seed=null;try{seed=getHostedPaymentSeed(query.order);}catch(_){}
    if(seed)hostedDirectPayment.note('native_pages');
    return sendPaymentHtml(res,renderHandoff(hostedPayTemplate,query.order,seed));
  }

  if (pathname.startsWith('/api/')) {
    const startedAt = performance.now();
    const match = router.match(req.method, pathname);
    // Use registered route templates, never user-supplied paths, in admin metrics.
    res.once('finish', () => recordApiRequest(
      `${req.method} ${match ? match.routePath : '/api/*'}`,
      performance.now() - startedAt, res.statusCode));
    if (!match) return sendJson(res, 404, { error: 'Маршрут не найден' });
    const heavyUpload = isHeavyUpload(req.method, pathname);
    if (heavyUpload && activeHeavyUploads >= 1) {
      // Reject before reading another 10–22 MiB JSON body.
      res.setHeader('Retry-After', '3');
      req.resume();
      return sendJson(res, 503, { error: 'Загрузка файла занята. Повторите попытку через несколько секунд.' });
    }
    if (heavyUpload) activeHeavyUploads++;
    try {
      let body = {};
      let rawBody = null;
      let authenticatedPayload = null;
      if (req.method === 'POST' && pathname === '/api/backup/restore') {
        // Проверяем права ДО чтения крупного файла в память. Восстановление
        // доступно только супер-администратору.
        authenticatedPayload = requireSuperAdmin(req, res, { params: match.params, query, body: {} });
        if (!authenticatedPayload) return;
        rawBody = await readBinaryBody(req, 100 * 1024 * 1024);
      } else if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
        body = await parseJsonBody(req);
      }
      await match.handler(req, res, { params: match.params, query, body, rawBody, authenticatedPayload });
    } catch (e) {
      const status = e.statusCode || 500;
      if (!res.destroyed && !res.headersSent)
        sendJson(res, status, { error: e.message || 'Внутренняя ошибка сервера' });
    } finally {
      if (heavyUpload) activeHeavyUploads--;
    }
    return;
  }

  // QR на товаре открывает лёгкую карточку покупки. Старые уже напечатанные
  // QR вида /?ref=X&product=Y продолжают работать через временный редирект.
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/' && query.product && query.ref) {
    res.writeHead(302, { Location: '/p/' + encodeURIComponent(query.ref) + '/' + encodeURIComponent(query.product) });
    res.end();
    return;
  }
  // Friendly name-based task URLs. A predictable path is NOT an access key:
  // all task data is still protected by the profile-specific capability token.
  // The token is supplied on first activation and kept on the user's device.
  let namedTaskPath = false;
  try {
    const cleanPath = decodeURIComponent(pathname).replace(/\/$/, '').toLowerCase();
    namedTaskPath = ['/админ','/алексей','/виталий','/ангелина','/николай'].includes(cleanPath);
  } catch (_) { /* malformed paths are rejected by the regular static handler */ }
  if ((req.method === 'GET' || req.method === 'HEAD') &&
      (namedTaskPath || pathname === '/t' || pathname === '/t/')) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    return serveStatic(req, res, '/tasks.html');
  }
  // Printed gift tickets have one-use URLs; only the gift workflow can redeem them.
  if ((req.method === 'GET' || req.method === 'HEAD') && /^\/gift\/[A-Za-z0-9_-]{24}\/?$/.test(pathname)) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    return serveStatic(req, res, '/gift.html');
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/p' || pathname.startsWith('/p/'))) {
    return serveStatic(req, res, '/p.html');
  }

  serveStatic(req, res, pathname);
});

// Let in-flight checkout, payment webhooks and receipts finish when Amvera
// replaces a container; stop background workers before closing HTTP.
installGracefulShutdown(server, {
  onStop() {
    require('./telegram-login-poller').stopPolling();
    require('./routes-partner-club').stopPartnerClubWorker();
    require('./unpaid-order-alerts').stopUnpaidOrderAlerts();
    require('./new-product-broadcast').stopBroadcastWorker();
    require('./backup').stopBackups();
    stopHealthWatcher();
    partnerTierReviewEnabled=false;
    if (partnerTierReviewTimer) clearTimeout(partnerTierReviewTimer);
    partnerTierReviewTimer = null;
  },
});

server.listen(PORT, () => {
  startHealthWatcher();
  console.log(`Тайга: сервер запущен на порту ${PORT} (Node.js ${process.version})`);
  require('./deployment-notification').notifyDeployment(PORT).catch((err) => console.error('Deployment notification:', err.message));
  require('./backup').scheduleBackups();
  require('./telegram-login-poller').startPolling();
  require('./routes-partner-club').startPartnerClubWorker();
  const maxBot = require('./max-bot');
  console.log(maxBot.isConfigured()
    ? 'MAX: сайт готов принимать события через /api/max/webhook'
    : 'MAX: вход выключен — задайте MAX_BOT_TOKEN, MAX_BOT_USERNAME и MAX_WEBHOOK_SECRET');
  if (maxBot.isConfigured()) {
    // Native MAX command menu appears when users enter '/' in a bot chat.
    // A single non-blocking API call per process start (not a polling job).
    void maxBot.configureMaxCommands();
    // One guarded check per startup: repair a webhook missing message_callback.
    // Never block HTTP startup or replace an unrelated subscription.
    void maxBot.ensureMaxWebhookUpdates().catch(error =>
      console.warn('MAX webhook startup check:', error.message));
  }

  // All automatic tier reviews are suspended unless explicitly enabled.
  // The legacy daily opt-in alone cannot restart a suspended feature.
  if (dailyTierReviewEnabled()) {
    const { checkAllPartnerTiers } = require('./partner-tiers');
    partnerTierReviewEnabled=true;
    const scheduleTierReview=delay=>{
      if(!partnerTierReviewEnabled)return;
      partnerTierReviewTimer=setTimeout(async()=>{
        partnerTierReviewTimer=null;
        if(!partnerTierReviewEnabled)return;
        const release=maintenanceGate.tryAcquire('tier_review');
        if(!release){scheduleTierReview(5*60*1000);return;}
        try{await checkAllPartnerTiers();}
        catch(e){console.warn('Ошибка ежесуточной проверки уровней:',e.message);}
        finally{
          release();
          scheduleTierReview(24*60*60*1000);
        }
      },delay);
      partnerTierReviewTimer.unref?.();
    };
    scheduleTierReview(24*60*60*1000);
  } else {
    console.log(automaticTierReviewEnabled()
      ? 'Ежесуточная проверка уровней партнёров отключена; проверки по событиям включены.'
      : 'Автоматические проверки уровней партнёров отключены (включая события продаж).');
  }

  // Win-back promotional messages are now sent only by an explicit admin action.
  // Keep the protected /api/admin/winback/run endpoint without background scans.
  // QR analytics remain on demand; scheduled and on-demand PDF report generators are retired.
  console.log('Автоматическое формирование отчётов отключено; запросы — через Telegram.');
  require('./unpaid-order-alerts').scheduleUnpaidOrderAlerts();
  captureStartupMemory('background_started');
});
