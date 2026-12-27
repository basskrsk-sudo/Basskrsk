// routes-products.js — каталог товаров (публичный, для сайта) и управление остатками (для админки).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storeUploadedImage } = require('./image-converter');
const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth, requireActiveAdmin, requireSuperAdmin, tryAuth } = require('./routes-auth');
const { reverseAndDeleteOrdersBy } = require('./order-reversal');
const { buildCatalog, buildProductDirectory, buildPublicMediaInventory } = require('./product-catalog');
const { loadKeyTreatSummary, loadFullPointStock } = require('./key-treat-stock-data');
const { loadQrPreview, loadQrCartPreview } = require('./qr-fast-preview');
const { createSalesCountCache } = require('./product-sales-cache');
const { sendTelegram } = require('./telegram');
const { logManagerAction } = require('./audit-log');
const { writeSalonPagesSnapshot } = require('./salon-page-storage');
const {publicProductImage,initializeRuntimePublicMedia,advertisedRuntimePublicMedia}=require('./public-media-redirect.cjs');
const {productMediaUploadEnabled,mirrorPublishedProduct}=require('./public-media-upload.cjs');
const {publicSalonDelivery,retainCloudRegistry,storageCredentials}=require('./salon-media-delivery.cjs');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const {salonMirrorEnabled,mirrorSalonPhoto}=require('./salon-media-upload.cjs');
const { geocodeAddress } = require('./geocoding');
const { normalizePointEquipment,savePointEquipmentInTransaction } = require('./point-equipment');

const PRODUCT_CATEGORIES = new Set(['treats', 'toys', 'accessories', 'care']);

// Historical popularity is not payment- or inventory-critical, unlike live stock.
// Do not aggregate all past order items on every catalog refresh.
const salesCountCache = createSalesCountCache(() => db.prepare(
  'SELECT pv.product_id, COALESCE(SUM(oi.qty), 0) AS sales_count ' +
  'FROM order_items oi ' +
  'JOIN orders o ON o.id = oi.order_id ' +
  'JOIN product_variants pv ON pv.id = oi.variant_id ' +
  "WHERE o.status = 'paid' AND COALESCE(o.refund_status, 'none') != 'refunded' " +
  'AND oi.is_custom = 0 GROUP BY pv.product_id'
).all());

// Папка с загруженными фото товаров — специально ВНЕ public/, в постоянном
// хранилище (DATA_DIR, то же самое, где живёт база данных). public/
// пересобирается заново из архива при каждом деплое на Amvera — если бы
// фото лежали внутри неё, любой следующий деплой стирал бы всё, что
// владелец успел загрузить через админку. Для запуска без Amvera
// (DATA_DIR не задан) — используем локальную папку рядом с проектом, как
// раньше.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const MAX_SALON_PHOTOS = 8;

