// Partner Club: persistent configuration, moderated drafts, analytics and previews.
// Automated events queue drafts only; the configured moderator approves group publication.
'use strict';
const { trackSync, trackAsync } = require('./runtime-diagnostics');
const db = require('./db');
const {withImmediateTransaction}=require('./reservations');
const {setPaidClubSaleWakeHandler,pendingPaidClubSaleIds,readPaidClubSaleJob,completePaidClubSaleJob}=require('./partner-club-sale-outbox');
const {ensureDailyRecordSchema,previousReceiptSql}=require('./partner-club-daily-records');
ensureDailyRecordSchema(db);
const previousReceipt=db.prepare(previousReceiptSql(false));
const previousDeferredReceipt=db.prepare(previousReceiptSql(true));
const { sendJson } = require('./http-utils');
const { requireSuperAdmin } = require('./routes-auth');
const { safeMarkdownHtml, htmlFromTelegramEntities } = require('./telegram-formatting');
const { SALE_ENDINGS, saleEndingAt } = require('./partner-club-sale-endings');
const { saleMessage, saleMessageHtml, withSaleEnding, PERSONAL_DISCOUNT_LINE, PERSONAL_DISCOUNT_OTHER } = require('./partner-club-sale-format');
const {MARKER,phoneKey,hasAutomaticPartnerPhone}=require('./personal-promo');
const {salePartnerReward}=require('./partner-club-sale-reward');
const clubPhotos = require('./partner-club-photo-posts');
const clubMax = require('./partner-club-max');
const clubTg = require('./partner-club-tg-delivery');

const FLAGS=['sales','record_check','record_day','first_sale','daily','weekly','milestones','new_points','tips','new_products','top_products_week','top_products_all'];
const DEFAULTS=Object.freeze({sales:true,record_check:true,record_day:true,first_sale:true,daily:true,weekly:true,milestones:true,new_points:true,tips:false,new_products:false,top_products_week:true,top_products_all:false,sales_mode:'all',hourly_limit:5,include_groomer_names:false,enabled:false,chat_id:null});
db.exec(`CREATE TABLE IF NOT EXISTS partner_club_events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT UNIQUE NOT NULL,event_type TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,status TEXT NOT NULL DEFAULT 'draft' CHECK(status='draft'));
CREATE INDEX IF NOT EXISTS idx_partner_club_events_created ON partner_club_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_club_events_type ON partner_club_events(event_type);
CREATE INDEX IF NOT EXISTS idx_partner_club_events_moderation
 ON partner_club_events(status,event_type,created_at,id);`);