function normalizeSalonPhotoUrls(value, legacyPhoto) {
  let values = value;
  if (typeof values === 'string') {
    try { values = JSON.parse(values); } catch (e) { values = []; }
  }
  if (!Array.isArray(values)) values = [];
  const normalized = [...new Set(values
    .map((item) => String(item || '').trim())
    .filter((item) => /^https?:\/\//i.test(item) || /^\/?images\/uploads\//i.test(item)))].slice(0, MAX_SALON_PHOTOS);
  const legacy = String(legacyPhoto || '').trim();
  if (!normalized.length && (/^https?:\/\//i.test(legacy) || /^\/?images\/uploads\//i.test(legacy))) normalized.push(legacy);
  return normalized;
}

function registerProductRoutes(router) {
  initializeRuntimePublicMedia(db);
  existingCloud.initialize(db);
  async function preparePrivateSalonLinks(){
    if(process.env.HM_SALON_MEDIA_DELIVERY!=='0'&&existingCloud.enabled(process.env)&&!storageCredentials(process.env))
      await existingCloud.prepareSalonSigner(process.env);
  }
  // Only after the canonical product mutation succeeds. The existing response
  // is returned unchanged even when the optional bounded mirror fails.
  function finishProductSave(req,res,status,body,productId){
    if(!productMediaUploadEnabled())return sendJson(res,status,body);
    const authorize=()=>{
      const actor=tryAuth(['admin','warehouse'])(req);
      if(!actor)return false;
      const table=actor.role==='admin'?'admins':'warehouse_keepers';
      return !!db.prepare('SELECT id FROM '+table+' WHERE id=? AND active=1').get(actor.id);
    };
    return mirrorPublishedProduct({db,uploadsDir:UPLOADS_DIR,productId,authorize})
      .catch(()=>false).then(()=>sendJson(res,status,body));
  }
  // Payment-critical QR preview: compact indexed reads, no global catalog or reviews.
  router.get('/api/qr-preview/:pointId/:product', (req, res, ctx) => {
    const preview = loadQrPreview(db, ctx.params.pointId, ctx.params.product);
    if (!preview) return sendJson(res, 404, { error: 'Точка или товар не найдены' });
    return sendJson(res, 200, {...preview,product:{...preview.product,img:publicProductImage(preview.product.img)}});
  });
  router.get('/api/qr-cart-preview/:pointId', (req,res,ctx)=>{
    const raw=String(ctx.query.variants||'');
    if(!/^\d+(,\d+){0,49}$/.test(raw)||raw.length>1000)
      return sendJson(res,400,{error:'Некорректный состав корзины'});
    const preview=loadQrCartPreview(db,ctx.params.pointId,raw.split(',').map(Number));
    if(!preview)return sendJson(res,404,{error:'Минимаркет или корзина недоступны'});
    res.setHeader('Cache-Control','no-store');
    return sendJson(res,200,preview);
  });
  // POST /api/products/upload-image — загрузка фото товара (админ или кладовщик).
  // Картинка приходит base64 в JSON-теле (без multipart — сервер без внешних
  // библиотек), сжимается и приводится к единому размеру через ImageMagick,
  // сохраняется в public/images/uploads/.
  router.post('/api/products/upload-image', async (req, res, ctx) => {
    const payload = requireAuth(['admin', 'warehouse'])(req, res, ctx);
    if (!payload) return;
    const { data } = ctx.body || {};
    if (!data || typeof data !== 'string') {
      return sendJson(res, 400, { error: 'Укажите data — картинку в base64' });
    }
    // Реальная причина повального "no decode delegate" в проде (ImageMagick 7,
    // в отличие от 6-й ветки, которой это тестировалось раньше) — временный
    // файл сохранялся вообще БЕЗ расширения. IMv7 в такой ситуации не может
    // надёжно определить формат по содержимому и отказывается декодировать
    // ЛЮБУЮ картинку, а не только нестандартную — отсюда падали вообще все
    // загрузки на сервере с IMv7, хотя в песочнице с IMv6 всё работало.
    // Извлекаем реальный MIME-тип из data-URL и даём файлу расширение исходя
    // из него — так у ImageMagick есть явная подсказка формата независимо
    // от версии и настроек автоопределения.
    const mimeMatch = data.match(/^data:image\/(\w+);base64,/);
    const mimeToExt = { jpeg: 'jpg', jpg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', bmp: 'bmp' };
    const srcExt = mimeMatch ? (mimeToExt[mimeMatch[1].toLowerCase()] || mimeMatch[1].toLowerCase()) : 'jpg';
    const base64 = data.replace(/^data:image\/\w+;base64,/, '');
    let buffer;
    try {
      buffer = Buffer.from(base64, 'base64');
    } catch (e) {
      return sendJson(res, 400, { error: 'Не удалось прочитать base64' });
    }
    if (buffer.length === 0 || buffer.length > 15 * 1024 * 1024) {
      return sendJson(res, 400, { error: 'Пустой файл или больше 15 МБ' });
    }

    const id = crypto.randomBytes(8).toString('hex');
    const finalName = 'product-' + id + '.webp';
    const finalPath = path.join(UPLOADS_DIR, finalName);

    try {
      // Приводим к единому размеру (макс. 800×800, с сохранением пропорций)
      // и конвертируем в webp — чтобы каталог не раздувался большими фото с телефона.
      // ImageMagick 7 переименовал основную команду в `magick` и считает
      // `convert` устаревшим (хотя пока и рабочим, просто с предупреждением
      // в stderr при каждом вызове) — пробуем современную команду первой,
      // откатываемся на `convert` только если именно её нет в системе
      // (ENOENT), а не если она есть, но упала по другой причине.
      // Decode/resize outside /data; persist only the finished image.
      await storeUploadedImage(buffer,{extension:srcExt,destination:finalPath,
        resize:'800x800>',quality:'85',persistentRoot:DATA_DIR,
        stripLocalMetadata:productMediaUploadEnabled(),remoteConvert:require('./cloud-product-image.cjs').convertProductImage});
    } catch (e) {
      // Настоящая причина сбоя ImageMagick (stderr) гораздо информативнее общей
      // фразы — например, "no decode delegate for this image format" означает,
      // что файл на самом деле не JPEG/PNG внутри (частый случай — HEIC-фото с
      // iPhone, сохранённое с расширением .jpg: система показывает "jpeg", но
      // реального JPEG-содержимого внутри нет, и ImageMagick честно не может
      // его декодировать). Раньше сообщение не показывало этого и все сбои
      // выглядели одинаково как "файл не подходит", без возможности понять, что
      // конкретно случилось.
      if (e.statusCode === 503) return sendJson(res, 503, {error:'Обработка фотографий временно занята. Повторите попытку позже.'});
      const rawError = (e.stderr ? e.stderr.toString() : '') || e.message || '';
      const isUnsupportedFormat = /no decode delegate|improper image header|not authorized/i.test(rawError);
      const friendlyMessage = isUnsupportedFormat
        ? 'Файл не распознан как изображение — часто так бывает, если фото с iPhone сохранено в формате HEIC под именем .jpg (расширение не совпадает с реальным форматом). Откройте фото на телефоне и пересохраните (или экспортируйте) как JPEG/PNG — после этого загрузка сработает.'
        : 'Не удалось обработать картинку. Убедитесь, что это изображение (jpg/png/webp).';
      console.error('Ошибка обработки картинки:', rawError || e.message);
      return sendJson(res, 500, { error: friendlyMessage, debug: rawError.slice(0, 300) });
    }

    sendJson(res, 201, { ok: true, path: 'images/uploads/' + finalName });
  });

  // Read-only, tightly scoped image inventory for the off-site migration.
  // Even an admin token cannot expand it to private or unpublished media.
  router.get('/api/products/public-media',(req,res)=>{
    const products=buildPublicMediaInventory();
    res.setHeader('Cache-Control','no-store');
    if(!products)return sendJson(res,503,{error:'Список изображений превышает безопасный лимит'});
    const runtimeFiles=advertisedRuntimePublicMedia(products);
    return sendJson(res,200,{products,...(runtimeFiles.length?{runtimeFiles}:{})});
  });

  // GET /api/products/directory — lightweight active product/variant directory.
  // Public fields only, even when called with an admin token or all=1.
  // Always read current metadata; stock availability is checked separately.
  router.get('/api/products/directory', (req, res) => {
    sendJson(res, 200, { products: buildProductDirectory() });
  });

  // Targeted, authenticated stock view. Role and manager scope come only
  // from the verified session, never from a query parameter.
  router.get('/api/staff/key-treat-stock', (req,res,ctx)=>{
    const actor=requireAuth(['admin','manager'])(req,res,ctx);
    if(!actor)return;
    const active=actor.role==='admin'
      ?db.prepare('SELECT id FROM admins WHERE id=? AND active=1').get(actor.id)
      :db.prepare('SELECT id FROM managers WHERE id=? AND active=1').get(actor.id);
    if(!active)return sendJson(res,401,{error:'Учётная запись отключена'});
    res.setHeader('Cache-Control','private, no-store');
    return sendJson(res,200,loadKeyTreatSummary(db,{managerId:actor.role==='manager'?actor.id:null}));
  });


  // Full assortment is requested only when the staff stock screen opens.
  router.get('/api/staff/point-stock', (req,res,ctx)=>{
    const actor=requireAuth(['admin','manager'])(req,res,ctx);
    if(!actor)return;
    const active=actor.role==='admin'
      ?db.prepare('SELECT id FROM admins WHERE id=? AND active=1').get(actor.id)
      :db.prepare('SELECT id FROM managers WHERE id=? AND active=1').get(actor.id);
    if(!active)return sendJson(res,401,{error:'Учётная запись отключена'});
    res.setHeader('Cache-Control','private, no-store');
    return sendJson(res,200,loadFullPointStock(db,{managerId:actor.role==='manager'?actor.id:null}));
  });

  // GET /api/products — полный публичный каталог, включая актуальные остатки.
  router.get('/api/products', (req, res, ctx) => {
    const storefront = ctx.query.view === 'storefront';
    const adminPayload = storefront ? null : tryAuth(['admin'])(req);
    const includeInactive = ctx.query.all === '1' && !!adminPayload;
    const rows = db.prepare(storefront
      ? 'SELECT id,slug,name,category,icon,badge,img,desc,comp,pet_suitability,purpose,restrictions FROM products WHERE active = 1 AND archived_at IS NULL'
      : includeInactive ? 'SELECT * FROM products' : 'SELECT * FROM products WHERE active = 1 AND archived_at IS NULL'
    ).all();

    // Популярность считаем по фактически оплаченным товарам. Возвращённые
    // заказы не должны продолжать поднимать товар в блоке «Популярно рядом».
    // Считаем одним запросом для всего каталога, а не отдельным запросом на
    // каждый товар — это останется быстрым и при расширении ассортимента.
    const salesByProduct = salesCountCache.get();
    // Three bulk reads replace the former variants/stock/reviews N+1 pattern.
    const products = buildCatalog(rows, !!adminPayload, includeInactive, salesByProduct, db, storefront);
    // Avoid even a redirect round trip for public storefront images.
    // Leave database values, authenticated admin API and legacy catalog alone.
    if(storefront)for(const product of products)product.img=publicProductImage(product.img);
    sendJson(res, 200, { products });
  });

  // GET /api/product-of-day — функция ВЫКЛЮЧЕНА (решение владельца бизнеса,
  // 2026-08), а затем и весь файл product-of-day.js удалён вместе с системой
  // промокодов. Эндпоинт оставлен (не удалён), чтобы старый закэшированный
  // фронтенд у кого-то в браузере не падал с ошибкой — просто всегда отвечает
  // "недоступно".
  router.get('/api/product-of-day', (req, res, ctx) => {
    sendJson(res, 200, { available: false });
  });

  // GET /api/cities — справочник городов сети (для выпадающих списков)
  router.get('/api/cities', (req, res, ctx) => {
    const rows = db.prepare('SELECT * FROM cities WHERE active = 1 ORDER BY name').all();
    sendJson(res, 200, { cities: rows });
  });

  // GET /api/points — справочник точек, можно отфильтровать по городу (?city=krsk)
  router.get('/api/points', (req, res, ctx) => {
    const storefront = ctx.query.view === 'storefront';
    const includeInactive = !storefront && ctx.query.all === '1';
    const cityFilter = ctx.query.city || null;
    let sql = storefront
      ? 'SELECT id,name,addr,icon,city_id,lat,lng FROM points WHERE active = 1 AND COALESCE(is_hub,0) = 0'
      : includeInactive ? 'SELECT * FROM points' : 'SELECT * FROM points WHERE active = 1 AND COALESCE(is_hub, 0) = 0';
    const params = [];
    if (cityFilter) {
      sql += (includeInactive ? ' WHERE' : ' AND') + ' city_id = ?';
      params.push(cityFilter);
    }
    const rows = db.prepare(sql).all(...params);
    sendJson(res, 200, { points: rows });
  });

  // Read-only legacy cleanup audit. Never deletes records or changes payouts.
  router.get('/api/points/legacy-demo-audit', (req, res, ctx) => {
    if (!requireSuperAdmin(req, res, ctx)) return;
    const points = require('./legacy-demo-points').auditLegacyDemoPoints(db);
    sendJson(res, 200, { points, total: points.length });
  });

  // GET /api/points/available-for-registration — публичный список минимаркетов,
  // на которые можно зарегистрироваться партнёром (активные). На одной точке
  // может работать несколько партнёров одновременно (см. orders.partner_id
  // и выбор грумера в чекауте на сайте) — поэтому список НЕ исключает точки,
  // где партнёр уже есть. Свободный ввод названия/адреса убран, чтобы не
  // плодить дублирующиеся точки мимо контроля сети. Необязательный
  // ?manager_id= сужает список до точек конкретного менеджера — используется
  // его собственным кабинетом.
  router.get('/api/points/available-for-registration', (req, res, ctx) => {
    const cityFilter = ctx.query.city || null;
    const managerFilter = ctx.query.manager_id || null;
    let sql = `SELECT p.* FROM points p WHERE p.active = 1 AND COALESCE(p.is_hub, 0) = 0`;
    const params = [];
    if (cityFilter) { sql += ' AND p.city_id = ?'; params.push(cityFilter); }
    if (managerFilter) { sql += ' AND p.manager_id = ?'; params.push(managerFilter); }
    sql += ' ORDER BY p.name';
    const rows = db.prepare(sql).all(...params);
    sendJson(res, 200, { points: rows });
  });

  // GET /api/points/available-for-owner-registration — то же самое, но для
  // владельцев салонов: точки без уже привязанного владельца (партнёр на
  // точке при этом не важен — роли независимы, у одной точки может быть и
  // партнёр, и отдельно владелец).
  router.get('/api/points/available-for-owner-registration', (req, res, ctx) => {
    const cityFilter = ctx.query.city || null;
    const managerFilter = ctx.query.manager_id || null;
    let sql = `
      SELECT p.* FROM points p
      LEFT JOIN salon_owners so ON so.point_id = p.id
      WHERE p.active = 1 AND COALESCE(p.is_hub, 0) = 0 AND so.id IS NULL
    `;
    const params = [];
    if (cityFilter) { sql += ' AND p.city_id = ?'; params.push(cityFilter); }
    if (managerFilter) { sql += ' AND p.manager_id = ?'; params.push(managerFilter); }
    sql += ' ORDER BY p.name';
    const rows = db.prepare(sql).all(...params);
    sendJson(res, 200, { points: rows });
  });

  // POST /api/points — админ вручную добавляет новую точку (без привязки к регистрации партнёра)
  router.post('/api/points', async (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager'])(req, res, ctx);
    if (!payload) return;
    if (payload.role === 'admin' && !requireActiveAdmin(req, res, ctx)) return;
    let { name, addr, icon, lat, lng, city_id } = ctx.body || {};
    if (typeof name !== 'string' || typeof addr !== 'string') {
      return sendJson(res, 400, { error: 'Укажите название и адрес точки' });
    }
    name = name.trim().replace(/\s+/g, ' ');
    addr = addr.trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 120 || addr.length < 5 || addr.length > 240) {
      return sendJson(res, 400, {
        error: 'Название: 2–120 символов, адрес: 5–240 символов',
      });
    }
    // Менеджер может создавать точки только на СЕБЯ — даже если в теле
    // запроса как-то оказался чужой manager_id, игнорируем его полностью.
    // Так не получится случайно (или намеренно) завести точку на другого
    // менеджера через прямой вызов API в обход интерфейса.
    const manager_id = payload.role === 'manager' ? payload.id : (ctx.body || {}).manager_id;
    // Mini Apps may omit this at creation. An omitted value is unknown,
    // NEVER assume that no stand was supplied to an existing point.
    let launchEquipment=null;
    if(payload.role==='admin'&&ctx.body?.equipment!==undefined){
      try{launchEquipment=normalizePointEquipment(ctx.body.equipment);}
      catch(e){return sendJson(res,e.statusCode||400,{error:e.message,code:e.code});}
    }
    if (!name || !addr) return sendJson(res, 400, { error: 'Укажите name и addr' });
    // Город больше не подставляется молча по умолчанию (раньше падал на
    // 'krsk', если фронтенд забывал его передать) — теперь обязателен явно.
    // При росте сети это реальный риск: точку легко было создать не в том
    // городе, просто не заметив, что поле осталось пустым/по умолчанию.
    if (!city_id) return sendJson(res, 400, { error: 'Укажите город точки' });
    const cityRow = db.prepare('SELECT id, name FROM cities WHERE id = ?').get(city_id);
    if (!cityRow) {
      return sendJson(res, 400, { error: 'Неизвестный город: ' + city_id });
    }
    let managerRow = null;
    if (manager_id) {
      managerRow = db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(manager_id);
      if (!managerRow) return sendJson(res, 400, { error: 'Менеджер не найден или неактивен' });
    }

    // Referral is attached to a new point, never to a second groomer.
    const { referralFromCode, resolveLead, assertReferralRules } = require('./referral-program');
    const incomingCode=String((ctx.body||{}).referral_code||'').trim();
    let referringLead=null;
    let referrer=null;
    try {
      referringLead=resolveLead((ctx.body||{}).referral_lead_id,city_id,name,manager_id);
      if (referringLead) {
        referrer=referringLead.referrer;
        if (incomingCode && incomingCode.toUpperCase()!==String(referrer.code).toUpperCase())
          throw Object.assign(new Error('Код не совпадает с выбранной заявкой'),{statusCode:409});
      } else if (incomingCode) {
        referrer=referralFromCode(incomingCode);
        if (!referrer) throw Object.assign(new Error('Код пригласившего не найден'),{statusCode:400});
        assertReferralRules(referrer,null,null);
      }
    } catch(error) { return sendJson(res,error.statusCode||400,{error:error.message}); }

    // Do not let a second submit (or another client) create a "name-2"
    // duplicate for the same salon address. Keep different salons sharing
    // one building possible: both name AND city/address must match.
    // Include archived points, so reactivation remains an admin decision.
    const normalizeDuplicateText = value => String(value || '')
      .normalize('NFKC').toLocaleLowerCase('ru-RU')
      .replace(/[.,;]+/g, ' ').replace(/\s+/g, ' ').trim();
    const duplicateName = normalizeDuplicateText(name);
    const duplicateAddress = normalizeDuplicateText(addr);
    const existingPoint = db.prepare(
      'SELECT id,name,addr FROM points WHERE city_id = ?'
    ).all(city_id).find(point =>
      normalizeDuplicateText(point.name) === duplicateName &&
      normalizeDuplicateText(point.addr) === duplicateAddress
    );
    if (existingPoint) return sendJson(res, 409, {
      error: 'Минимаркет с таким названием и адресом уже зарегистрирован. Проверьте список точек.',
    });

    const { slugify } = require('./routes-warehouse');
    let base = slugify(name);
    let candidate = base, i = 1;
    while (db.prepare('SELECT id FROM points WHERE id = ?').get(candidate)) candidate = base + '-' + (++i);

    // Каждая новая точка должна сразу попасть на публичную карту. Если
    // координаты не переданы явно (обычный сценарий из админки/кабинета
    // менеджера), определяем их по городу и адресу до записи в БД. Не
    // сохраняем «невидимую» точку, когда адрес распознать не удалось.
    const hasLat = lat !== undefined && lat !== null && String(lat).trim() !== '';
    const hasLng = lng !== undefined && lng !== null && String(lng).trim() !== '';
    if (hasLat !== hasLng) {
      return sendJson(res, 400, { error: 'Укажите одновременно широту и долготу' });
    }

    let pointLat;
    let pointLng;
    let geocoded = false;
    let geocodedAddress = '';
    if (hasLat && hasLng) {
      pointLat = Number(lat);
      pointLng = Number(lng);
      if (!Number.isFinite(pointLat) || pointLat < -90 || pointLat > 90
          || !Number.isFinite(pointLng) || pointLng < -180 || pointLng > 180) {
        return sendJson(res, 400, { error: 'Некорректные координаты точки' });
      }
    } else {
      try {
        const result = await geocodeAddress(cityRow.name + ', ' + String(addr).trim());
        pointLat = result.lat;
        pointLng = result.lng;
        geocodedAddress = result.formattedAddress;
        geocoded = true;
      } catch (e) {
        console.error('Не удалось определить координаты новой точки:', e.code || e.message);
        const unavailable = e.code === 'GEOCODER_UNAVAILABLE' || e.code === 'GEOCODER_NOT_CONFIGURED';
        return sendJson(res, unavailable ? 503 : 422, {
          error: unavailable
            ? 'Сервис карты временно недоступен. Точка не создана — попробуйте ещё раз через минуту.'
            : 'Не удалось найти адрес на карте. Уточните улицу и номер дома — точка не создана.',
          code: e.code || 'GEOCODING_FAILED',
        });
      }
    }

    // Recheck after asynchronous geocoding: two simultaneous requests could
    // have passed the initial check before either stored its new point.
    if (db.prepare('SELECT id,name,addr FROM points WHERE city_id = ?').all(city_id)
      .some(point => normalizeDuplicateText(point.name) === duplicateName &&
        normalizeDuplicateText(point.addr) === duplicateAddress)) {
      return sendJson(res, 409, {
        error: 'Минимаркет уже зарегистрирован. Обновите список точек.',
      });
    }

    // Atomic claim: new stock, point, referral reward and linked lead either
    // all persist together or all roll back on concurrent signup/duplicate.
    db.exec('BEGIN IMMEDIATE');
    try {
      const lockedLead=referringLead
        ? resolveLead(referringLead.lead.id,city_id,name,manager_id) : null;
      if (referringLead && (!lockedLead ||
          lockedLead.referrer.role!==referringLead.referrer.role ||
          lockedLead.referrer.recipient_id!==referringLead.referrer.recipient_id))
        throw Object.assign(new Error('Реферальная заявка изменилась'),{statusCode:409});
      db.prepare('INSERT INTO points (id, name, addr, icon, lat, lng, city_id, manager_id, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)')
        .run(candidate, name, addr, icon || '📍', pointLat, pointLng, city_id, manager_id || null);
      if(launchEquipment)savePointEquipmentInTransaction(db,candidate,launchEquipment,payload);
  
      // Если сразу назначили менеджера — заводим и связь в manager_points,
      // иначе точка физически не появится в его кабинете («Мои точки»,
      // «Пополнение», формы регистрации партнёра/владельца) до тех пор, пока
      // кто-то не зарегистрируется на неё как партнёр — то есть может вообще
      // никогда, если точку регистрирует сам менеджер, а не грумер с улицы.
      if (managerRow) {
        const { computeManagerCommissionRate } = require('./routes-managers');
        db.prepare(`
          INSERT INTO manager_points (manager_id, point_id, point_name, point_type, revenue, commission_rate, active, bonus_paid)
          VALUES (?, ?, ?, 'Точка', 0, ?, 1, 0)
        `).run(manager_id, candidate, name, computeManagerCommissionRate());
      }
  
      const products = db.prepare('SELECT id FROM products').all();
      for (const p of products) {
        const variants = db.prepare('SELECT id FROM product_variants WHERE product_id = ?').all(p.id);
        for (const v of variants) {
          db.prepare('INSERT OR IGNORE INTO stock (variant_id, point_id, qty) VALUES (?, ?, 0)').run(v.id, candidate);
        }
      }
      const refs=require('./referral-program');
      refs.lockPointReferral({id:candidate,name},referrer,
        referringLead?'referral-lead':referrer?'direct-code':'new-point',
        referringLead?referringLead.lead.id:null);
      if (referringLead) refs.markLeadLinked(referringLead.lead.id,candidate);
      db.exec('COMMIT');
    } catch(error) {
      try { db.exec('ROLLBACK'); } catch(_) {}
      return sendJson(res,error.statusCode||500,{error:
        error.statusCode?error.message:'Не удалось сохранить реферальную точку'});
    }


    // The point and its stock/referral data are committed. Queue a private
    // Club draft now, not after the first groomer or sale. Publication is moderated.
    try { require('./routes-partner-club').welcomeNewPoint({id:candidate}); }
    catch(error){console.error('[partner-club] Welcome draft failed:',error.message);}

    const creatorLine = payload.role === 'manager'
      ? '👤 Создал менеджер: ' + payload.login
      : '👤 Создал администратор: ' + payload.login;
    await sendTelegram([
      '📍 <b>Новая точка</b>',
      '',
      (icon || '📍') + ' ' + name,
      '🏠 ' + addr,
      '🏙 ' + (cityRow ? cityRow.name : city_id),
      '🗺 Добавлена на карту' + (geocoded ? ' автоматически' : ''),
      referrer ? '🤝 Пригласил: '+referrer.full_name+' ('+referrer.code+') · ожидается бонус 1 000 ₽' : '',
      creatorLine,
      '🕐 ' + new Date().toLocaleString('ru-RU', { timeZone: 'Asia/Krasnoyarsk' }),
    ].join('\n'));

    if (payload.role === 'manager') {
      logManagerAction(payload.id, 'Создание точки', {
        type: 'point', id: candidate, name,
        details: (cityRow ? cityRow.name : city_id) + ' · ' + addr,
      });
    }

    sendJson(res, 201, {
      ok: true,
      id: candidate,
      lat: pointLat,
      lng: pointLng,
      geocoded,
      formatted_address: geocodedAddress,
    });
  });

  // Both web admin and MAX use the same audited name-only transaction.
  router.put('/api/points/:id/name', (req,res,ctx)=>{
    const actor=requireSuperAdmin(req,res,ctx);
    if(!actor)return;
    try{
      const data=require('./max-point-names').execute(db,{
        action:'rename_point',point:ctx.params.id,
        expected_name:ctx.body?.expected_name,name:ctx.body?.name,confirmed:ctx.body?.confirmed
      },actor.id);
      return sendJson(res,200,data);
    }catch(error){
      if(error.publicMessage&&[400,403,404,409].includes(error.statusCode))return sendJson(res,error.statusCode,{error:error.message});
      console.error('[points] rename failed',error.name||'Error');
      return sendJson(res,500,{error:'Не удалось подтвердить сохранение названия. Обновите список точек перед повтором.'});
    }
  });

  // PUT /api/points/:id/created-at — только супер-админ может восстановить
  // дату для исторической точки, если её нельзя извлечь из журнала создания.
  // Это НЕ дата деплоя и НЕ дата первой продажи. Время не выдумываем:
  // сохраняем начало указанного дня в Красноярске и отдельно источник даты.
  router.put('/api/points/:id/created-at', (req, res, ctx) => {
    const payload = requireSuperAdmin(req, res, ctx);
    if (!payload) return;
    const point = db.prepare('SELECT id, name, created_at FROM points WHERE id = ?').get(ctx.params.id);
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена' });
    if (String(point.created_at || '').trim()) return sendJson(res, 409, {
      error: 'У точки уже есть дата создания. Сохранённая историческая дата не перезаписывается.',
    });

    const date = String(ctx.body?.created_date || '').trim();
    const reason = String(ctx.body?.reason || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return sendJson(res, 400, { error: 'Введите дату создания в формате ГГГГ-ММ-ДД' });
    }
    const [year, month, day] = date.split('-').map(Number);
    const localDateMillis = Date.UTC(year, month - 1, day);
    if (year < 2020 || !Number.isFinite(localDateMillis)
        || new Date(localDateMillis).toISOString().slice(0,10) !== date
        || date > new Date(Date.now() + 7 * 3600000).toISOString().slice(0,10)) {
      return sendJson(res, 400, { error: 'Дата создания некорректна или находится в будущем' });
    }
    if (reason.length < 8 || reason.length > 500) {
      return sendJson(res, 400, { error: 'Укажите подтверждающий источник даты (8–500 символов)' });
    }
    const createdAtUtc = new Date(localDateMillis - 7 * 3600000)
      .toISOString().slice(0,19).replace('T',' ');
    let opened = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      opened = true;
      const updated = db.prepare(`
        UPDATE points SET created_at = ?, created_at_source = 'manual_date_only'
        WHERE id = ? AND (created_at IS NULL OR TRIM(created_at) = '')
      `).run(createdAtUtc, point.id);
      if (!updated.changes) {
        db.exec('ROLLBACK');
        opened = false;
        return sendJson(res, 409, { error: 'Дата точки уже появилась. Обновите страницу.' });
      }
      db.prepare(`
        INSERT INTO point_creation_date_backfills
          (point_id, point_name, local_date, reason, admin_id, admin_login)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(point.id, point.name, date, reason, payload.id, payload.login);
      db.exec('COMMIT');
      opened = false;
      sendJson(res, 200, {
        ok: true, point_id: point.id, created_date: date, source: 'manual_date_only',
      });
    } catch (error) {
      if (opened) { try { db.exec('ROLLBACK'); } catch (_) {} }
      console.error('[points] Не удалось восстановить дату создания точки:', error);
      sendJson(res, 500, { error: 'Не удалось сохранить дату создания точки' });
    }
  });

  // PUT /api/points/:id/manager — назначить/сменить/снять менеджера у уже
  // существующей точки. Нужен как для исправления точек, заведённых раньше
  // без менеджера (форма создания точки долгое время не предлагала его
  // выбрать), так и для обычной перепривязки точки другому менеджеру.
  // Заводит (или обновляет) связь в manager_points той же логикой, что и
  // при создании точки — иначе смена менеджера в points останется
  // незаметной для его собственного кабинета.
  router.put('/api/points/:id/manager', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const point = db.prepare('SELECT * FROM points WHERE id = ?').get(ctx.params.id);
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена' });
    const { manager_id } = ctx.body || {};

    if (manager_id) {
      const managerRow = db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(manager_id);
      if (!managerRow) return sendJson(res, 400, { error: 'Менеджер не найден или неактивен' });
    }

    db.prepare('UPDATE points SET manager_id = ? WHERE id = ?').run(manager_id || null, point.id);

    if (manager_id) {
      const existingLink = db.prepare('SELECT id FROM manager_points WHERE point_id = ?').get(point.id);
      if (existingLink) {
        db.prepare('UPDATE manager_points SET manager_id = ? WHERE point_id = ?').run(manager_id, point.id);
      } else {
        const { computeManagerCommissionRate } = require('./routes-managers');
        db.prepare(`
          INSERT INTO manager_points (manager_id, point_id, point_name, point_type, revenue, commission_rate, active, bonus_paid)
          VALUES (?, ?, ?, 'Точка', 0, ?, 1, 0)
        `).run(manager_id, point.id, point.name, computeManagerCommissionRate());
      }
    }
    sendJson(res, 200, { ok: true });
  });

  // PUT /api/points/:id/active — включить/выключить точку (скрыть из чекаута, история заказов сохраняется)
  router.put('/api/points/:id/active', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const { active } = ctx.body || {};
    const existing = db.prepare('SELECT id, is_hub FROM points WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Точка не найдена' });
    if (active && Number(existing.is_hub) !== 0) {
      return sendJson(res, 409, { error: 'Старая демонстрационная запись не может быть активирована. Создайте реальную точку отдельно.' });
    }
    db.prepare('UPDATE points SET active = ? WHERE id = ?').run(active ? 1 : 0, ctx.params.id);
    sendJson(res, 200, { ok: true });
  });

  // DELETE /api/points/:id — окончательное удаление (только если нет заказов с этой точки —
  // иначе рекомендуем деактивировать, чтобы не терять историю)
  router.delete('/api/points/:id', async (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const existing = db.prepare('SELECT * FROM points WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Точка не найдена' });

    const { force, restore_stock } = ctx.body || {};
    const ordersCount = db.prepare('SELECT COUNT(*) AS c FROM orders WHERE point_id = ?').get(ctx.params.id).c;
    if (ordersCount > 0 && !force) {
      return sendJson(res, 400, {
        error: 'У точки есть ' + ordersCount + ' заказ(ов) в истории — удаление уничтожит эту связь. Деактивируйте точку вместо удаления, либо удалите принудительно (это также откатит и удалит все её заказы).',
        hasOrders: true,
        ordersCount,
      });
    }
    // Принудительное удаление — сначала откатываем последствия (статистика
    // клиента, косточки, опционально остаток) и удаляем все оплаченные
    // заказы точки, как при принудительном удалении отдельного заказа, затем
    // саму точку. Только для тестовых данных — на реальном сервере с
    // настоящими заказами лучше деактивировать точку, не удалять.
    if (ordersCount > 0 && force) {
      reverseAndDeleteOrdersBy('point_id', ctx.params.id, !!restore_stock);
    }

    // Партнёр и владелец, привязанные к этой точке, удаляются вместе с ней —
    // без этого удаление падало с сырой ошибкой FOREIGN KEY constraint failed,
    // если на точке кто-то уже был зарегистрирован. То же самое — отчёты о
    // перемещении товара (обычный рабочий процесс менеджера: создал точку →
    // занёс товар → согласовано) и записи старой системы развоза через
    // кладовщика: у обеих point_id NOT NULL без ON DELETE CASCADE, поэтому
    // без явной чистки удаление точки падало ровно с той же ошибкой, если
    // по ней хоть раз был отчёт о поставке.
    db.prepare('DELETE FROM partners WHERE point_id = ?').run(ctx.params.id);
    db.prepare('DELETE FROM salon_owners WHERE point_id = ?').run(ctx.params.id);
    db.prepare('DELETE FROM stock WHERE point_id = ?').run(ctx.params.id);
    db.prepare('DELETE FROM stock_movements WHERE point_id = ?').run(ctx.params.id);
    db.prepare('DELETE FROM restock_deliveries WHERE point_id = ?').run(ctx.params.id);
    db.prepare('UPDATE manager_points SET point_id = NULL WHERE point_id = ?').run(ctx.params.id);
    db.prepare('DELETE FROM points WHERE id = ?').run(ctx.params.id);
    try {
      await writeSalonPagesSnapshot();
    } catch (error) {
      console.error(`Не удалось обновить страховочную копию страниц салонов после удаления точки: ${error.message}`);
    }
    sendJson(res, 200, { ok: true });
  });

  // PUT /api/points/:id/location — админ задаёт/уточняет координаты точки (для Яндекс.Карт)
  router.put('/api/points/:id/location', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const { lat, lng } = ctx.body || {};
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return sendJson(res, 400, { error: 'Укажите lat и lng числами' });
    }
    const existing = db.prepare('SELECT id FROM points WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Точка не найдена' });
    db.prepare('UPDATE points SET lat = ?, lng = ? WHERE id = ?').run(lat, lng, ctx.params.id);
    sendJson(res, 200, { ok: true });
  });

  // Проверяет, имеет ли текущий пользователь право редактировать страницу
  // конкретной точки — своя логика доступа под каждую роль: администратор
  // может любую, менеджер только свои точки, партнёр и владелец — только
  // ту единственную точку, к которой сами привязаны.
  function canEditSalonPage(payload, point) {
    if (payload.role === 'admin') return true;
    if (payload.role === 'manager') return point.manager_id === payload.id;
    if (payload.role === 'partner') {
      const partner = db.prepare('SELECT point_id FROM partners WHERE id = ?').get(payload.id);
      return !!partner && partner.point_id === point.id;
    }
    if (payload.role === 'owner') {
      const owner = db.prepare('SELECT point_id FROM salon_owners WHERE id = ?').get(payload.id);
      return !!owner && owner.point_id === point.id;
    }
    return false;
  }

  // POST /api/points/:id/salon-photos — загрузка одного файла в галерею.
  // Клиент вызывает маршрут последовательно для каждого выбранного файла;
  // итоговый порядок и список сохраняются общим PUT страницы салона.
  router.post('/api/points/:id/salon-photos', async (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager', 'partner', 'owner'])(req, res, ctx);
    if (!payload) return;
    const point = db.prepare('SELECT * FROM points WHERE id = ?').get(ctx.params.id);
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена' });
    if (!canEditSalonPage(payload, point)) return sendJson(res, 403, { error: 'Это не ваша точка' });
    const existingPhotos = normalizeSalonPhotoUrls(point.salon_photo_urls, point.salon_photo_url);
    if (existingPhotos.length >= MAX_SALON_PHOTOS) {
      return sendJson(res, 400, { error: `В галерее уже ${MAX_SALON_PHOTOS} фотографий — удалите одну перед загрузкой новой` });
    }

    const { data } = ctx.body || {};
    if (!data || typeof data !== 'string') {
      return sendJson(res, 400, { error: 'Выберите изображение' });
    }
    const mimeMatch = data.match(/^data:image\/(jpeg|jpg|png|webp);base64,/i);
    if (!mimeMatch) {
      return sendJson(res, 400, { error: 'Поддерживаются изображения JPG, PNG и WebP' });
    }
    const srcExt = mimeMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : mimeMatch[1].toLowerCase();
    let buffer;
    try {
      buffer = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    } catch (e) {
      return sendJson(res, 400, { error: 'Не удалось прочитать изображение' });
    }
    if (!buffer.length || buffer.length > 12 * 1024 * 1024) {
      return sendJson(res, 400, { error: 'Фото пустое или превышает 12 МБ' });
    }

    // Не доверяем одному только MIME в data URL: проверяем сигнатуру файла.
    // Это также не позволяет сохранить произвольный файл в публичную папку.
    const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isWebp = buffer.length >= 12
      && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    const detectedExt = isJpeg ? 'jpg' : (isPng ? 'png' : (isWebp ? 'webp' : null));
    if (!detectedExt) {
      return sendJson(res, 400, { error: 'Файл не распознан как JPG, PNG или WebP' });
    }

    const id = crypto.randomBytes(8).toString('hex');
    const safePointId = String(point.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'point';
    const finalPath = path.join(UPLOADS_DIR, `salon-${safePointId}-${id}.webp`);
    const fallbackPath = path.join(UPLOADS_DIR, `salon-${safePointId}-${id}.${detectedExt}`);
    let storedPath,finalName,cloudEntry=null;
    const livePoint=()=>db.prepare('SELECT * FROM points WHERE id=?').get(point.id);
    const liveActor=()=>tryAuth(['admin','manager','partner','owner'])(req);
    const actorTable={admin:'admins',manager:'managers',partner:'partners',owner:'salon_owners'};
    function mayMirror(){
      const p=livePoint(),actor=liveActor();
      return !!p&&Number(p.active)===1&&!Number(p.is_hub)&&Number(p.salon_page_published)===1&&
        !!actor&&actor.role===payload.role&&actor.id===payload.id&&canEditSalonPage(actor,p)&&
        !!db.prepare('SELECT id FROM '+actorTable[actor.role]+' WHERE id=? AND active=1').get(actor.id);
    }

    try {
      // Preserve the signature-checked original fallback for installations
      // without a working ImageMagick delegate; copy it only if necessary.
      const stored=await storeUploadedImage(buffer,{extension:srcExt,destination:finalPath,
        resize:'1600x1200>',quality:'84',fallbackDestination:fallbackPath,persistentRoot:DATA_DIR,
        mirrorConverted:salonMirrorEnabled()&&safePointId===point.id&&mayMirror()?
          temporary=>mirrorSalonPhoto({temporary,pointId:point.id,name:path.basename(finalPath),authorize:mayMirror}):null});
      cloudEntry=stored.cloudEntry||null;
      storedPath=stored.path;
      finalName=path.basename(storedPath);
      if(stored.conversionError){
        const error=stored.conversionError;
        const rawError=(error.stderr?error.stderr.toString():'')||error.message||'';
        console.warn('Фото салона сохранено без серверной конвертации:',rawError.slice(0,300));
      }
    } catch (error) {
      if(error.statusCode===503)return sendJson(res,503,{error:'Обработка фотографий временно занята. Повторите попытку позже.'});
      console.error('Ошибка сохранения фотографии салона:',error.message||error);
      return sendJson(res,500,{error:'Не удалось сохранить фотографию. Повторите попытку.'});
    }

    const publicPath = '/images/uploads/' + finalName;
    // A gallery can be reordered, unpublished or removed while conversion
    // or the optional cloud write is pending. Recheck before publishing.
    const current=livePoint(),actor=liveActor();
    const currentPhotos=current?normalizeSalonPhotoUrls(current.salon_photo_urls,current.salon_photo_url):[];
    if(!current||!actor||!canEditSalonPage(actor,current)||currentPhotos.length>=MAX_SALON_PHOTOS){
      try{await fs.promises.unlink(storedPath);}catch{}
      return sendJson(res,409,{error:'Галерея или доступ изменились. Обновите страницу и повторите загрузку.'});
    }
    const nextPhotos = currentPhotos.concat(publicPath);
    if(cloudEntry&&!mayMirror())cloudEntry=null;
    const registry=retainCloudRegistry(current.salon_media_cloud_json,point.id,nextPhotos,cloudEntry);
    const updatedAt = new Date().toISOString();
    try {
      db.prepare(`
        UPDATE points SET salon_photo_url = ?, salon_photo_urls = ?, salon_page_updated_at = ?,
          salon_media_cloud_json = ?
        WHERE id = ?
      `).run(nextPhotos[0], JSON.stringify(nextPhotos), updatedAt,registry,point.id);
    } catch (error) {
      try { await fs.promises.unlink(storedPath); } catch (cleanupError) {}
      throw error;
    }
    try {
      await writeSalonPagesSnapshot();
    } catch (error) {
      // The authoritative DB write succeeded. Do not delete its referenced
      // image if the secondary insurance snapshot is temporarily unavailable.
      console.error('[salon-pages] Snapshot after photo upload:', error.message);
    }
    sendJson(res, 201, { ok: true, path: publicPath, photos: nextPhotos,
      ...(salonMirrorEnabled()?{cloud_mirrored:!!cloudEntry}:{}) });
  });

  // GET /api/points/:id/salon-page — текущее содержимое страницы точки (для
  // формы редактирования в личном кабинете любой из четырёх ролей).
  router.get('/api/points/:id/salon-page', (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager', 'partner', 'owner'])(req, res, ctx);
    if (!payload) return;
    const point = db.prepare(`
      SELECT id, name, addr, manager_id, salon_tagline, salon_description, salon_photo_url, salon_photo_urls,
             salon_instagram, salon_vk, salon_website, salon_page_published
      FROM points WHERE id = ?
    `).get(ctx.params.id);
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена' });
    if (!canEditSalonPage(payload, point)) return sendJson(res, 403, { error: 'Это не ваша точка' });
    point.salon_photo_urls = normalizeSalonPhotoUrls(point.salon_photo_urls, point.salon_photo_url);
    sendJson(res, 200, { point });
  });

  // PUT /api/points/:id/salon-page — редактирование страницы точки. Раньше
  // эта же страница жила на ПАРТНЁРЕ — значит, точка без назначенного
  // грумера не могла иметь её вообще, а редактировать мог только сам
  // грумер. Теперь принадлежит точке напрямую: доступна для любой точки
  // (в том числе будущей, без партнёра), и её могут вести администратор,
  // менеджер (только свои точки), партнёр и владелец (только свою точку).
  router.put('/api/points/:id/salon-page', async (req, res, ctx) => {
    const payload = requireAuth(['admin', 'manager', 'partner', 'owner'])(req, res, ctx);
    if (!payload) return;
    const point = db.prepare('SELECT * FROM points WHERE id = ?').get(ctx.params.id);
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена' });
    if (!canEditSalonPage(payload, point)) return sendJson(res, 403, { error: 'Это не ваша точка' });

    const {
      salon_tagline, salon_description, salon_photo_url, salon_photo_urls,
      salon_instagram, salon_vk, salon_website, salon_page_published,
    } = ctx.body || {};

    if (salon_tagline !== undefined && String(salon_tagline).length > 120) {
      return sendJson(res, 400, { error: 'Слоган слишком длинный (максимум 120 символов)' });
    }
    if (salon_description !== undefined && String(salon_description).length > 3000) {
      return sendJson(res, 400, { error: 'Описание слишком длинное (максимум 3000 символов)' });
    }

    const nextTagline = salon_tagline !== undefined ? String(salon_tagline).trim() || null : point.salon_tagline;
    const nextDescription = salon_description !== undefined ? String(salon_description).trim() || null : point.salon_description;
    if (salon_photo_urls !== undefined && !Array.isArray(salon_photo_urls)) {
      return sendJson(res, 400, { error: 'Некорректный список фотографий' });
    }
    if (Array.isArray(salon_photo_urls) && salon_photo_urls.length > MAX_SALON_PHOTOS) {
      return sendJson(res, 400, { error: `Можно загрузить не больше ${MAX_SALON_PHOTOS} фотографий` });
    }
    const currentPhotos = normalizeSalonPhotoUrls(point.salon_photo_urls, point.salon_photo_url);
    const nextPhotos = salon_photo_urls !== undefined
      ? normalizeSalonPhotoUrls(salon_photo_urls)
      : (salon_photo_url !== undefined ? normalizeSalonPhotoUrls([salon_photo_url]) : currentPhotos);
    const nextPhoto = nextPhotos[0] || null;
    const nextInstagram = salon_instagram !== undefined ? String(salon_instagram).trim() || null : point.salon_instagram;
    const nextVk = salon_vk !== undefined ? String(salon_vk).trim() || null : point.salon_vk;
    const nextWebsite = salon_website !== undefined ? String(salon_website).trim() || null : point.salon_website;

    let nextPublished = salon_page_published !== undefined ? !!salon_page_published : !!point.salon_page_published;
    if (nextPublished && (!nextTagline || !nextDescription)) {
      return sendJson(res, 400, { error: 'Чтобы опубликовать страницу, заполните хотя бы слоган и описание' });
    }

    const salonPageUpdatedAt = new Date().toISOString();
    db.prepare(`
      UPDATE points SET
        salon_tagline = ?, salon_description = ?, salon_photo_url = ?, salon_photo_urls = ?,
        salon_media_cloud_json = ?, salon_instagram = ?, salon_vk = ?, salon_website = ?, salon_page_published = ?,
        salon_page_updated_at = ?
      WHERE id = ?
    `).run(
      nextTagline, nextDescription, nextPhoto, JSON.stringify(nextPhotos),
      retainCloudRegistry(point.salon_media_cloud_json,point.id,nextPhotos),nextInstagram,nextVk,nextWebsite,
      nextPublished ? 1 : 0, salonPageUpdatedAt, ctx.params.id
    );

    try {
      await writeSalonPagesSnapshot();
    } catch (error) {
      // Основная запись уже надёжно сохранена в SQLite. Ошибка дополнительной
      // копии не должна мешать пользователю, но обязательно видна в логах.
      console.error(`Не удалось обновить страховочную копию страниц салонов: ${error.message}`);
    }

    // После успешного сохранения удаляем только собственные, созданные этим
    // загрузчиком файлы, которые пользователь убрал из галереи. Внешние URL
    // и старые изображения других подсистем никогда не трогаем.
    for (const removedUrl of currentPhotos.filter((url) => !nextPhotos.includes(url))) {
      const fileName = path.basename(removedUrl);
      if (!/^salon-[a-zA-Z0-9_-]+-[a-f0-9]{16}\.(?:jpe?g|png|webp)$/.test(fileName)) continue;
      try { await fs.promises.unlink(path.join(UPLOADS_DIR, fileName)); }
      catch (error) { if (error.code !== 'ENOENT') console.error(`Не удалось удалить старое фото салона: ${error.message}`); }
    }

    if (payload.role === 'manager') {
      logManagerAction(payload.id, 'Изменение страницы точки', {
        type: 'salon_page', id: point.id, name: point.name,
        details: nextPublished ? 'Страница сохранена и опубликована' : 'Страница сохранена без публикации',
      });
    }

    sendJson(res, 200, { ok: true, published: nextPublished, photos: nextPhotos, updated_at: salonPageUpdatedAt });
  });

  // GET /api/salon/:pointId — публичная страница точки (было — по коду
  // партнёра; теперь по id самой точки, раз страница принадлежит ей).
  router.get('/api/salon/:pointId', async (req, res, ctx) => {
    await preparePrivateSalonLinks();
    const p = db.prepare(`
      SELECT id, name, addr, salon_tagline, salon_description, salon_photo_url, salon_photo_urls, salon_media_cloud_json, salon_instagram, salon_vk, salon_website
      FROM points WHERE id = ? AND active = 1 AND COALESCE(is_hub, 0) = 0 AND salon_page_published = 1
    `).get(ctx.params.pointId);
    if (!p) return sendJson(res, 404, { error: 'Страница салона не найдена' });
    p.salon_photo_urls = normalizeSalonPhotoUrls(p.salon_photo_urls, p.salon_photo_url);
    const delivery=publicSalonDelivery(p.id,p.salon_photo_urls,true,p.salon_media_cloud_json);
    delete p.salon_media_cloud_json;
    if(delivery){p.salon_photo_delivery_urls=delivery;res.setHeader('Cache-Control','private, no-store');}
    sendJson(res, 200, { salon: p });
  });

  // GET /api/salons — публичный каталог всех опубликованных страниц точек
  // (для витрины "Наши партнёры" на сайте).
  router.get('/api/salons', async (req, res) => {
    await preparePrivateSalonLinks();
    const rows = db.prepare(`
      SELECT id, name, addr, salon_tagline, salon_photo_url, salon_photo_urls, salon_media_cloud_json
      FROM points WHERE active = 1 AND COALESCE(is_hub, 0) = 0 AND salon_page_published = 1
      ORDER BY name
    `).all();
    const salons = rows.map((salon) => {
      const photos = normalizeSalonPhotoUrls(salon.salon_photo_urls, salon.salon_photo_url);
      const delivery=publicSalonDelivery(salon.id,photos.slice(0,1),true,salon.salon_media_cloud_json);
      return {
        id: salon.id,
        name: salon.name,
        addr: salon.addr,
        salon_tagline: salon.salon_tagline,
        salon_photo_url: photos[0] || null,
        ...(delivery?{salon_photo_delivery_url:delivery[0]}:{}),
        photo_count: photos.length,
      };
    });
    if(salons.some(s=>s.salon_photo_delivery_url))res.setHeader('Cache-Control','private, no-store');
    sendJson(res, 200, { salons });
  });

  // GET /api/partner-showcase-points — безопасный публичный список реально
  // работающих точек для раздела «Партнёрам». Не отдаём внутренние id
  // менеджеров, проценты и прочие служебные поля из общего /api/points.
  router.get('/api/partner-showcase-points', async (req, res) => {
    await preparePrivateSalonLinks();
    const rows = db.prepare(`
      SELECT p.id, p.name, p.addr, p.icon, p.city_id,
             p.salon_tagline, p.salon_photo_url, p.salon_photo_urls, p.salon_media_cloud_json,
             p.salon_page_published, c.name AS city_name
      FROM points p
      LEFT JOIN cities c ON c.id = p.city_id
      WHERE p.active = 1 AND COALESCE(p.is_hub, 0) = 0
      ORDER BY COALESCE(c.name, ''), p.name
    `).all();
    const points = rows.map((point) => {
      const photos = normalizeSalonPhotoUrls(point.salon_photo_urls, point.salon_photo_url);
      const delivery=publicSalonDelivery(point.id,photos.slice(0,1),!!point.salon_page_published,point.salon_media_cloud_json);
      return {
        id: point.id,
        name: point.name,
        addr: point.addr,
        icon: point.icon,
        city_id: point.city_id,
        city_name: point.city_name,
        tagline: point.salon_tagline,
        photo: photos[0] || null,
        ...(delivery?{photo_delivery:delivery[0]}:{}),
        photo_count: photos.length,
        salon_page_published: !!point.salon_page_published,
      };
    });
    if(points.some(p=>p.photo_delivery))res.setHeader('Cache-Control','private, no-store');
    sendJson(res, 200, { points });
  });

  // PUT /api/products/:id/stock — раньше позволял админу напрямую вписать
  // любое число в остаток точки, в обход центрального склада. Единственный
  // разрешённый путь появления товара на точке — через склад: см.
  // POST /api/warehouse/receipts (приход на склад) и одобрение отчёта
  // менеджера в /api/stock-movements (перемещение склад → точка). Эндпоинт
  // оставлен только чтобы не менять сигнатуру API нигде ещё, но больше
  // ничего не делает.
  router.put('/api/products/:id/stock', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    sendJson(res, 410, {
      error: 'Прямая установка остатка отключена. Менеджер оформляет фактический приход на свою точку в разделе «Пополнение»; старые перемещения со склада остаются в истории.',
    });
  });

  // PUT /api/products/:id/variant-price  { variant_id, price, cost_price?, weight? } — цена, себестоимость и (опционально) сам вес конкретной позиции
  router.put('/api/products/:id/variant-price', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const { variant_id, price, cost_price, weight } = ctx.body || {};
    if (!variant_id || typeof price !== 'number' || price <= 0) {
      return sendJson(res, 400, { error: 'Укажите variant_id и цену больше нуля' });
    }
    if (cost_price !== undefined && cost_price !== null && (typeof cost_price !== 'number' || cost_price < 0)) {
      return sendJson(res, 400, { error: 'Себестоимость должна быть неотрицательным числом' });
    }
    if (weight !== undefined && !String(weight).trim()) {
      return sendJson(res, 400, { error: 'Вес не может быть пустым' });
    }
    const existing = db.prepare('SELECT cost_price, weight FROM product_variants WHERE id = ?').get(variant_id);
    db.prepare('UPDATE product_variants SET price = ?, cost_price = ?, weight = ? WHERE id = ? AND product_id = ?')
      .run(
        price,
        cost_price !== undefined ? cost_price : (existing ? existing.cost_price : null),
        weight !== undefined ? String(weight).trim() : (existing ? existing.weight : ''),
        variant_id, ctx.params.id
      );
    sendJson(res, 200, { ok: true });
  });

  // PUT /api/products/:id/variant-active  { variant_id, active } — показывать ли именно этот вес на сайте
  router.put('/api/products/:id/variant-active', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const { variant_id, active } = ctx.body || {};
    if (!variant_id || active === undefined) {
      return sendJson(res, 400, { error: 'Укажите variant_id и active' });
    }
    const product = db.prepare('SELECT archived_at FROM products WHERE id = ?').get(ctx.params.id);
    if (!product) return sendJson(res, 404, { error: 'Товар не найден' });
    if (product.archived_at) return sendJson(res, 409, { error: 'Сначала восстановите товар из архива' });
    db.prepare('UPDATE product_variants SET active = ? WHERE id = ? AND product_id = ?')
      .run(active ? 1 : 0, variant_id, ctx.params.id);
    return finishProductSave(req,res,200,{ok:true},ctx.params.id);
  });

  // POST /api/products — админ или кладовщик добавляет новый товар (с вариантами)
  router.post('/api/products', (req, res, ctx) => {
    const payload = requireAuth(['admin', 'warehouse'])(req, res, ctx);
    if (!payload) return;
    const { slug, name, category, icon, badge, img, desc, comp, pet_suitability, purpose, restrictions, variants } = ctx.body || {};
    if (!slug || !name || !category || !icon || !desc || !Array.isArray(variants) || variants.length === 0) {
      return sendJson(res, 400, { error: 'Заполните slug, name, category, icon, desc и хотя бы один вариант' });
    }
    if (!PRODUCT_CATEGORIES.has(category)) {
      return sendJson(res, 400, { error: 'Выберите категорию: лакомства, игрушки, аксессуары или уход' });
    }
    const info = db.prepare(
      'INSERT INTO products (slug, name, category, icon, badge, img, desc, comp, pet_suitability, purpose, restrictions, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)'
    ).run(
      slug, name, category, icon, badge || null, img || null, desc, JSON.stringify(comp || []),
      pet_suitability || null, purpose || null, restrictions || null
    );
    const productId = info.lastInsertRowid;
    const points = db.prepare('SELECT id FROM points').all();
    variants.forEach((v, i) => {
      const vInfo = db.prepare(
        'INSERT INTO product_variants (product_id, weight, price, sort_order) VALUES (?, ?, ?, ?)'
      ).run(productId, v.weight, v.price, i);
      for (const pt of points) {
        db.prepare('INSERT OR IGNORE INTO stock (variant_id, point_id, qty) VALUES (?, ?, 0)')
          .run(vInfo.lastInsertRowid, pt.id);
      }
    });
    return finishProductSave(req,res,201,{ok:true,id:productId},productId);
  });

  // PUT /api/products/:id — админ редактирует товар (название/категория/активность и т.п.)
  router.put('/api/products/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin', 'warehouse'])(req, res, ctx);
    if (!payload) return;
    const { name, category, icon, badge, desc, comp, pet_suitability, purpose, restrictions, active, img } = ctx.body || {};
    if (category !== undefined && !PRODUCT_CATEGORIES.has(category)) {
      return sendJson(res, 400, { error: 'Выберите категорию: лакомства, игрушки, аксессуары или уход' });
    }
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(ctx.params.id);
    if (!existing) return sendJson(res, 404, { error: 'Товар не найден' });
    db.prepare(
      'UPDATE products SET name=?, category=?, icon=?, badge=?, desc=?, comp=?, pet_suitability=?, purpose=?, restrictions=?, active=?, img=? WHERE id=?'
    ).run(
      name ?? existing.name,
      category ?? existing.category,
      icon ?? existing.icon,
      badge !== undefined ? badge : existing.badge,
      desc ?? existing.desc,
      comp !== undefined ? JSON.stringify(Array.isArray(comp) ? comp : []) : existing.comp,
      pet_suitability !== undefined ? pet_suitability : existing.pet_suitability,
      purpose !== undefined ? purpose : existing.purpose,
      restrictions !== undefined ? restrictions : existing.restrictions,
      existing.archived_at ? 0 : (active !== undefined ? (active ? 1 : 0) : existing.active),
      img !== undefined ? img : existing.img,
      ctx.params.id
    );
    return finishProductSave(req,res,200,{ok:true},ctx.params.id);
  });

  // Архивация обратима: не меняем ни остатки, ни варианты, ни старые заказы.
  router.put('/api/products/:id/archive', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const item=db.prepare('SELECT id, active, archived_at FROM products WHERE id=?').get(ctx.params.id);
    if (!item) return sendJson(res,404,{error:'Товар не найден'});
    if (item.archived_at) return sendJson(res,409,{error:'Товар уже находится в архиве'});
    db.prepare("UPDATE products SET archived_at=datetime('now'), archived_prev_active=active, active=0 WHERE id=?").run(item.id);
    sendJson(res,200,{ok:true,archived:true});
  });

  router.put('/api/products/:id/restore', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const item=db.prepare('SELECT id, archived_at FROM products WHERE id=?').get(ctx.params.id);
    if (!item) return sendJson(res,404,{error:'Товар не найден'});
    if (!item.archived_at) return sendJson(res,409,{error:'Товар уже в основном каталоге'});
    db.prepare('UPDATE products SET archived_at=NULL, active=COALESCE(archived_prev_active,0), archived_prev_active=NULL WHERE id=?').run(item.id);
    return finishProductSave(req,res,200,{ok:true,archived:false},item.id);
  });

  // Старый маршрут поддерживает прежние интерфейсы, но удаление заменено архивацией.
  router.delete('/api/products/:id', (req, res, ctx) => {
    const payload = requireAuth(['admin'])(req, res, ctx);
    if (!payload) return;
    const item=db.prepare('SELECT id,active,archived_at FROM products WHERE id=?').get(ctx.params.id);
    if (!item) return sendJson(res,404,{error:'Товар не найден'});
    if (!item.archived_at) {
      db.prepare("UPDATE products SET archived_at=datetime('now'), archived_prev_active=active, active=0 WHERE id=?").run(item.id);
    }
    sendJson(res,200,{ok:true,archived:true});
  });
}

module.exports = { registerProductRoutes };