// On first launch of anonymized reports, retire legacy unsent weekly messages containing names.
db.exec("CREATE TABLE IF NOT EXISTS partner_club_migrations (key TEXT PRIMARY KEY)");
if (!db.prepare("SELECT 1 FROM partner_club_migrations WHERE key='anonymous_weekly_v1'").get()) {
  db.prepare("DELETE FROM partner_club_events WHERE event_type='weekly'").run();
  db.prepare("INSERT INTO partner_club_migrations(key) VALUES('anonymous_weekly_v1')").run();
}
function settings(){let row=db.prepare('SELECT config_json FROM partner_club_settings WHERE id=1').get(),saved={};try{if(row)saved=JSON.parse(row.config_json)}catch(_){}
return {...DEFAULTS,...saved,include_groomer_names:false};}
function money(n){return new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(Number(n)||0)+' ₽';}
function partnerRewardLine(amount){return '💰 Вознаграждение партнёра: '+money(amount);}
function insertDraft(key,type,message){
  return db.prepare("INSERT OR IGNORE INTO partner_club_events(event_key,event_type,message,status) VALUES (?,?,?,'draft')").run(key,type,message).changes>0;
}
function queue(key,type,message){
  const inserted=insertDraft(key,type,message);
  // New sales wake moderation without waiting for a periodic SQLite scan.
  if(inserted)wakeClubWorker();
  return inserted;
}
function nextSaleEnding(){
  // Persist rotation via the database: rejected and pending posts still count.
  // No reset when the server restarts; retries of an order cannot add new events.
  const count=db.prepare("SELECT COUNT(*) AS n FROM partner_club_events WHERE event_type='sales'").get()?.n||0;
  return saleEndingAt(Number(count));
}
function safeText(v){return String(v||'').replace(/[<>\u0000-\u001f]/g,' ').trim().slice(0,100);}
// The points schema is stable after startup: one PRAGMA, not one per sale.
const POINT_HAS_TYPE_COLUMN=db.prepare('PRAGMA table_info(points)').all().some(c=>c.name==='point_type');
function venueType(point) {
  // Prefer the registered point type; fall back to the manager point classification.
  const stored=point?.id && POINT_HAS_TYPE_COLUMN?db.prepare('SELECT point_type FROM points WHERE id=?').get(point.id)?.point_type:null;
  const managed=point?.id ? db.prepare('SELECT point_type FROM manager_points WHERE point_id=? ORDER BY id DESC LIMIT 1').get(point.id)?.point_type : null;
  const raw=String(stored||managed||'').toLowerCase();
  if(/вет|veterinar|clinic/.test(raw))return 'Ветеринарная клиника';
  if(/грум|groom/.test(raw))return 'Грумерский салон';
  return 'Партнёрская точка';
}
function welcomePointMessage(name,type,city){
  return [
    '🎉 Новый партнёр ХвостМаркета!',
    '',
    '🏪 '+type+': «'+safeText(name)+'»',
    ...(city?['📍 Город: '+safeText(city)]:[]),
    '',
    '🐾 Наша сеть растёт! Желаем команде успешного запуска, довольных клиентов и счастливых хвостиков!',
    '',
    '💚 Добро пожаловать в Клуб партнёров!'
  ].join('\n');
}
function welcomeNewPoint(point) {
  if (!point || !point.id) return false;
  const config=settings();
  if(!config.enabled || !config.chat_id || !config.club_started_at || !config.new_points) return false;
  const registered=db.prepare('SELECT id,name,city_id,active,is_hub FROM points WHERE id=?').get(String(point.id));
  if(!registered||!registered.active||registered.is_hub)return false;
  const name=safeText(registered.name || 'Новый минимаркет');
  const city=registered.city_id ? db.prepare('SELECT name FROM cities WHERE id=?').get(registered.city_id)?.name : null;
  const message=welcomePointMessage(name,venueType(registered),city);
  // Keep the previous permanent idempotency key, including rejected/sent drafts.
  return queue('welcome:point:' + String(registered.id), 'new_points', message);
}
// Broadcast a new all-time record in a separate moderated partner-club draft.
// The first eligible customer payment sets the baseline; ties are not records.
function recordCheckMessage(location,product,total,previous,rewardLine,personalLine){
 return [
   '🏆 Новый рекорд ХвостМаркета по сумме чека!',
   '',
   location,
   '',
   '🦴 '+product,
   '',
   '💚 Рекордный чек:',
   money(total),
   ...(rewardLine?[rewardLine]:[]),
   ...(personalLine?[personalLine]:[]),
   '',
   '🥈 Предыдущий рекорд:',
   money(previous),
   '',
   '📈 Превышение:',
   '+'+money(total-previous),
   '',
   '🎉 Поздравляем команду! Вместе устанавливаем новые рекорды! 🐾'
 ].join('\n');
}
function queueRecordCheck(order,product,location,config,{draft=queue,deferred=false,rewardLine,personalLine}={}){
 // A demo checkout has no YooKassa payment ID. Do not count test receipts.
 if(!config.record_check || order.is_partner_self_order || !order.yookassa_payment_id)return false;
 const total=Number(order.total);
 if(!Number.isFinite(total)||total<=0)return false;
 // Ordered partial index: stop at the largest eligible receipt rather
 // than aggregating the complete paid-order history under the write lock.
 const row=(deferred?previousDeferredReceipt:previousReceipt).get(order.id);
 if(row?.previous_max==null)return false;
 const previous=Number(row.previous_max);
 if(!Number.isFinite(previous)||total<=previous)return false;
 return draft('record-check:'+String(order.id),'record_check',
   recordCheckMessage(location,product,total,previous,rewardLine,personalLine));
}
function recordPaidOrder(order,items,demo=false,{config=null,draft=queue,deferred=false}={}){
 if(demo||!order||order.status!=='paid'||order.refund_status==='refunded')return false;
 config=config||settings();
 // The disabled club must not create invisible sales drafts or perform extra
 // database scans during every paid checkout.
 if(!config.enabled || !config.chat_id || !config.club_started_at ||
    !(config.sales || config.first_sale || config.record_check))return false;
 const point=order.point_id?db.prepare('SELECT id,name FROM points WHERE id=?').get(order.point_id):null;
 const product=(items||[]).map(i=>safeText(i.name)+(i.qty>1?' ×'+i.qty:'')).join(', ').slice(0,190)||'товар для питомца';
 // A delivery address may be embedded in pickup_point. Never publish it to a group.
 const location=order.fulfillment_type==='home_delivery'||order.needs_delivery
   ? '🏪 Заказ через сайт с доставкой'
   : '🏪 '+venueType(point||{id:order.point_id})+': «'+safeText(point?.name||order.pickup_point||'Точка')+'»';
 // Compute once per deferred paid order; the moderator sees a fixed snapshot.
 const rewardLine=partnerRewardLine(salePartnerReward(db,order));
 // The persisted marker proves this order used SVOI15. Never expose names
 // or phone numbers. Manual-only eligibility is not partner registration.
 const personalLine=order.promo_code===MARKER?
   ((order.partner_benefit==='discount_partner'||(order.partner_benefit==null&&hasAutomaticPartnerPhone(db,phoneKey(order.customer_phone))))?PERSONAL_DISCOUNT_LINE:PERSONAL_DISCOUNT_OTHER):undefined;
 let isFirstSale=false;
 let saleQueued=false;
 // First paid CUSTOMER order only. Other paid orders prevent retrospective greetings.
 // Permanent event key also prevents repeat milestones after restarts or order removal.
 if(point&&!order.is_partner_self_order&&config.first_sale){
   const previous=db.prepare("SELECT 1 FROM orders WHERE point_id=? AND id<>? AND status='paid' AND COALESCE(is_partner_self_order,0)=0 "+
      (deferred?"AND NOT EXISTS (SELECT 1 FROM partner_club_sale_jobs j WHERE j.order_id=orders.id) ":"")+"LIMIT 1").get(point.id,order.id);
   if(!previous){
     isFirstSale=true;
     const message=saleMessage('🎉 Первая продажа!',location,'🦴 '+product,
       '💚 '+money(order.total),
       '👏 Поздравляем команду с первым успехом! Отличный старт — дальше больше! 💪🐾',rewardLine,personalLine);
     saleQueued=draft('first-sale:point:'+String(point.id),'first_sale',message);
   }
 }
 if(!isFirstSale && config.sales){
   const message=saleMessage('🐾 Новая покупка!',location,'🦴 '+product,
     '💚 '+money(order.total),nextSaleEnding(),rewardLine,personalLine);
   saleQueued=draft('paid:'+order.id,'sales',message);
 }
 const recordQueued=queueRecordCheck(order,product,location,config,{draft,deferred,rewardLine,personalLine});
 return saleQueued||recordQueued;
}
// Pending jobs are ordered by PAYMENT commit, not order creation ID. When
// calculating first-sale/record history, exclude the still-unprocessed jobs:
// otherwise two fast payments before the next wake would hide the first sale.
// Draft inserts and job acknowledgement commit together; a lock or crash
// rolls back all of them and the same job remains available for retry.
function drainPaidClubSales(){
 const ids=pendingPaidClubSaleIds(6);
 for(const id of ids.slice(0,5)){
   withImmediateTransaction(()=>{
     const job=readPaidClubSaleJob(id);
     if(!job)return;
     const latest=settings();
     if(!latest.enabled||!latest.chat_id||!latest.club_started_at)return;
     // A new activation must not resurrect news from the previous session.
     if(String(latest.club_started_at)===job.club_started_at){
       const order=db.prepare("SELECT * FROM orders WHERE id=? AND status='paid'").get(job.order_id);
       if(order&&order.refund_status!=='refunded'){
         const items=db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id').all(order.id);
         recordPaidOrder(order,items,false,{config:{...latest,sales:!!job.sales,
           first_sale:!!job.first_sale,record_check:!!job.record_check},draft:insertDraft,deferred:true});
       }
     }
     completePaidClubSaleJob(id);
   });
 }
 return {hasMore:ids.length>5};
}
// Heavy queries only start on explicit authenticated requests.
function readClubAnalytics(kind,value){
 return require('./partner-club-analytics-runner').runClubAnalytics(db.DB_PATH,kind,value);
}
const analytics=(period='yesterday')=>readClubAnalytics('analytics',period);
const topProducts=(period='week')=>readClubAnalytics('top_products',period);
const topProductsMessage=period=>readClubAnalytics('top_message',period);
const report=type=>readClubAnalytics('report',type);
async function checkDailySalesRecord(now=new Date(),chatId){
 const result=await readClubAnalytics('record_day',{now:now.getTime(),chatId:String(chatId||'')});
 // An explicit retry also wakes a draft committed before an earlier timeout.
 wakeQueuedPaidClubSale();
 return result.created;
}
function clubDataVersion(){
 return [Number(db.prepare('SELECT total_changes() AS n').get().n),
   Number(db.prepare('PRAGMA data_version').get().data_version)];
}
function preview(type,data={}){
 const point=safeText(data.point||'БаркЛай'),item=safeText(data.product||'Лёгкое говяжье, 50 г');
 const count=Math.max(0,Math.floor(Number(data.count)||18)),amount=Math.max(0,Number(data.amount)||4500);
 // The preview has no real order ID: label the illustrative 15% + 5% amount.
 const rewardLine=partnerRewardLine(Math.round(amount*0.15)+Math.round(amount*0.05))+' (пример)';
 switch(type){
  case 'sales':return saleMessage('🐾 Новая покупка!',
    '🏪 Партнёрская точка: «'+point+'»','🦴 '+item,'💚 '+money(amount),nextSaleEnding(),rewardLine);
  case 'record_check':return recordCheckMessage('🏪 Партнёрская точка: «'+point+'»',item,amount,Math.max(0,Number(data.previous_amount)||3500),rewardLine);
  case 'record_day':return require('./partner-club-daily-records').message(
    '2026-11-12',Math.max(2,count),
    Math.min(Math.max(2,count)-1,Math.max(1,Number(data.previous_count)||12)),
    {point_name:point,sales:Math.max(1,Math.round(count/2))});
  case 'first_sale':return saleMessage('🎉 Первая продажа!',
    '🏪 Партнёрская точка: «'+point+'»','🦴 '+item,'💚 '+money(amount),
    '👏 Поздравляем команду с первым успехом! Отличный старт — дальше больше! 💪🐾',rewardLine);
  case 'daily':return '☀️ Итоги вчерашнего дня\n🐾 Продаж: '+count+'\n💚 Выручка: '+money(amount)+'\nСпасибо партнёрам!';
  case 'weekly':return '🏆 Итоги недели\n🐾 Продаж: '+count+'\nОтмечаем достижения без публичного сравнения неактивных партнёров.';
  case 'milestones':return '🎉 Новый рекорд: '+count+' продаж!';
  case 'new_points':return welcomePointMessage(point,'Партнёрская точка',data.city||'Красноярск');
  case 'tips':return '💡 Совет: предложите лакомство после груминга.';
  case 'new_products':return '🦴 Новинка: '+item+'!';
  case 'top_products_week':return topProductsMessage('week').then(result=>result.message);
  case 'top_products_all':return topProductsMessage('all').then(result=>result.message);
  default:return null;
 }
}
function registerPartnerClubRoutes(router){
 const auth=(req,res,ctx)=>requireSuperAdmin(req,res,ctx);
 router.get('/api/admin/partner-club',(req,res,ctx)=>{if(!auth(req,res,ctx))return;sendJson(res,200,{settings:settings(),connected:!!settings().chat_id,delivery_enabled:!!settings().enabled});});
 router.put('/api/admin/partner-club',(req,res,ctx)=>{if(!auth(req,res,ctx))return;
  const body=ctx.body||{},next=settings();
  if(body.enabled===true||body.chat_id) return sendJson(res,409,{error:'Подключение Telegram-чата заблокировано до отдельного решения'});
  for(const flag of FLAGS){if(Object.hasOwn(body,flag)){if(typeof body[flag]!=='boolean')return sendJson(res,400,{error:'Некорректное поле '+flag});next[flag]=body[flag];}}
  if(Object.hasOwn(body,'sales_mode')){if(!['all','limit','digest'].includes(body.sales_mode))return sendJson(res,400,{error:'Некорректная частота'});next.sales_mode=body.sales_mode;}
  next.enabled=settings().enabled;next.chat_id=settings().chat_id;next.include_groomer_names=false;
  db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=CURRENT_TIMESTAMP').run(JSON.stringify(next));
  wakeClubWorker();
  sendJson(res,200,{ok:true,settings:next,delivery_enabled:false});
 });
 // The club is an independent outbound channel; existing personal bot stays untouched.
 function clubStatus(){const c=settings();const drafts=db.prepare("SELECT COUNT(*) AS n FROM partner_club_events WHERE status='draft'").get().n;return {status:c.enabled?'running':c.chat_id?'stopped':'not_connected',status_label:c.enabled?'Работает':c.chat_id?'Остановлена':'Не подключён',running:!!c.enabled,connected:!!c.chat_id,can_start:!!c.chat_id&&!!process.env.TG_TOKEN,drafts,delivery_enabled:!!c.enabled,reason:c.enabled?'Рассылка активна':c.chat_id?'Группа готова. Рассылка отключена.':'Сначала подключите группу',personal_notifications_affected:false};}
 router.post('/api/admin/partner-club/reviewer',(req,res,ctx)=>{const admin=requireSuperAdmin(req,res,ctx);if(!admin)return;const linked=db.prepare('SELECT telegram_chat_id FROM admins WHERE id=? AND role=?').get(admin.id,'super');if(!linked?.telegram_chat_id)return sendJson(res,409,{error:'Сначала подключите Telegram в кабинете супер-администратора'});const cfg={...settings(),reviewer_admin_id:admin.id};db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json').run(JSON.stringify(cfg));wakeClubWorker();sendJson(res,200,{ok:true,message:'Черновики будут приходить в личный Telegram супер-администратора'});});
 router.get('/api/admin/partner-club/status',(req,res,ctx)=>{if(!auth(req,res,ctx))return;sendJson(res,200,clubStatus());});
 router.post('/api/admin/partner-club/start',(req,res,ctx)=>{if(!auth(req,res,ctx))return;const c=settings();if(!c.chat_id||!process.env.TG_TOKEN)return sendJson(res,409,{error:'Группа не настроена'});db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=CURRENT_TIMESTAMP').run(JSON.stringify({...c,enabled:true,club_started_at:new Date().toISOString().slice(0,19).replace('T',' ')}));wakeClubWorker();sendJson(res,200,{ok:true,...clubStatus()});});
 router.post('/api/admin/partner-club/stop',(req,res,ctx)=>{if(!auth(req,res,ctx))return;const c=settings();db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=CURRENT_TIMESTAMP').run(JSON.stringify({...c,enabled:false}));wakeClubWorker();sendJson(res,200,{ok:true,...clubStatus()});});

 // Bind/test the group without enabling automatic broadcasts.
 router.post('/api/admin/partner-club/connect',async(req,res,ctx)=>{
   if(!requireSuperAdmin(req,res,ctx))return;
   const id=String(ctx.body?.chat_id||'').trim();
   if(!/^-100[0-9]{6,18}$/.test(id))return sendJson(res,400,{error:'Неверный ID супергруппы'});
   if(!process.env.TG_TOKEN)return sendJson(res,503,{error:'Telegram token не настроен'});
   try {
     const api=async(method,payload)=>{
       const r=await fetch('https://api.telegram.org/bot'+process.env.TG_TOKEN+'/'+method,{
         method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
       const j=await r.json();if(!j.ok)throw Error(j.description||'Telegram API error');return j.result;
     };
     const chat=await api('getChat',{chat_id:id});
     const bot=await api('getMe',{});
     const member=await api('getChatMember',{chat_id:id,user_id:bot.id});
     if(!['member','administrator','creator'].includes(member.status))return sendJson(res,409,{error:'Бот не является участником'});
     const conf={...settings(),chat_id:id,enabled:false,include_groomer_names:false};
     db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET config_json=excluded.config_json,updated_at=CURRENT_TIMESTAMP').run(JSON.stringify(conf));
     sendJson(res,200,{ok:true,chat_title:chat.title,chat_id:id,automatic_delivery:false});
   }catch(e){sendJson(res,502,{error:'Не удалось проверить группу: '+e.message});}
 });
 router.post('/api/admin/partner-club/test',async(req,res,ctx)=>{
   if(!requireSuperAdmin(req,res,ctx))return;
   const conf=settings();if(!conf.chat_id)return sendJson(res,409,{error:'Сначала привяжите группу'});
   const result=await require('./telegram').sendToChat(conf.chat_id,'🐾 ХвостМаркет: проверка связи с Клубом партнёров успешна. Автоматические рассылки выключены.');
   sendJson(res,result.ok?200:502,{ok:!!result.ok,error:result.ok?undefined:'Telegram не подтвердил отправку',automatic_delivery:false});
 });

 // Manual publication is always moderated and works even with scheduled broadcasts off.
 router.post('/api/admin/partner-club/manual',async(req,res,ctx)=>{
   const admin=requireSuperAdmin(req,res,ctx);if(!admin)return;
   const cfg=settings();
   if(!cfg.chat_id)return sendJson(res,409,{error:'Сначала подключите Telegram-группу'});
   if(Number(cfg.reviewer_admin_id)!==Number(admin.id))return sendJson(res,409,{error:'Нажмите «Подключить модерацию» для своего личного Telegram'});
   const reviewer=reviewerForClub();
   if(!reviewer)return sendJson(res,409,{error:'Telegram модератора не привязан к кабинету супер-администратора'});
   const body=String(ctx.body?.message||'').trim();
   if(!body||body.length>3000)return sendJson(res,400,{error:'Сообщение должно содержать от 1 до 3000 символов'});
   if(!process.env.TG_TOKEN&&!sharedReviewEnabled())return sendJson(res,503,{error:'Бот для согласования не настроен'});
   const key='manual:'+require('node:crypto').randomUUID();
   const inserted=db.prepare("INSERT INTO partner_club_events(event_key,event_type,message,status) VALUES(?,'manual',?,'draft')").run(key,body);
   const id=Number(inserted.lastInsertRowid);
   const formatted=safeMarkdownHtml(body);
   saveClubFormat(id,formatted);
   const preview='🐾 <b>Ручная публикация в Клуб партнёров #'+id+'</b>\n\n'+formatted;
   const shared=sharedReviewEnabled();
   if(shared)db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,reviewer);
   const markup=reviewButtons(id,false,true,false);
   const sent=shared?await sendTextClubPreview(reviewer,id,'Ручная публикация в Клуб партнёров',markup,preview):await require('./telegram').sendToChat(reviewer,preview,{reply_markup:markup});
   if(shared){
     return sendJson(res,200,{ok:true,id,published:false,message:sent.ok?'Черновик сохранён. Согласуйте в личном Telegram или MAX.':'Черновик сохранён; предпросмотр не доставлен. Откройте /club '+id+' в личном чате.'});
   }
   if(!sent.ok){
     db.prepare('DELETE FROM partner_club_events WHERE id=?').run(id);
     return sendJson(res,502,{error:'Черновик не доставлен модератору. Проверьте личный Telegram и повторите попытку.'});
   }
   db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,reviewer);
   sendJson(res,200,{ok:true,id,message:'Черновик отправлен в ваш личный Telegram. Публикация начнётся только после нажатия кнопки «Опубликовать…».',published:false});
 });
 router.post('/api/admin/partner-club/preview',async(req,res,ctx)=>{if(!auth(req,res,ctx))return;const msg=await preview(String(ctx.body?.type||'sales'),ctx.body?.data);if(!msg)return sendJson(res,400,{error:'Неизвестный тип'});sendJson(res,200,{message:msg,delivered:false});});
 router.get('/api/admin/partner-club/analytics',async(req,res,ctx)=>{if(!auth(req,res,ctx))return;const p=ctx.query.period||'yesterday';if(!['today','yesterday','week'].includes(p))return sendJson(res,400,{error:'Недопустимый период'});sendJson(res,200,await analytics(p));});
 router.get('/api/admin/partner-club/top-products',async(req,res,ctx)=>{if(!auth(req,res,ctx))return;const period=ctx.query.period||'week';if(!['week','all'].includes(period))return sendJson(res,400,{error:'Недопустимый период'});sendJson(res,200,await topProducts(period));});
 router.get('/api/admin/partner-club/events',(req,res,ctx)=>{if(!auth(req,res,ctx))return;const limit=Math.min(100,Math.max(1,Number(ctx.query.limit)||30));sendJson(res,200,{events:db.prepare('SELECT * FROM partner_club_events ORDER BY id DESC LIMIT ?').all(limit),delivery_enabled:false});});
 router.post('/api/admin/partner-club/generate-report',async(req,res,ctx)=>{
    if(!auth(req,res,ctx))return;
    const mapped={daily:'clubdaily',weekly:'clubweekly',top_products_week:'clubtopweek',top_products_all:'clubtopall',record_day:'clubrecordday'};
    const type=mapped[ctx.body?.type];
    if(!type)return sendJson(res,400,{error:'Неизвестный тип отчёта'});
    const reviewer=reviewerForClub();
    if(!reviewer)return sendJson(res,409,{error:'Сначала подключите личный Telegram модератора Клуба партнёров'});
    const approval=await require('./report-approvals').requestReport(reviewer,type);
    sendJson(res,approval.ok?202:502,approval.ok?{ok:true,pending:true,message:approval.message}:{error:approval.error});
  });

}
db.exec("CREATE TABLE IF NOT EXISTS partner_club_delivery_log(event_id INTEGER PRIMARY KEY, delivered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
db.exec("CREATE TABLE IF NOT EXISTS partner_club_reviews(event_id INTEGER PRIMARY KEY, state TEXT NOT NULL DEFAULT 'pending', reviewer_chat_id TEXT, edited_message TEXT, requested_at TEXT, claimed_at TEXT)");
// Track only new automatic shared previews. Historical drafts are never
// replayed automatically: their actual delivery outcome is unknown.
db.exec("CREATE TABLE IF NOT EXISTS partner_club_tg_preview_jobs("+
 "event_id INTEGER PRIMARY KEY REFERENCES partner_club_events(id) ON DELETE CASCADE,"+
 "reviewer_chat_id TEXT NOT NULL,revision TEXT NOT NULL,"+
 "state TEXT NOT NULL CHECK(state IN ('pending','sending','retry','sent','failed','uncertain','obsolete')),"+
 "attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0);"+
 "CREATE INDEX IF NOT EXISTS idx_club_tg_preview_due ON partner_club_tg_preview_jobs(state,next_attempt_at,event_id)");
db.exec("CREATE TABLE IF NOT EXISTS partner_club_bot_inputs(chat_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('new','edit')), event_id INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
db.exec("CREATE TABLE IF NOT EXISTS partner_club_message_formats(event_id INTEGER PRIMARY KEY REFERENCES partner_club_events(id) ON DELETE CASCADE,message_html TEXT,edited_html TEXT)");
// Persistent congratulations picked by the moderator. Do not modify sale records
// (including product, salon or amount), or lose the selected ending on restart.
db.exec("CREATE TABLE IF NOT EXISTS partner_club_sale_endings_override(event_id INTEGER PRIMARY KEY REFERENCES partner_club_events(id) ON DELETE CASCADE, ending_index INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
const escapeHtml=v=>String(v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

function richPost(rawText, entities=[], offset=0){
 const raw=String(rawText||'');
 const selected=raw.slice(offset),plain=selected.trim();
 const left=raw.indexOf(plain,offset);
 const safeStart=left>=0?left:offset;
 const valid=(Array.isArray(entities)?entities:[]).map(entity=>{
   const from=Math.max(safeStart, Number(entity?.offset));
   const to=Math.min(safeStart+plain.length,Number(entity?.offset)+Number(entity?.length));
   return {...entity,offset:from-safeStart,length:to-from};
 }).filter(e=>Number.isInteger(e.offset)&&Number.isInteger(e.length)&&e.length>0);
 return {plain,html:htmlFromTelegramEntities(plain,valid)};
}
function saveClubFormat(id,messageHtml,edited=false){
 db.prepare("INSERT INTO partner_club_message_formats(event_id,message_html,edited_html) VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET message_html=COALESCE(excluded.message_html,partner_club_message_formats.message_html),edited_html=COALESCE(excluded.edited_html,partner_club_message_formats.edited_html)")
   .run(id,edited?null:messageHtml,edited?messageHtml:null);
}
function clubMessageHtml(event){
 const rich=db.prepare('SELECT message_html,edited_html FROM partner_club_message_formats WHERE event_id=?').get(event.id);
 // A moderator's edits and saved rich formatting always take precedence.
 if (event.edited_message) return rich?.edited_html || safeMarkdownHtml(event.edited_message);
 if (rich?.message_html) return rich.message_html;
 // The chosen congratulation is stored separately from the purchase details.
 if (event.event_type === 'sales') {
   const chosen=db.prepare('SELECT ending_index FROM partner_club_sale_endings_override WHERE event_id=?').get(event.id);
   const index=chosen?.ending_index;
   const changed=Number.isSafeInteger(index) ? withSaleEnding(event.message, SALE_ENDINGS[index]) : null;
   return saleMessageHtml(changed || event.message);
 }
 // Older drafts and first sales keep the same paragraph spacing and bold salon.
 if (event.event_type === 'first_sale' || event.event_type === 'record_check' || event.event_type === 'record_day' || event.event_type === 'new_points') return saleMessageHtml(event.message);
 return safeMarkdownHtml(event.message);
}

function reviewerForClub(){
 const c=settings();
 if(!c.reviewer_admin_id)return null;
 const r=db.prepare("SELECT telegram_chat_id,role,active FROM admins WHERE id=?").get(c.reviewer_admin_id);
 return r&&r.role==='super'&&r.active&&r.telegram_chat_id?String(r.telegram_chat_id):null;
}
function isClubModerator(chatId){return !!chatId&&String(chatId)===reviewerForClub();}
function maxReviewerForClub(){
 const c=settings();
 if(!c.reviewer_admin_id)return null;
 const r=db.prepare("SELECT telegram_chat_id,max_chat_id,role,active FROM admins WHERE id=?").get(c.reviewer_admin_id);
 return r&&r.role==='super'&&r.active&&r.telegram_chat_id&&r.max_chat_id?String(r.max_chat_id):null;
}
function isMaxClubModerator(chatId){return !!chatId&&String(chatId)===maxReviewerForClub();}
function sharedReviewEnabled(){return !!(maxReviewerForClub()&&clubMax.configured());}
function clubReviewRow(id){
 return db.prepare("SELECT e.*,r.state,r.edited_message FROM partner_club_events e LEFT JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?").get(id);
}
function revisionForClub(row){
 return require('node:crypto').createHash('sha256').update(JSON.stringify([
   row.id,clubMessageHtml(row),clubPhotos.getEventPhotos(row.id),settings().chat_id,
   clubMax.configured()?.chat_id||null,reviewerForClub(),maxReviewerForClub()
 ])).digest('hex').slice(0,16);
}
function maxReviewAttachments(markup){
 const buttons=(markup?.inline_keyboard||[]).map(row=>row
   .filter(b=>/^club:(send|edit|reject|reroll):\d+:[a-f0-9]{16}$/.test(b.callback_data))
   .map(b=>({type:'callback',text:b.text,payload:b.callback_data}))).filter(row=>row.length);
 return buttons.length?[{type:'inline_keyboard',payload:{buttons}}]:undefined;
}
async function sendMaxClubPreview(id,title='Черновик для Клуба партнёров'){
 const reviewer=maxReviewerForClub();
 const row=clubReviewRow(id);
 if(!reviewer||!clubMax.configured()||!row||row.state!=='pending'||clubPhotos.getEventPhotos(id).length)return {ok:false,skipped:true};
 const markup=reviewButtons(id,row.event_type==='sales'&&!row.edited_message,false,false);
 return require('./max-bot').sendClubMaxReview(reviewer,'🐾 <b>'+title+' #'+id+'</b>\n\n'+clubMessageHtml(row),maxReviewAttachments(markup));
}
async function sendTextClubPreview(reviewer,id,title,markup,message){
 const [tg,max]=await Promise.allSettled([
   Promise.resolve().then(()=>require('./telegram').sendToChat(reviewer,message,{reply_markup:markup})),
   Promise.resolve().then(()=>sendMaxClubPreview(id,title))
 ]);
 const tgOk=tg.status==='fulfilled'&&tg.value?.ok&&tg.value?.data?.ok!==false;
 const maxOk=max.status==='fulfilled'&&max.value?.ok;
 return {ok:!!(tgOk||maxOk),telegram:!!tgOk,max:!!maxOk};
}
function queueSharedAutomaticPreview(id,reviewer){
 return withImmediateTransaction(()=>{
   const inserted=db.prepare("INSERT OR IGNORE INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,reviewer);
   if(!inserted.changes)return false;
   db.prepare("INSERT INTO partner_club_tg_preview_jobs(event_id,reviewer_chat_id,revision,state) VALUES(?,?,?,'pending')")
     .run(id,reviewer,revisionForClub(clubReviewRow(id)));
   return true;
 });
}
function confirmedTelegram(result){
 return result?.ok===true&&result?.data?.ok===true;
}
async function deliverAutomaticTgPreview(id){
 const job=db.prepare('SELECT * FROM partner_club_tg_preview_jobs WHERE event_id=?').get(id);
 if(!job||!['pending','retry'].includes(job.state)||job.next_attempt_at>Date.now())return;
 const event=clubReviewRow(id),cfg=settings(),reviewer=reviewerForClub();
 if(!event||event.state!=='pending'||!cfg.enabled||!cfg[event.event_type]||!cfg.club_started_at||
    event.created_at<cfg.club_started_at||reviewer!==job.reviewer_chat_id||!sharedReviewEnabled()||
    revisionForClub(event)!==job.revision||clubPhotos.getEventPhotos(id).length){
   db.prepare("UPDATE partner_club_tg_preview_jobs SET state='obsolete' WHERE event_id=? AND state IN ('pending','retry')").run(id);
   return;
 }
 const claimed=db.prepare("UPDATE partner_club_tg_preview_jobs SET state='sending',attempts=attempts+1 WHERE event_id=? AND state IN ('pending','retry')").run(id);
 if(!claimed.changes)return;
 let result;
 try{
   result=await require('./telegram').sendToChat(reviewer,
     '🐾 <b>Черновик для Клуба партнёров #'+id+'</b>\n\n'+clubMessageHtml(event),
     {reply_markup:reviewButtons(id,event.event_type==='sales'),noRetry:true});
 }catch{result={};}
 const status=result?.status;
 const definite=result?.skipped===true||(Number.isInteger(status)&&status>=400&&status<500&&status!==408&&result?.data?.ok===false);
 const retryAfter=Number(result?.data?.parameters?.retry_after||0);
 const wait=Math.max(30000,Number.isFinite(retryAfter)?retryAfter*1000:0);
 const attempts=job.attempts+1;
 const state=confirmedTelegram(result)?'sent':definite?(attempts<3&&wait<=600000?'retry':'failed'):'uncertain';
 db.prepare("UPDATE partner_club_tg_preview_jobs SET state=?,next_attempt_at=? WHERE event_id=? AND state='sending'")
   .run(state,state==='retry'?Date.now()+wait:0,id);
 if(state!=='sent')console.warn('Partner club Telegram preview:',id,state);
}
function pendingTgPreviewDelay(){
 const next=db.prepare("SELECT MIN(next_attempt_at) AS due FROM partner_club_tg_preview_jobs WHERE state IN ('pending','retry')").get()?.due;
 return next==null?null:Math.max(CLUB_WAKE_MS,Number(next)-Date.now());
}
// Read-only diagnosis of one known public order number. Do not replay a
// payment, recreate an historical first-sale draft or send anything to a group.
// MAX preview delivery was not separately journaled: never guess its outcome.
function diagnoseClubSale(number){
 const order=db.prepare('SELECT id,display_number,status,refund_status,point_id FROM orders WHERE display_number=?').get(number);
 if(!order)return {ok:false,message:'Заказ '+number+' не найден.'};
 const cfg=settings();
 const lines=['🐾 Клуб партнёров · '+number,
   'Заказ: '+(order.status==='paid'?'оплачен':order.status==='pending'?'ожидает оплаты':order.status==='cancelled'?'отменён':'не оплачен')+(order.refund_status==='refunded'?' · возвращён':''),
   'Клуб сейчас: '+(cfg.enabled&&cfg.chat_id&&cfg.club_started_at?'включён':'выключен или не подключён'),
   'Обычные продажи: '+(cfg.sales?'включены':'выключены')+' · первые продажи: '+(cfg.first_sale?'включены':'выключены'),
   'Модератор: '+(reviewerForClub()?'подключён':'не подключён')];
 const job=db.prepare('SELECT club_started_at,sales,first_sale,record_check FROM partner_club_sale_jobs WHERE order_id=?').get(order.id);
 if(job)lines.push('Очередь покупки: '+(String(cfg.club_started_at)===job.club_started_at?'задание сохранено, обработка ещё не завершена':'задание предыдущего запуска Клуба'));
 else lines.push('Очередь покупки: активного задания нет.');
 const entries=db.prepare("SELECT e.id,e.event_type,r.state AS review_state,p.state AS preview_state,p.attempts "+
   "FROM partner_club_events e LEFT JOIN partner_club_reviews r ON r.event_id=e.id "+
   "LEFT JOIN partner_club_tg_preview_jobs p ON p.event_id=e.id WHERE e.event_key IN (?,?) ORDER BY e.id")
   .all('paid:'+order.id,'record-check:'+order.id);
 const reviews={pending:'ожидает согласования',editing:'редактируется',approved:'одобрен',sending:'публикация обрабатывается',sent:'опубликован',rejected:'отклонён'};
 const previews={pending:'ожидает отправки',sending:'отправка начата, подтверждение не сохранено',retry:'ожидает повтора',sent:'доставка предпросмотра подтверждена',failed:'отклонён после попыток',uncertain:'результат доставки неизвестен',obsolete:'предпросмотр устарел'};
 for(const e of entries){
   lines.push('',(e.event_type==='record_check'?'Рекорд':'Черновик продажи')+' #'+e.id+': '+(reviews[e.review_state]||'создан, ещё не поставлен на согласование'));
   lines.push('Telegram: '+(previews[e.preview_state]||'отдельное подтверждение предпросмотра не сохранено')+(e.attempts?' · попыток: '+e.attempts:'')+'.');
   if(e.review_state==='pending')lines.push('/club '+e.id+' — открыть сохранённый черновик для согласования.');
 }
 if(!entries.some(e=>e.event_type==='sales')){
   lines.push('Отдельный черновик обычной продажи не найден.');
   if(order.point_id){
     const first=db.prepare("SELECT id FROM partner_club_events WHERE event_key=? AND event_type='first_sale'").get('first-sale:point:'+order.point_id);
     if(first)lines.push('У точки есть черновик первой продажи #'+first.id+'. Его связь с этим заказом не хранится отдельно; не считаем его доказательством.');
   }
 }
 lines.push('MAX: отдельное подтверждение доставки предпросмотра не сохраняется.','Проверка только для чтения. Платёж, черновики и публикации не изменены.');
 return {ok:true,message:lines.join('\n')};
}
async function showClubDrafts(chatId,channel='telegram',rawId=null){
 const max=channel==='max';
 if(max?!isMaxClubModerator(chatId):!isClubModerator(chatId))return {ok:false,message:'Недостаточно прав'};
 const publicNumber=String(rawId??'').trim().match(/^(?:ХМ|XM|HM)-(\d{1,16})$/iu);
 if(publicNumber){
   const id=Number(publicNumber[1]);
   if(!Number.isSafeInteger(id)||id<1)return {ok:false,message:'Неверный номер заказа.'};
   return diagnoseClubSale(require('./order-display-number').numberForId(id));
 }
 if(rawId!==null&&!/^\d{1,12}$/.test(String(rawId)))return {ok:false,message:'Формат: /club, /club ID черновика или /club ХМ-00213'};
 const sql="SELECT r.event_id FROM partner_club_reviews r JOIN partner_club_events e ON e.id=r.event_id WHERE r.state='pending'"+
    (max?" AND NOT EXISTS (SELECT 1 FROM partner_club_event_photos p WHERE p.event_id=r.event_id)":"");
 const rows=rawId!==null?db.prepare(sql+" AND r.event_id=?").all(Number(rawId)):db.prepare(sql+" ORDER BY r.event_id DESC LIMIT 5").all();
 let shown=0;
 for(const row of rows){
   const result=max?await sendMaxClubPreview(row.event_id):await sendClubReviewPreview(chatId,row.event_id,'Черновик для Клуба партнёров',false);
   if(result?.ok){
     shown++;
     if(!max&&confirmedTelegram(result)){
       const current=clubReviewRow(row.event_id);
       if(current?.state==='pending')db.prepare("UPDATE partner_club_tg_preview_jobs SET state='sent',next_attempt_at=0 WHERE event_id=? AND reviewer_chat_id=? AND revision=? AND state IN ('pending','retry','failed','uncertain')")
         .run(row.event_id,String(chatId),revisionForClub(current));
     }
   }
 }
 return {ok:true,message:shown?'Показано черновиков: '+shown+'.':'Нет доступных черновиков. Сообщения с фото согласуются в Telegram.'};
}
async function createMaxClubPost(chatId,text,mid){
 if(!isMaxClubModerator(chatId)||!clubMax.configured()||!settings().chat_id)return {ok:false,message:'Подключите личный MAX модератора и группы Клуба.'};
 const body=String(text||'').trim();
 if(!body||body.length>3000)return {ok:false,message:'Формат: /clubpost текст (1–3000 символов).'};
 if(typeof mid!=='string'||!mid||mid.length>256)return {ok:false,message:'MAX не передал идентификатор сообщения. Отправьте команду ещё раз.'};
 const key='manual:max:'+require('node:crypto').createHash('sha256').update(JSON.stringify([String(chatId),mid])).digest('hex');
 const old=db.prepare("SELECT id FROM partner_club_events WHERE event_key=?").get(key);
 if(old)return {ok:true,message:'Черновик #'+old.id+' уже сохранён. /club '+old.id+' — предпросмотр.'};
 const formatted=richPost(body);
 const id=withImmediateTransaction(()=>{
   const created=db.prepare("INSERT INTO partner_club_events(event_key,event_type,message,status) VALUES(?,'manual',?,'draft')").run(key,formatted.plain);
   const id=Number(created.lastInsertRowid);
   saveClubFormat(id,formatted.html);
   db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,reviewerForClub());
   return id;
 });
 const sent=await sendClubReviewPreview(reviewerForClub(),id);
 return {ok:true,message:'Черновик #'+id+' сохранён. '+(sent.max?'Подтвердите публикацию под предпросмотром.':'Для повторного просмотра используйте /club. В группу ничего не отправлено.')};
}
async function handleMaxClubCallback(chatId,data){
 if(!isMaxClubModerator(chatId)||!sharedReviewEnabled())return {ok:false,message:'Недостаточно прав'};
 const match=String(data||'').match(/^club:(send|edit|reject|reroll):(\d+):([a-f0-9]{16})$/);
 if(!match)return {ok:false,message:'Откройте свежий черновик: /club'};
 const id=Number(match[2]);
 if(clubPhotos.getEventPhotos(id).length)return {ok:false,message:'Черновик с фото согласуйте в Telegram.'};
 const result=await handleClubCallback(reviewerForClub(),data);
 if(result?.ok&&match[1]==='edit')return {...result,message:'✏️ Отправьте /clubtext '+id+' исправленный текст. /clubcancel — отменить редактирование.'};
 if(result?.rerolled)await require('./telegram').sendToChat(reviewerForClub(),result.preview_html,{reply_markup:result.reply_markup});
 return result;
}
async function handleMaxClubEdit(chatId,text){
 if(!isMaxClubModerator(chatId)||!sharedReviewEnabled())return {ok:false,message:'Недостаточно прав'};
 const match=String(text||'').match(/^\/clubtext\s+(\d+)\s+([\s\S]+)$/i);
 if(!match)return {ok:false,message:'Формат: /clubtext ID исправленный текст'};
 const id=Number(match[1]);
 const reviewer=reviewerForClub();
 const pending=db.prepare("SELECT mode,event_id FROM partner_club_bot_inputs WHERE chat_id=?").get(reviewer);
 if(pending?.mode!=='edit'||pending.event_id!==id||clubPhotos.getEventPhotos(id).length)return {ok:false,message:'Сначала нажмите «Скорректировать» под текстовым черновиком.'};
 const result=await handleClubEdit(reviewer,text);
 if(result?.ok){await require('./telegram').sendToChat(reviewer,result.message,{reply_markup:result.reply_markup});return {ok:true,message:'Текст сохранён. Подтвердите новый предпросмотр или откройте /club '+id+'.'};}
 return result;
}
function recordConfirmedClubDelivery(id){
 withImmediateTransaction(()=>{
   db.prepare("UPDATE partner_club_reviews SET state='sent' WHERE event_id=? AND state='approved'").run(id);
   db.prepare("INSERT OR IGNORE INTO partner_club_delivery_log(event_id) VALUES(?)").run(id);
 });
}
async function controlClubDelivery(chatId,text,channel,provider){
 const authorized=()=>channel==='max'?isMaxClubModerator(chatId):isClubModerator(chatId);
 const result=provider==='max'?await clubMax.control(text,authorized,{readOnlyBinding:true}):await clubTg.control(text,authorized,()=>settings().chat_id);
 const retry=String(text).match(/^\/club(?:max|tg)(?:@\w+)?\s+retry\s+(\d{1,12})$/i);
 if(result?.ok&&retry)recordConfirmedClubDelivery(Number(retry[1]));
 if(result?.ok&&provider==='telegram'&&/^\/clubtg(?:@\w+)?(?:\s+status)?\s*$/i.test(String(text))){
   const pending=db.prepare("SELECT j.event_id,j.state FROM partner_club_tg_preview_jobs j JOIN partner_club_reviews r ON r.event_id=j.event_id WHERE r.state='pending' AND j.state!='sent' ORDER BY j.event_id DESC LIMIT 5").all();
   result.message+='\nЛичные предпросмотры: '+(pending.length?pending.map(j=>'#'+j.event_id+' '+j.state).join(', '):'нет отмеченных недоставленных новых черновиков')+'.\n/club — открыть сохранённые черновики без публикации.';
 }
 return result;
}
function cancelMaxClubEdit(chatId){
 if(!isMaxClubModerator(chatId))return {ok:false,message:'Недостаточно прав'};
 const reviewer=reviewerForClub();
 const input=db.prepare("SELECT mode,event_id FROM partner_club_bot_inputs WHERE chat_id=?").get(reviewer);
 if(input?.mode!=='edit')return {ok:false,message:'Нет активного редактирования.'};
 db.prepare("UPDATE partner_club_reviews SET state='pending' WHERE event_id=? AND state='editing'").run(input.event_id);
 cancelClubInput(reviewer);
 return {ok:true,message:'Редактирование отменено; черновик сохранён. /club — просмотр.'};
}
function clubPublishLabel(hasPhotos=false){
 // Photos still travel only to Telegram; do not promise delivery to MAX.
 return !hasPhotos && clubMax.configured()
   ? '✅ Опубликовать в TG и MAX'
   : '✅ Опубликовать в Telegram';
}
function reviewButtons(id, canChangeGreeting=false, manual=false, hasPhotos=false){
 const suffix=sharedReviewEnabled()||(!hasPhotos&&clubMax.configured())?':'+revisionForClub(clubReviewRow(id)):'';
 return {inline_keyboard:[
   ...(canChangeGreeting ? [[{text:'🔄 Другое поздравление',callback_data:'club:reroll:'+id+suffix}]] : []),
   ...(manual ? [[{text:'📷 Добавить фотографии',callback_data:'club:addphoto:'+id},
     ...(hasPhotos ? [{text:'🗑 Убрать фотографии',callback_data:'club:clearphotos:'+id}] : [])]] : []),
   [{text:clubPublishLabel(hasPhotos),callback_data:'club:send:'+id+suffix}],
   [{text:'✏️ Скорректировать',callback_data:'club:edit:'+id+suffix}],
   [{text:'🚫 Отклонить',callback_data:'club:reject:'+id+suffix}]
 ]};
}

// The same preview is used after creating a post and after updating its photos.
async function sendClubReviewPreview(chatId, id, title='Черновик для Клуба партнёров',mirror=true){
 const event=db.prepare('SELECT e.*,r.edited_message FROM partner_club_events e LEFT JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?').get(Number(id));
 if(!event)return {ok:false,error:'Черновик не найден'};
 const photos=clubPhotos.getEventPhotos(id);
 const manual=event.event_type==='manual';
 const markup=reviewButtons(id,event.event_type==='sales'&&!event.edited_message,manual,photos.length>0);
 const caption='🐾 <b>'+title+' #'+id+'</b>\n\n'+clubMessageHtml(event);
 const sender=require('./telegram');
 if(!photos.length)return sharedReviewEnabled()&&mirror?sendTextClubPreview(chatId,id,title,markup,caption):sender.sendToChat(chatId,caption,{reply_markup:markup});
 // Keep a single caption when it fits. For longer posts preview the gallery
 // first and put the full, formatted text and approval buttons below it.
 if(clubMessageHtml(event).length>clubPhotos.MAX_PHOTO_CAPTION_HTML||caption.length>1024){
   const gallery=await sender.sendPhotosToChat(chatId,photos,'📷 Фото к черновику #'+id);
   if(!gallery.ok||gallery.data?.ok===false)return gallery;
   return sender.sendToChat(chatId,caption,{reply_markup:markup});
 }
 const result=await sender.sendPhotosToChat(chatId,photos,caption,{
   ...(photos.length===1?{reply_markup:markup}:{})
 });
 if(!result.ok)return result;
 if(photos.length===1)return result;
 const buttons=await sender.sendToChat(chatId,
   '📷 Альбом из '+photos.length+' фото для черновика #'+id+
   '. Посмотрите альбом выше и подтвердите публикацию кнопками ниже.',
   {reply_markup:markup});
 // Avoid creating a second image post if the button message fails; caller can
 // ask the moderator to restart preview rather than silently publishing it.
 return buttons;
}

async function handleClubCallback(chatId,data){
 if(!/^club:(send|edit|reject|reroll):[0-9]+(?::[a-f0-9]{16})?$/.test(data))return null;
 if(String(chatId)!==reviewerForClub())return {message:'Недостаточно прав',ok:false};
 const [,action,idText,revision]=data.split(':');const id=Number(idText);
 const row=db.prepare("SELECT e.*,r.state,r.edited_message FROM partner_club_events e JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?").get(id);
 if(!row||['sent','approved','rejected'].includes(row.state))return {message:'Этот черновик уже обработан',ok:false};
 if(row.state==='sending')return {message:'Публикация уже обрабатывается. Проверьте сообщения группы.',ok:false};
 if((sharedReviewEnabled()||(!clubPhotos.getEventPhotos(id).length&&clubMax.configured())||revision)&&revision!==revisionForClub(row))return {ok:false,message:'Черновик или получатели изменились. Откройте свежий предпросмотр командой /club.'};
 if(clubPhotos.currentPhotoDraft(chatId)?.event_id===id)
   return {ok:false,message:'Сначала завершите прикрепление фотографий кнопкой «📷 Готово» либо отмените добавление.'};
 if(action==='reroll'){
   if(row.event_type!=='sales' || row.state!=='pending' || row.edited_message)
     return {ok:false,message:'Поздравление можно менять только в неотредактированном черновике обычной продажи.'};
   const previous=db.prepare('SELECT ending_index FROM partner_club_sale_endings_override WHERE event_id=?').get(id);
   // Respect the current ending, including a ten-ending draft created by an older version.
   const lastLine=String(row.message||'').trim().split(/\r?\n/).pop()?.trim();
   const initial=SALE_ENDINGS.indexOf(lastLine);
   const current=Number.isSafeInteger(previous?.ending_index) ? previous.ending_index : initial;
   const next=(current+1)%SALE_ENDINGS.length;
   if(!withSaleEnding(row.message,SALE_ENDINGS[next]))
     return {ok:false,message:'Не удалось найти поздравление в этом черновике. Используйте «Скорректировать».'};
   db.prepare("INSERT INTO partner_club_sale_endings_override(event_id,ending_index) VALUES(?,?) ON CONFLICT(event_id) DO UPDATE SET ending_index=excluded.ending_index,updated_at=CURRENT_TIMESTAMP").run(id,next);
   const preview='🐾 <b>Черновик для Клуба партнёров #'+id+'</b>\n\n'+clubMessageHtml(row);
   if(sharedReviewEnabled())await sendMaxClubPreview(id);
   return {ok:true,rerolled:true,message:'🔄 Поздравление изменено (вариант '+(next+1)+' из '+SALE_ENDINGS.length+').',preview_html:preview,reply_markup:reviewButtons(id,true)};
 }
 if(action==='edit'){
   const existing=db.prepare("SELECT mode,event_id FROM partner_club_bot_inputs WHERE chat_id=?").get(String(chatId));
   if(row.state!=='pending'||(existing&&existing.event_id!==id))
     return {ok:false,message:'Сначала завершите текущее редактирование или отмените его.'};
   db.prepare("UPDATE partner_club_reviews SET state='editing' WHERE event_id=? AND state='pending'").run(id);
   setClubInput(chatId,'edit',id);
   return {ok:true,message:'✏️ Отправьте следующим сообщением исправленный текст для черновика #'+id+'. Команда /cancel отменит редактирование.'};
 }
 if(action==='reject'){
   db.prepare("UPDATE partner_club_reviews SET state='rejected' WHERE event_id=? AND state IN ('pending','editing')").run(id);
   cancelClubInputForEvent(chatId,id);
   return {ok:true,message:'🚫 Публикация отклонена.'};
 }
 const c=settings();
 if(!c.chat_id || (!c.enabled && row.event_type!=='manual'))return {ok:false,message:'Рассылка выключена в админке'};
 // A registration draft is no longer publishable if the point was removed or archived.
 if(row.event_type==='new_points'){
   if(!c.new_points)return {ok:false,message:'Публикации о новых точках выключены в настройках Клуба партнёров.'};
   const pointId=String(row.event_key).startsWith('welcome:point:')?String(row.event_key).slice('welcome:point:'.length):'';
   const point=db.prepare('SELECT active,is_hub FROM points WHERE id=?').get(pointId);
   if(!point||!point.active||point.is_hub)
     return {ok:false,message:'Публикация заблокирована: точка удалена или отключена.'};
 }
 // A refunded or deleted record-holder must not be celebrated after approval.
 if(row.event_type==='record_check'){
   const recordedOrderId=Number(String(row.event_key).replace(/^record-check:/,''));
   const recordedOrder=db.prepare('SELECT status,refund_status FROM orders WHERE id=?').get(recordedOrderId);
   if(!recordedOrder||recordedOrder.status!=='paid'||recordedOrder.refund_status==='refunded')
     return {ok:false,message:'Публикация заблокирована: рекордный заказ отменён или возвращён.'};
 }
 if(row.event_type==='record_day'){
   // Reject stale approval if a sale, review or destination changed while
   // historical validation ran in another thread.
   const before=clubDataVersion();
   let valid;
   try{valid=await readClubAnalytics('validate',row.event_key);}
   catch(error){return {ok:false,message:error.publicMessage?error.message:'Не удалось проверить рекорд. Повторите позднее.'};}
   const after=clubDataVersion();
   if(before.some((n,i)=>!Number.isFinite(n)||n!==after[i]))
     return {ok:false,message:'Данные изменились во время проверки. Повторите согласование по свежему черновику.'};
   if(!valid)return {ok:false,message:'Продажи изменились после создания черновика. Рекорд больше не актуален — публикация заблокирована.'};
 }
 if(row.event_type==='sales'&&c.sales_mode==='limit'){
   const count=db.prepare("SELECT COUNT(*) n FROM partner_club_delivery_log WHERE delivered_at>=datetime('now','-1 hour')").get().n;
   if(count>=5)return {ok:false,message:'Лимит 5 публикаций за час достигнут. Можно подтвердить позднее.'};
 }
 if(row.state==='editing')return {ok:false,message:'Сначала отправьте исправленный текст черновика.'};
 // Freeze approved text and destinations before any provider request.
 const photos=clubPhotos.getEventPhotos(id);
 if(!photos.length&&clubMax.configured()){
   const message=clubMessageHtml(row);
   const sealed=withImmediateTransaction(()=>{
     const claimed=db.prepare("UPDATE partner_club_reviews SET state='approved',claimed_at=CURRENT_TIMESTAMP WHERE event_id=? AND state='pending'").run(id);
     if(!claimed.changes)return false;
     const tg=clubTg.queue(id,c.chat_id,message);
     const max=clubMax.queue(id,message,0);
     if(tg!=='queued'||max!=='queued')throw Error('Unexpected existing publication job');
     return true;
   });
   if(!sealed)return {ok:false,message:'Черновик уже обработан.'};
   cancelClubInputForEvent(chatId,id);
   const [tg,max]=await Promise.allSettled([clubTg.deliver(id,()=>settings().chat_id),clubMax.deliver(id)]);
   const t=tg.status==='fulfilled'?tg.value:{ok:false,message:'⚠️ Telegram: проверьте состояние отправки.'};
   const m=max.status==='fulfilled'?max.value:{ok:false,message:'⚠️ MAX: проверьте состояние отправки.'};
   if(t.ok||m.ok)recordConfirmedClubDelivery(id);
   return {ok:!!(t.ok||m.ok),message:t.message+'\n'+m.message};
 }
 const claimed=db.prepare("UPDATE partner_club_reviews SET state='sending',claimed_at=CURRENT_TIMESTAMP WHERE event_id=? AND state='pending'").run(id);
 if(!claimed.changes)return {ok:false,message:'Черновик сейчас недоступен для отправки.'};
 const message=clubMessageHtml(row);
 let result;
 let galleryConfirmed=false;
 const separateText=photos.length>0&&message.length>clubPhotos.MAX_PHOTO_CAPTION_HTML;
 try{
   const sender=require('./telegram');
   if(separateText){
     result=await sender.sendPhotosToChat(c.chat_id,photos,'🐾 ХвостМаркет');
     if(result.ok&&result.data?.ok!==false){
       galleryConfirmed=true;
       // The gallery is already public. Never retry the entire draft if the
       // following text is rejected or its delivery result is uncertain.
       result=await sender.sendToChat(c.chat_id,message,{noRetry:true});
     }
   }else{
     result=photos.length
       ? await sender.sendPhotosToChat(c.chat_id,photos,message)
       : await sender.sendToChat(c.chat_id,message);
   }
 }catch(error){
   // After an exception on a photo request, Telegram might have accepted the
   // album already. Do not allow a blind retry that could duplicate photos.
   result={ok:false,uncertain:photos.length>0,error:error.message};
 }
 if(!result.ok||result.data?.ok===false){
   if(galleryConfirmed){
     return {ok:false,message:'⚠️ Фото опубликованы в Telegram, но отправка текста не подтверждена. Повтор всего поста заблокирован. Проверьте группу и при необходимости отправьте только текст вручную.'};
   }
   if(result.uncertain){
     return {ok:false,message:'⚠️ Telegram не подтвердил результат отправки фото. Повторная отправка заблокирована во избежание дублирования. Проверьте группу.'};
   }
   db.prepare("UPDATE partner_club_reviews SET state='pending' WHERE event_id=? AND state='sending'").run(id);
   return {ok:false,message:'Telegram не подтвердил публикацию. Попробуйте ещё раз.'};
 }
 // Telegram is already confirmed. Persist its success and the MAX job together.
 // MAX failure must never turn a successful Telegram draft into a retryable one.
 const maxJob=withImmediateTransaction(()=>{
   db.prepare("UPDATE partner_club_reviews SET state='sent' WHERE event_id=?").run(id);
   db.prepare("INSERT OR IGNORE INTO partner_club_delivery_log(event_id) VALUES(?)").run(id);
   return clubMax.queue(id,message,photos.length);
 });
 cancelClubInputForEvent(chatId,id);
 if(maxJob==='photos')return {ok:true,message:'✅ Telegram: опубликовано. MAX: посты с фото пока отправляются только в Telegram.'};
 if(maxJob==='queued'){
   const max=await clubMax.deliver(id);
   return {ok:true,message:'✅ Telegram: опубликовано.\n'+max.message};
 }
 return {ok:true,message:'✅ Опубликовано в группе.'};
}
async function handleClubEdit(chatId,text,entities=[]){
 const match=String(text||'').match(/^\/clubtext(?:@\w+)?\s+(\d+)\s+([\s\S]+)$/i);
 if(!match)return null;
 if(String(chatId)!==reviewerForClub())return {ok:false,message:'Недостаточно прав'};
 const id=Number(match[1]);
 const formatted=richPost(text,entities,String(text).length-match[2].length);
 const body=formatted.plain;
 if(!body||body.length>3000)return {ok:false,message:'Длина текста должна быть от 1 до 3000 символов'};
 if(clubPhotos.getEventPhotos(id).length && !clubPhotos.formattedOk(formatted))
   return {ok:false,message:'Для сообщения с фото текст должен быть не длиннее 3000 символов.'};
 const entry=db.prepare("SELECT state FROM partner_club_reviews WHERE event_id=?").get(id);
 if(!entry||entry.state!=='editing')return {ok:false,message:'Черновик не находится на редактировании'};
 db.prepare("UPDATE partner_club_reviews SET edited_message=?,state='pending' WHERE event_id=?").run(body,id);
 saveClubFormat(id,formatted.html,true);
 cancelClubInput(chatId);
 if(clubPhotos.getEventPhotos(id).length){
   const refreshed=await sendClubReviewPreview(chatId,id,'Исправленный черновик для Клуба партнёров');
   return {ok:!!refreshed.ok,message:refreshed.ok
     ? '📝 Текст обновлён, фотографии сохранены. Проверьте предпросмотр выше.'
     : 'Текст обновлён, но предпросмотр не доставлен. Фото и текст сохранены.'};
 }
 if(sharedReviewEnabled())await sendMaxClubPreview(id,'Исправленный черновик для Клуба партнёров');
 return {ok:true,message:'📝 Обновлённый черновик:\n\n'+formatted.html,reply_markup:reviewButtons(id,false,true),parse_mode:'HTML'};
}
function setClubInput(chatId,mode,eventId=null){
 db.prepare("INSERT INTO partner_club_bot_inputs(chat_id,mode,event_id,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(chat_id) DO UPDATE SET mode=excluded.mode,event_id=excluded.event_id,updated_at=CURRENT_TIMESTAMP")
   .run(String(chatId),mode,eventId);
}
function cancelClubInput(chatId){
 const images=clubPhotos.clearPhotoDraft(chatId);
 const input=db.prepare('DELETE FROM partner_club_bot_inputs WHERE chat_id=?')
   .run(String(chatId)).changes>0;
 return images||input;
}
function cancelClubInputForEvent(chatId,id){
 const input=db.prepare("SELECT event_id FROM partner_club_bot_inputs WHERE chat_id=?").get(String(chatId));
 if(input?.event_id===id||clubPhotos.currentPhotoDraft(chatId)?.event_id===id)cancelClubInput(chatId);
}
function startClubPost(chatId){
 if(!isClubModerator(chatId))return {ok:false,message:'Эта команда доступна только назначенному модератору Клуба партнёров.'};
 if(!settings().chat_id)return {ok:false,message:'Сначала подключите Telegram-группу в админке.'};
 const prev=db.prepare('SELECT mode,event_id FROM partner_club_bot_inputs WHERE chat_id=?').get(String(chatId));
 if(prev?.mode==='edit')db.prepare("UPDATE partner_club_reviews SET state='pending' WHERE event_id=? AND state='editing'").run(prev.event_id);
 setClubInput(chatId,'new');
 clubPhotos.beginPhotoDraft(chatId);
 return {ok:true,message:'✍️ Новое сообщение для Клуба партнёров.\n\nПришлите текст, одну фотографию или альбом (до 10 фото). Фото можно загрузить прямо из галереи Telegram — их не нужно добавлять в каталог.\n\nТекст — до 3000 символов, в том числе с фото. Длинный текст будет опубликован отдельным сообщением под фотографиями. Можно прислать короткую подпись вместе с первым фото.\n\nПосле фото нажмите «Готово» или отправьте текст сообщением. Бот покажет предпросмотр и кнопки согласования.\n\n/cancel — отмена.'};
}
async function handleClubPostInput(chatId,text,entities=[]){
 const pending=db.prepare('SELECT mode,event_id FROM partner_club_bot_inputs WHERE chat_id=?').get(String(chatId));
 if(!pending)return null;
 if(!isClubModerator(chatId)){cancelClubInput(chatId);return {ok:false,message:'Нет доступа к публикациям Клуба партнёров.'};}
 if(/^\/cancel(?:@\w+)?$/i.test(text.trim())){
   if(pending.mode==='edit')db.prepare("UPDATE partner_club_reviews SET state='pending' WHERE event_id=? AND state='editing'").run(pending.event_id);
   cancelClubInput(chatId);return {ok:true,message:'Действие отменено. Черновик в группу не опубликован.'};
 }
 if(/^\/[a-z]/i.test(text.trim()))return null;
 const formatted=richPost(text,entities);
 const body=formatted.plain;
 if(body.length<1||body.length>3000)return {ok:false,message:'Отправьте текст длиной от 1 до 3000 символов.'};
 const staged=clubPhotos.currentPhotoDraft(chatId);
 if(pending.mode==='new'&&staged?.photos.length&&!clubPhotos.formattedOk(formatted))
   return {ok:false,message:'К фотографиям можно прикрепить текст до 3000 символов.'};
 if(pending.mode==='edit'){
   const id=pending.event_id;
   if(clubPhotos.getEventPhotos(id).length&&!clubPhotos.formattedOk(formatted))
     return {ok:false,message:'Для поста с фотографиями сократите текст до 3000 символов.'};
   const changed=db.prepare("UPDATE partner_club_reviews SET edited_message=?,state='pending' WHERE event_id=? AND state='editing'").run(body,id);
   cancelClubInput(chatId);
   if(!changed.changes)return {ok:false,message:'Редактирование этого черновика уже завершено.'};
   saveClubFormat(id,formatted.html,true);
   if(clubPhotos.getEventPhotos(id).length){
     const refreshed=await sendClubReviewPreview(chatId,id,'Исправленный черновик для Клуба партнёров');
     return {ok:!!refreshed.ok,message:refreshed.ok
       ? '📝 Текст черновика #'+id+' обновлён, фото сохранены. Проверьте предпросмотр выше.'
       : 'Текст обновлён, но предпросмотр не доставлен. Фото и текст сохранены.'};
   }
   if(sharedReviewEnabled())await sendMaxClubPreview(id,'Исправленный черновик для Клуба партнёров');
   return {ok:true,message:'📝 Исправленный текст черновика #'+id+':\n\n'+formatted.html,reply_markup:reviewButtons(id,false,true),parse_mode:'HTML'};
 }
 if(!settings().chat_id){cancelClubInput(chatId);return {ok:false,message:'Telegram-группа не подключена.'};}
 const key='manual:bot:'+require('node:crypto').randomUUID();
 const created=db.prepare("INSERT INTO partner_club_events(event_key,event_type,message,status) VALUES(?,'manual',?,'draft')").run(key,body);
 const id=Number(created.lastInsertRowid);
 saveClubFormat(id,formatted.html);
 const photos=staged?.photos||[];
 if(photos.length)clubPhotos.attachEventPhotos(id,photos);
 const shared=sharedReviewEnabled()&&!photos.length;
 if(shared)db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,String(chatId));
 const sent=await sendClubReviewPreview(chatId,id);
 if(shared){
   cancelClubInput(chatId);
   return {ok:true,message:'Черновик #'+id+' сохранён. '+(sent.ok?'Согласуйте в личном Telegram или MAX.':'Предпросмотр недоступен. Откройте /club '+id+'.')};
 }
 if(!sent.ok||sent.data?.ok===false){
   db.prepare('DELETE FROM partner_club_event_photos WHERE event_id=?').run(id);
   db.prepare('DELETE FROM partner_club_message_formats WHERE event_id=?').run(id);
   db.prepare('DELETE FROM partner_club_events WHERE id=?').run(id);
   return {ok:false,message:'Не удалось доставить предпросмотр. В группу ничего не отправлено. Повторите публикацию.'};
 }
 db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(id,String(chatId));
 cancelClubInput(chatId);
 return {ok:true,message:'✅ Черновик #'+id+' готов. Для публикации нажмите кнопку «Опубликовать…» под предпросмотром.'};
}
// Photos can arrive in a standalone Telegram message or as a media group.
// During a group album, only the first photo gets a response to avoid floods.
async function handleClubPhotoMessage(message){
 if(message?.chat?.type!=='private'||!Array.isArray(message.photo)||!message.photo.length)return null;
 const chatId=message.chat.id;
 if(!isClubModerator(chatId))return null;
 const pending=db.prepare('SELECT mode FROM partner_club_bot_inputs WHERE chat_id=?').get(String(chatId));
 const staging=clubPhotos.currentPhotoDraft(chatId);
 if(!staging && pending?.mode!=='new')return null;
 if(staging?.event_id == null&&pending?.mode!=='new')return null;
 const ids=clubPhotos.photoIdsFromMessage(message);
 if(!ids.length)return {ok:false,message:'Не удалось прочитать фотографию. Попробуйте отправить её как фото, а не документ.'};
 const formatted=message.caption&&staging?.event_id==null
   ? richPost(message.caption,message.caption_entities||[]) : null;
 const added=clubPhotos.stagePhoto(chatId,ids[0],formatted);
 if(!added.ok)return {ok:false,message:added.error};
 if(message.media_group_id && !added.first)return {ok:true,silent:true};
 const controls=staging?.event_id!=null
   ? {inline_keyboard:[
       [{text:'✅ Готово — сохранить фото',callback_data:'club:photosdone'}],
       [{text:'↩️ Отменить добавление',callback_data:'club:cancelphotos'}],
     ]}
   : {inline_keyboard:[
       [{text:'✅ Готово — показать черновик',callback_data:'club:done'}],
       [{text:'🚫 Отменить публикацию',callback_data:'club:cancelphotos'}],
     ]};
 return {ok:true,message:'📷 Фото добавлено ('+added.total+'/10). Можно прислать ещё фотографии.'+
   (staging?.event_id!=null?' После загрузки нажмите «Готово».':' Можно прислать текст отдельным сообщением или нажать «Готово».'),
   reply_markup:controls};
}

// Separate photo callbacks cannot collide with ordinary sale approvals.
async function handleClubPhotoCallback(chatId,action){
 if(!isClubModerator(chatId))return {ok:false,message:'Нет доступа к публикациям Клуба партнёров.'};
 const value=String(action||'');
 if(value==='club:cancelphotos'){
   const stage=clubPhotos.currentPhotoDraft(chatId);
   if(!stage)return {ok:false,message:'Фото не добавлялись.'};
   if(stage.event_id==null){
     cancelClubInput(chatId);
     return {ok:true,message:'🚫 Черновик отменён. Ничего не опубликовано.'};
   }
   clubPhotos.clearPhotoDraft(chatId);
   return {ok:true,message:'Добавление фотографий отменено; прежний черновик сохранён.'};
 }
 if(value==='club:done'){
   const input=db.prepare('SELECT mode FROM partner_club_bot_inputs WHERE chat_id=?').get(String(chatId));
   const draft=clubPhotos.currentPhotoDraft(chatId);
   if(input?.mode!=='new'||!draft||draft.event_id!=null)return {ok:false,message:'Нет активной подготовки публикации.'};
   if(!draft.photos.length)return {ok:false,message:'Сначала прикрепите фотографии.'};
   if(!draft.post_text)return {ok:false,message:'Пришлите текст сообщения (до 3000 символов) и затем подтвердите черновик.'};
   // Preserve Telegram formatting stored from a photo's caption.
   return createClubPhotoDraft(chatId,draft);
 }
 const add=value.match(/^club:addphoto:(\d+)$/);
 const clear=value.match(/^club:clearphotos:(\d+)$/);
 if(add||clear){
   const id=Number((add||clear)[1]);
   const row=db.prepare("SELECT e.id,e.event_type,r.state FROM partner_club_events e JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?").get(id);
   if(!row||row.event_type!=='manual'||row.state!=='pending')
     return {ok:false,message:'Фотографии можно изменить только в неотправленном ручном сообщении.'};
   if(add){
     const event=db.prepare("SELECT e.*,r.edited_message FROM partner_club_events e JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?").get(id);
     if(String(event.edited_message||event.message||'').length>clubPhotos.MAX_PHOTO_POST_TEXT)
       return {ok:false,message:'Сначала сократите текст до 3000 символов через «Скорректировать», затем добавьте фото.'};
     if(clubPhotos.getEventPhotos(id).length>=clubPhotos.MAX_PHOTOS)
       return {ok:false,message:'У черновика уже 10 фотографий. Сначала удалите вложения.'};
     clubPhotos.beginPhotoDraft(chatId,id);
     return {ok:true,message:'📷 Пришлите в этот чат новые фотографии (до 10 всего, альбомом или по одной). По окончании нажмите «Готово».',
       reply_markup:{inline_keyboard:[
         [{text:'✅ Готово — сохранить фото',callback_data:'club:photosdone'}],
         [{text:'↩️ Отменить добавление',callback_data:'club:cancelphotos'}]
       ]}};
   }
   clubPhotos.clearEventPhotos(id);
   const result=await sendClubReviewPreview(chatId,id);
   return {ok:result.ok,message:result.ok?'🗑 Фотографии удалены. Обновлённый черновик показан выше.':
     'Не удалось обновить предпросмотр. Текст не потерян.'};
 }
 if(value==='club:photosdone'){
   const draft=clubPhotos.currentPhotoDraft(chatId);
   if(!draft||draft.event_id==null)return {ok:false,message:'Нет прикрепляемых фотографий.'};
   const id=Number(draft.event_id);
   const row=db.prepare("SELECT e.event_type,r.state FROM partner_club_events e JOIN partner_club_reviews r ON r.event_id=e.id WHERE e.id=?").get(id);
   if(!row||row.event_type!=='manual'||row.state!=='pending')
     return {ok:false,message:'Этот черновик нельзя изменять.'};
   if(!draft.photos.length)return {ok:false,message:'Сначала пришлите хотя бы одну фотографию.'};
   const added=clubPhotos.attachEventPhotos(id,draft.photos);
   if(!added.ok)return {ok:false,message:added.error};
   clubPhotos.clearPhotoDraft(chatId);
   const result=await sendClubReviewPreview(chatId,id);
   return {ok:result.ok,message:result.ok?'✅ Добавлено фото: '+added.total+'. Черновик готов к согласованию.':
     'Фотографии сохранены, но предпросмотр не доставлен. Попробуйте открыть черновик снова.'};
 }
 return {ok:false,message:'Неизвестное действие.'};
}

async function createClubPhotoDraft(chatId,draft){
 if(!draft?.post_text||!clubPhotos.formattedOk({plain:draft.post_text,html:draft.post_html||''}))
   return {ok:false,message:'Добавьте короткий текст с подписью (до 3000 символов).'};
 if(!settings().chat_id)return {ok:false,message:'Сначала подключите Клуб партнёров.'};
 const id=Number(db.prepare("INSERT INTO partner_club_events(event_key,event_type,message,status) VALUES(?,'manual',?,'draft')")
   .run('manual:bot:'+require('node:crypto').randomUUID(),draft.post_text).lastInsertRowid);
 saveClubFormat(id,draft.post_html);
 clubPhotos.attachEventPhotos(id,draft.photos);
 const sent=await sendClubReviewPreview(chatId,id);
 if(!sent.ok){
   db.prepare('DELETE FROM partner_club_event_photos WHERE event_id=?').run(id);
   db.prepare('DELETE FROM partner_club_message_formats WHERE event_id=?').run(id);
   db.prepare('DELETE FROM partner_club_events WHERE id=?').run(id);
   return {ok:false,message:'Не удалось показать предпросмотр. В группу ничего не отправлено.'};
 }
 db.prepare("INSERT INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)")
   .run(id,String(chatId));
 cancelClubInput(chatId);
 return {ok:true,message:'✅ Черновик #'+id+' готов. Для отправки нажмите кнопку под предпросмотром выше.'};
}

// The club wakes for actual events, restart recovery and delivery retries.
// Daily records are checked only after an explicit report approval.
const CLUB_RETRY_MS=30*1000;
const CLUB_WAKE_MS=250;
function clubAutomaticReady(cfg){
 return !!(cfg.enabled && cfg.chat_id && cfg.club_started_at);
}
let workerBusy=false,workerStarted=false,workerTimer=null,workerDueAt=0,workerWakeRequested=false;
function scheduleClubWorker(delayMs){
 if(!workerStarted)return;
 const wait=Math.max(0,delayMs);
 const due=Date.now()+wait;
 if(workerTimer&&workerDueAt<=due)return; // keep the earlier wake-up
 if(workerTimer)clearTimeout(workerTimer);
 workerDueAt=due;
 workerTimer=setTimeout(()=>{
   workerTimer=null;workerDueAt=0;
   void runClubWorker();
 },wait);
 workerTimer.unref?.();
}
function parkClubWorker(){
 if(workerTimer)clearTimeout(workerTimer);
 workerTimer=null;
 workerDueAt=0;
}
function wakeQueuedPaidClubSale(){
 if(!workerStarted)return;
 if(workerBusy){workerWakeRequested=true;return;}
 scheduleClubWorker(CLUB_WAKE_MS);
}
function wakeClubWorker(){
 if(!workerStarted)return;
 try{
   if(!clubAutomaticReady(settings())){
     workerWakeRequested=false;
     parkClubWorker();
     return;
   }
 }catch(error){
   console.warn('Partner club wake:',error.message);
   scheduleClubWorker(CLUB_RETRY_MS);
   return;
 }
 wakeQueuedPaidClubSale();
}
async function sendClubUpdates(){
 if(workerBusy)return {hasMore:true};
 const cfg=settings();if(!cfg.enabled||!cfg.chat_id||!cfg.club_started_at)return {hasMore:false};
 workerBusy=true;
 try{
  const saleJobs=trackSync('club_sale_drafts',()=>drainPaidClubSales());
  const reviewer=reviewerForClub();if(!reviewer)return {hasMore:saleJobs.hasMore};
  const due=db.prepare("SELECT event_id FROM partner_club_tg_preview_jobs WHERE state IN ('pending','retry') AND next_attempt_at<=? ORDER BY next_attempt_at,event_id LIMIT 5").all(Date.now());
  for(const entry of due)await deliverAutomaticTgPreview(entry.event_id);
  // Disabled event types must not occupy the first five rows and hide new
  // sales. The query params come from fixed, known setting keys only.
  const enabled=FLAGS.filter(type=>cfg[type]===true);
  if(!enabled.length)return {hasMore:saleJobs.hasMore,previewDelay:pendingTgPreviewDelay()};
  const placeholders=enabled.map(()=>'?').join(',');
  const events=db.prepare(
    "SELECT e.* FROM partner_club_events e LEFT JOIN partner_club_reviews r ON r.event_id=e.id "+
    "WHERE r.event_id IS NULL AND e.created_at>=? AND e.status='draft' "+
    "AND e.event_type IN ("+placeholders+") ORDER BY e.id LIMIT 6"
  ).all(cfg.club_started_at,...enabled);
  for(const ev of events.slice(0,5)){
   const latest=settings();
   if(!latest.enabled)return {hasMore:false};
   if(!latest[ev.event_type])continue;
   const message='🐾 <b>Черновик для Клуба партнёров #'+ev.id+'</b>\n\n'+clubMessageHtml(ev);
   const shared=sharedReviewEnabled();
   if(shared){
     if(queueSharedAutomaticPreview(ev.id,reviewer)){
       // MAX is attempted once. Telegram retry state is independent.
       const outcomes=await Promise.allSettled([deliverAutomaticTgPreview(ev.id),sendMaxClubPreview(ev.id)]);
       if(outcomes[0].status==='rejected')throw outcomes[0].reason;
       if(outcomes[1].status==='rejected'||!outcomes[1].value?.ok)console.warn('Partner club: MAX preview unconfirmed',ev.id);
     }
   }else{
     const markup=reviewButtons(ev.id,ev.event_type==='sales');
     const result=await require('./telegram').sendToChat(reviewer,message,{reply_markup:markup});
     if(!result.ok)return {retry:true};
     db.prepare("INSERT OR IGNORE INTO partner_club_reviews(event_id,state,reviewer_chat_id,requested_at) VALUES(?,'pending',?,CURRENT_TIMESTAMP)").run(ev.id,reviewer);
   }
  }
  return {hasMore:saleJobs.hasMore||events.length>5,previewDelay:pendingTgPreviewDelay()};
 }catch(e){
  console.warn('Partner club moderation:',e.message);
  return {retry:true};
 }finally{workerBusy=false}
}
async function runClubWorker(){
 let outcome;
 try{outcome=await trackAsync('club_moderation',sendClubUpdates);}
 catch(e){console.warn('Partner club:',e.message);outcome={retry:true};}
 const wake=workerWakeRequested;
 workerWakeRequested=false;
 if(!workerStarted)return;
 let config;
 try{config=settings();}catch(error){console.warn('Partner club schedule:',error.message);scheduleClubWorker(CLUB_RETRY_MS);return;}
 if(!clubAutomaticReady(config)){parkClubWorker();return;}
 if(outcome?.retry){scheduleClubWorker(CLUB_RETRY_MS);return;}
 if(outcome?.hasMore||wake){scheduleClubWorker(CLUB_WAKE_MS);return;}
 // No midnight record calculation or idle polling.
 const delay=Number.isFinite(outcome?.previewDelay)?outcome.previewDelay:Infinity;
 if(Number.isFinite(delay))scheduleClubWorker(delay);
 else parkClubWorker();
}
function startPartnerClubWorker(){
 if(workerStarted)return;
 workerStarted=true;
 setPaidClubSaleWakeHandler(wakeQueuedPaidClubSale);
 // On restart recover existing queued drafts and sale jobs for an active club.
 // A disabled club starts no timer and creates no recurring database work.
 try{if(clubAutomaticReady(settings()))scheduleClubWorker(0);}
 catch(error){console.warn('Partner club startup:',error.message);scheduleClubWorker(CLUB_RETRY_MS);}
}
function stopPartnerClubWorker(){
 workerStarted=false;
 setPaidClubSaleWakeHandler(null);
 parkClubWorker();
 workerWakeRequested=false;
}
async function generateApprovedClubReport(type,{approved=false,chatId}={}){
  if(!approved)return {ok:false,error:'Сначала подтвердите формирование в Telegram'};
  if(type==='clubrecordday'){
    if(!chatId||!isClubModerator(chatId))return {ok:false,error:'Недостаточно прав'};
    const created=await checkDailySalesRecord(new Date(),chatId);
    return {ok:true,created,recordDay:true,message:created
      ?'✅ Рекорд за вчера найден; черновик поставлен в очередь. Публикация только после согласования.'
      :'Новый рекорд не найден, проверка отключена или вчерашний день уже проверен.'};
  }
  const types={clubdaily:'daily',clubweekly:'weekly',clubtopweek:'top_products_week',clubtopall:'top_products_all'};
  const selected=types[type];
  if(!selected)return {ok:false,error:'Неизвестный отчёт'};
  if(chatId&&!isClubModerator(chatId))return {ok:false,error:'Недостаточно прав'};
  const result=await (selected.startsWith('top_products_')
    ?topProductsMessage(selected==='top_products_week'?'week':'all'):report(selected));
  if(chatId&&!isClubModerator(chatId))return {ok:false,error:'Недостаточно прав'};
  const key='report:'+selected+':'+new Date().toISOString().slice(0,10);
  return {ok:true,created:queue(key,selected,result.message),message:result.message};
}

module.exports={generateApprovedClubReport,registerPartnerClubRoutes,settings,preview,analytics,reviewerForClub,
  dailySalesRecords:()=>readClubAnalytics('records'),checkDailySalesRecord,
  report,topProducts,topProductsMessage,recordPaidOrder,welcomeNewPoint,drainPaidClubSales,
  startPartnerClubWorker,stopPartnerClubWorker,handleClubCallback,handleClubEdit,
  isClubModerator,isMaxClubModerator,showClubDrafts,createMaxClubPost,handleMaxClubCallback,handleMaxClubEdit,cancelMaxClubEdit,
  retryClubTelegram:(chatId,text,channel='telegram')=>controlClubDelivery(chatId,text,channel,'telegram'),
  controlClubMax:(chatId,text,channel='telegram')=>controlClubDelivery(chatId,text,channel,'max'),
  startClubPost,handleClubPostInput,cancelClubInput,
  handleClubPhotoMessage,handleClubPhotoCallback,sendClubReviewPreview};
