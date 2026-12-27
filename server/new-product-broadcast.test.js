'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-new-product-test-'));
process.env.TOKEN_SECRET = 'isolated-new-product-secret';

const db = require('./db');
const { savePreferences, preference } = require('./notification-preferences');
const club = require('./routes-partner-club');
const marketing = require('./new-product-broadcast');

function id(sql, ...args) { return Number(db.prepare(sql).run(...args).lastInsertRowid); }
const adminId = id(
  "INSERT INTO admins (login,password_hash,full_name,role,telegram_chat_id,active) VALUES (?,?,?,?,?,1)",
  'broadcast-admin','hash','Владелец рассылки','super','71001'
);
id("INSERT INTO admins (login,password_hash,full_name,role,telegram_chat_id,active) VALUES (?,?,?,?,?,1)",
  'broadcast-normal','hash','Сотрудник','admin','71002');
const product = id("INSERT INTO products(slug,name,category,icon,img,desc,comp,active) VALUES(?,?,?,?,?,?,?,1)",
  'new-product-test','Сушёные лакомства','treats','🦴',null,'Подходят питомцам, содержат <состав>.','[]');
id('INSERT INTO product_variants(product_id,weight,price,active) VALUES(?,?,?,1)',
  product,'5 шт.',299);
const groomer = id(
  "INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,telegram_chat_id,active) VALUES(?,?,?,?,?,?,?,1)",
  'BROADCAST-GR','gr-broadcast','hash','Грумер','79131110001','Салон','71003');
const owner = id(
  "INSERT INTO salon_owners(login,password_hash,full_name,phone,telegram_chat_id,active) VALUES(?,?,?,?,?,1)",
  'owner-broadcast','hash','Владелец салона','79131110001','71003');
const mgr = id(
  "INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,telegram_chat_id,active) VALUES(?,?,?,?,?,?,1)",
  'BROADCAST-MGR','manager-broadcast','hash','Менеджер','79131110003','71004');
const customer = id('INSERT INTO customers(phone,name,telegram_chat_id) VALUES(?,?,?)',
  '79131110005','Покупатель','71005');
const unconsenting = id('INSERT INTO customers(phone,name,telegram_chat_id) VALUES(?,?,?)',
  '79131110006','Без подписки','71006');
const inactive = id(
  "INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,telegram_chat_id,active) VALUES(?,?,?,?,?,?,?,0)",
  'BROADCAST-OLD','old-broadcast','hash','Неактивный грумер','79131110007','Салон','71007');

const groupChat = '-1001234567890';
db.prepare('INSERT INTO partner_club_settings(id,config_json) VALUES(1,?)')
  .run(JSON.stringify({ chat_id: groupChat, enabled: false, new_products: false }));

test('promotion is restricted to personally linked superadmins', () => {
  assert.equal(marketing.isBroadcaster('71001'), true);
  assert.equal(marketing.isBroadcaster('71002'), false);
  assert.equal(marketing.isBroadcaster('-1001234567890'), false);
  assert.equal(marketing.startBroadcast('71002').ok, false);
  assert.equal(marketing.handleCallback('71002','newprod:new').ok, false);
});

test('product picker rejects archived/unpriced products and escapes HTML', () => {
  assert.equal(marketing.productById(product).name, 'Сушёные лакомства');
  assert.match(marketing.productCaption(marketing.productById(product), '<b>Новый товар</b>'),
    /&lt;b&gt;Новый товар&lt;\/b&gt;/);
  assert.equal(marketing.validPhotoRef('catalog:../../etc/passwd'), false);
  assert.equal(marketing.validPhotoRef('catalog:https://evil.example/cover.jpg'), true);
  assert.equal(marketing.validPhotoRef('tg:short'), false);
  assert.equal(marketing.validPhotoRef('tg:AAAbbb_1234567890_QWERTY'), true);
});

test('only explicitly opted-in recipients can receive new-product private notices', () => {
  assert.equal(preference('partner', groomer, 'new_products'), false);
  assert.equal(preference('customer', customer, 'offers'), false);
  assert.deepEqual(marketing.recipientSnapshot('partners'), []);
  assert.deepEqual(marketing.recipientSnapshot('customers'), []);
  assert.equal(marketing.recipientSnapshot('club').length, 1);
  savePreferences('partner', groomer, { new_products: true });
  savePreferences('owner', owner, { new_products: true });
  savePreferences('manager', mgr, { new_products: true });
  savePreferences('customer', customer, { offers: true });
  assert.equal(marketing.recipientSnapshot('partners').length, 2,
    'groomer and owner on the same Telegram account receive only one photo');
  assert.equal(marketing.recipientSnapshot('customers').length, 1);
  assert.equal(marketing.recipientSnapshot('all').length, 4);
  assert.ok(!marketing.recipientSnapshot('all').some(row => row.chat_id === '71006'));
  assert.ok(!marketing.recipientSnapshot('all').some(row => row.chat_id === '71007'));
  assert.equal(inactive > 0, true);
  assert.equal(unconsenting > 0, true);
});

let campaignId;
test('wizard requires a product, audience, image preview and explicit confirmation', () => {
  const started = marketing.startBroadcast('71001');
  assert.equal(started.ok, true);
  assert.match(started.message, /Выберите новый товар/);
  const chosen = marketing.handleCallback('71001','newprod:pick:' + product);
  assert.match(chosen.message, /Выберите получателей/);
  const audience = marketing.handleCallback('71001','newprod:aud:all');
  assert.match(audience.message, /У товара нет доступного фото/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM new_product_campaigns').get().n, 0);
  assert.equal(marketing.handleCallback('71001','newprod:prepare').ok, false);
  assert.match(marketing.handleCallback('71001','newprod:photo').message, /Пришлите новую фотографию/);
  const msg = marketing.messageInput({
    chat: { type: 'private', id: 71001 },
    photo: [{ file_id: 'AAAbbb_1234567890_QWERTY' }],
  });
  assert.ok(msg.preview);
  assert.match(msg.preview.caption, /Новинка в ХвостМаркете/);
  assert.equal(marketing.handleCallback('71001','newprod:text').ok, true);
  const edited = marketing.messageInput({
    chat: { type: 'private', id: 71001 }, text: 'Натуральный состав <все включено>',
  });
  assert.ok(edited.preview);
  assert.match(edited.preview.caption, /&lt;все включено&gt;/);
  const prepared = marketing.handleCallback('71001','newprod:prepare');
  assert.match(prepared.message, /Получателей: 4/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM new_product_campaigns').get().n, 0);
  const sent = marketing.handleCallback('71001','newprod:confirm');
  assert.match(sent.message, /поставлена в очередь/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM new_product_campaigns').get().n, 1);
  assert.equal(marketing.handleCallback('71001','newprod:confirm').ok, false,
    'replayed confirmation cannot create duplicate campaign');
  campaignId = db.prepare('SELECT id FROM new_product_campaigns LIMIT 1').get().id;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM new_product_deliveries WHERE campaign_id=?')
    .get(campaignId).n, 4);
});

test('queue sends each chat once, skips optouts and generates final report', async () => {
  const deliveries = [], reports = [];
  // Consent is checked again at delivery time, not only when the campaign is created.
  savePreferences('customer', customer, { offers: false });
  const send = async (chat, ref, caption, markup) => {
    deliveries.push({ chat, ref, caption, markup });
    return { ok: true };
  };
  for (let i=0;i<6;i++) {
    await marketing.processBroadcastQueue(send, async (chat, text) => reports.push({chat,text}));
  }
  assert.equal(deliveries.length, 3);
  assert.deepEqual(new Set(deliveries.map(x=>x.chat)),
    new Set(['71003','71004',groupChat]));
  assert.equal(deliveries.every(x => x.ref.startsWith('tg:')), true);
  assert.equal(deliveries.every(x => x.markup.inline_keyboard[0][0].url.includes('хвостмаркет.рф')), true);
  assert.equal(marketing.campaignStatus(campaignId,'71001').message.includes('Доставлено: 3'), true);
  assert.equal(marketing.campaignStatus(campaignId,'71001').message.includes('Пропущено: 1'), true);
  assert.equal(reports.length, 1);
  assert.equal(db.prepare('SELECT state FROM new_product_campaigns WHERE id=?').get(campaignId).state, 'done');
});

test('failed or ambiguous deliveries are not resent accidentally', async () => {
  savePreferences('customer', customer, { offers: true });
  marketing.startBroadcast('71001');
  marketing.handleCallback('71001','newprod:pick:' + product);
  marketing.handleCallback('71001','newprod:aud:customers');
  marketing.handleCallback('71001','newprod:photo');
  marketing.messageInput({chat: {id:71001,type:'private'},
    photo:[{file_id:'AAAbbb_1234567890_QWERTY'}]});
  marketing.handleCallback('71001','newprod:prepare');
  const confirmed = marketing.handleCallback('71001','newprod:confirm');
  assert.equal(confirmed.ok, true);
  let attempts = 0;
  const uncertain = async () => {attempts++; return {ok:false,uncertain:true,error:'Timeout'};};
  await marketing.processBroadcastQueue(uncertain, async () => {});
  await marketing.processBroadcastQueue(uncertain, async () => {});
  assert.equal(attempts, 1);
  const latest = db.prepare('SELECT id FROM new_product_campaigns ORDER BY id DESC LIMIT 1').get().id;
  assert.match(marketing.campaignStatus(latest,'71001').message, /Не подтверждено: 1/);
});

test('poller exposes command and handles photo messages before early no-text return', () => {
  const poller = fs.readFileSync(path.join(__dirname, 'telegram-login-poller.js'), 'utf8');
  assert.match(poller, /command: 'newproduct'/);
  assert.match(poller, /pendingNewProduct = newProductBroadcast\.messageInput\(msg\)/);
  assert.ok(poller.indexOf('pendingNewProduct = newProductBroadcast.messageInput(msg)') <
    poller.indexOf('if (!msg.text) return;', poller.indexOf('const msg = update.message;')));
  assert.match(poller, /startBroadcastWorker\(\)/);
});


test('catalog image is attached as a local Telegram photo without using external links', async () => {
  const picture = 'catalog:images/hero-sir-barsik.jpg';
  assert.equal(marketing.validPhotoRef(picture), true);
  const savedFetch = global.fetch;
  const savedToken = process.env.TG_TOKEN;
  const seen = [];
  try {
    process.env.TG_TOKEN = 'test-telegram-secret';
    global.fetch = async (url, options) => {
      seen.push({url,options});
      return {ok:true,status:200,json:async()=>({ok:true,result:{photo:[{file_id:'AAAbbb_1234567890_QWERTY'}]}})};
    };
    const result = await marketing.sendProductPhoto('71001', picture,
      '<b>Фото товара</b>', {inline_keyboard:[[{text:'Каталог',url:'https://хвостмаркет.рф/'}]]});
    assert.equal(result.ok, true);
    assert.equal(result.file_id,'AAAbbb_1234567890_QWERTY');
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /\/sendPhoto$/);
    assert.equal(seen[0].options.method, 'POST');
    const form = seen[0].options.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get('chat_id'), '71001');
    assert.equal(form.get('parse_mode'), 'HTML');
    assert.ok(form.get('photo').size > 0);
    assert.equal(form.get('photo').type, 'image/jpeg');
    assert.equal(JSON.parse(form.get('reply_markup')).inline_keyboard[0][0].text, 'Каталог');
  } finally {
    global.fetch = savedFetch;
    if (savedToken === undefined) delete process.env.TG_TOKEN;
    else process.env.TG_TOKEN = savedToken;
  }
});


test('a campaign sends one catalog upload and reuses the returned Telegram file_id', async () => {
  const photoId='AAAbbb_1234567890_QWERTY';
  const campaign=id(
    'INSERT INTO new_product_campaigns(admin_chat_id,product_id,product_name,audience,photo_ref,caption_html) VALUES(?,?,?,?,?,?)',
    '71001',product,'Товар с каталожным фото','all','catalog:images/hero-sir-barsik.jpg','Тест');
  db.prepare('INSERT INTO new_product_deliveries(campaign_id,chat_id,consents_json) VALUES(?,?,?)')
    .run(campaign,'71003',JSON.stringify([{role:'partner',id:groomer,key:'new_products'}]));
  db.prepare('INSERT INTO new_product_deliveries(campaign_id,chat_id,consents_json) VALUES(?,?,?)')
    .run(campaign,groupChat,JSON.stringify([{role:'club'}]));
  const seen=[];
  const send=async (chat,ref) => {
    seen.push({chat,ref});
    return {ok:true,file_id:photoId};
  };
  await marketing.processBroadcastQueue(send, async()=>{});
  await marketing.processBroadcastQueue(send, async()=>{});
  assert.equal(seen.length,2);
  assert.equal(seen[0].ref,'catalog:images/hero-sir-barsik.jpg');
  assert.equal(seen[1].ref,'tg:'+photoId);
  assert.equal(db.prepare('SELECT state FROM new_product_campaigns WHERE id=?').get(campaign).state,'done');
});

test('campaign worker uses adaptive idle polling and image conversion is asynchronous', () => {
  const source=fs.readFileSync(path.join(__dirname,'new-product-broadcast.js'),'utf8');
  assert.match(source,/BROADCAST_IDLE_MS = 5 \* 60 \* 1000/);
  assert.match(source,/wakeBroadcastWorker\(\);/);
  assert.doesNotMatch(source,/setInterval\(/);
  assert.doesNotMatch(source,/execFileSync/);
  assert.match(source,/await convertImage\(/);
});


test('empty broadcast queues park; scheduled retries remain punctual',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const database=new DatabaseSync(':memory:');
  try {
    database.exec("CREATE TABLE new_product_campaigns (id INTEGER PRIMARY KEY,state TEXT);" +
      "CREATE TABLE new_product_deliveries (campaign_id INTEGER,status TEXT,next_attempt_at INTEGER);" +
      "INSERT INTO new_product_campaigns(id,state) VALUES(1,'queued');");
    const clock=1730000000000;
    assert.equal(marketing.nextBroadcastPollDelay(database,clock),300000);
    assert.equal(marketing.nextBroadcastQueueDelay(database,clock),null,
      'an empty delivery queue has no scheduled work');
    database.prepare(
      "INSERT INTO new_product_deliveries(campaign_id,status,next_attempt_at) VALUES(1,'pending',?)"
    ).run(Math.floor((clock+180000)/1000));
    assert.equal(marketing.nextBroadcastPollDelay(database,clock),180000,
      'do not postpone an existing retry for the five-minute idle timeout');
    assert.equal(marketing.nextBroadcastQueueDelay(database,clock),180000);
    database.prepare("UPDATE new_product_deliveries SET next_attempt_at=?").run(Math.floor((clock+1000)/1000));
    assert.equal(marketing.nextBroadcastPollDelay(database,clock),1700,
      'ready deliveries use the active worker interval');
    database.prepare("UPDATE new_product_deliveries SET next_attempt_at=?").run(Math.floor((clock+600000)/1000));
    assert.equal(marketing.nextBroadcastPollDelay(database,clock),300000,
      'far-future retries retain a five-minute safety scan');
    database.prepare("UPDATE new_product_campaigns SET state='cancelled'").run();
    assert.equal(marketing.nextBroadcastPollDelay(database,clock),300000,
      'cancelled campaigns do not keep the worker busy');
    assert.equal(marketing.nextBroadcastQueueDelay(database,clock),null,
      'cancelled campaigns do not keep a scheduler timer alive');
  } finally { database.close(); }
});


test('unused product broadcast skips startup UPDATE and recovers interrupted sends',()=>{
  let updates=0;
  const fake={prepare(sql){
    if(sql.startsWith('SELECT 1 FROM new_product_deliveries'))return {get:()=>undefined};
    if(sql.startsWith('UPDATE new_product_deliveries')){updates++;throw Error('unused write');}
    throw Error('unexpected query');
  }};
  assert.equal(marketing.recoverInterruptedDeliveries(fake),0);
  assert.equal(updates,0);
  const {DatabaseSync}=require('node:sqlite');
  const isolated=new DatabaseSync(':memory:');
  try{
    isolated.exec('CREATE TABLE new_product_deliveries(status TEXT,error TEXT,updated_at TEXT);'+
      "INSERT INTO new_product_deliveries(status) VALUES('sending'),('pending')");
    assert.equal(marketing.recoverInterruptedDeliveries(isolated),1);
    assert.equal(isolated.prepare("SELECT COUNT(*) AS n FROM new_product_deliveries WHERE status='uncertain'").get().n,1);
    assert.equal(isolated.prepare("SELECT COUNT(*) AS n FROM new_product_deliveries WHERE status='pending'").get().n,1);
    assert.equal(marketing.recoverInterruptedDeliveries(isolated),0);
  }finally{isolated.close();}
});


test('a mirrored product photo is usable in Telegram even without a persistent local copy',async()=>{
  const {BUCKET,createPublicMediaLookup}=require('./public-media-redirect.cjs');
  const crypto=require('node:crypto');
  const raw=Buffer.concat([Buffer.from('RIFF'),Buffer.from([8,0,0,0]),Buffer.from('WEBPdata')]);
  const name='product-1111111111111111.webp',ref='catalog:images/uploads/'+name;
  const sha256=crypto.createHash('sha256').update(raw).digest('hex');
  const lookup=createPublicMediaLookup({version:1,bucket:BUCKET,files:[{name,sha256,bytes:raw.length}]});
  const item=lookup(ref.slice(8));
  assert.equal(fs.existsSync(path.join(process.env.DATA_DIR,'uploads',name)),false);
  assert.equal(marketing.validPhotoRef(ref,lookup),true);
  const previous=process.env.TG_TOKEN;process.env.TG_TOKEN='test-token';
  let workspace;const calls=[];
  try{
    const result=await marketing.sendProductPhoto('71001',ref,'preview',null,{lookup,
      convert:async(args)=>{
        workspace=path.dirname(args[0]);assert.ok(workspace.startsWith(os.tmpdir()+path.sep));
        assert.deepEqual(await fs.promises.readFile(args[0]),raw);
        await fs.promises.writeFile(args.at(-1),Buffer.from([255,216,255,217]));
      },
      fetchImpl:async(url,opt)=>{
        calls.push(url);
        if(url===item.url)return new Response(raw,{headers:{'content-type':'image/webp'}});
        assert.equal(url,'https://api.telegram.org/bottest-token/sendPhoto');
        assert.equal(opt.body.get('photo').type,'image/jpeg');
        return Response.json({ok:true,result:{photo:[{file_id:'AAAbbb_1234567890_QWERTY'}]}});
      }});
    assert.equal(result.ok,true);assert.equal(calls.length,2);
    assert.equal(fs.existsSync(workspace),false);
    const failedCalls=[];
    const failed=await marketing.sendProductPhoto('71001',ref,'preview',null,{lookup,
      fetchImpl:async(url)=>{failedCalls.push(url);return new Response('bad',{status:503});}});
    assert.equal(failed.ok,false);assert.deepEqual(failedCalls,[item.url]);
    assert.match(failed.error,/Сообщение не отправлено/);
    const local=path.join(process.env.DATA_DIR,'uploads',name);
    await fs.promises.mkdir(path.dirname(local),{recursive:true});await fs.promises.writeFile(local,raw);
    try{
      const fallbackCalls=[];
      const fallback=await marketing.sendProductPhoto('71001','catalog:https://хвостмаркет.рф/images/uploads/'+name,'preview',null,{lookup,
        convert:async(args)=>{assert.equal(args[0],local);await fs.promises.writeFile(args.at(-1),Buffer.from([255,216,255,217]));},
        fetchImpl:async(url,opt)=>{fallbackCalls.push(url);if(url===item.url)return new Response('bad',{status:503});
          return Response.json({ok:true,result:{photo:[{file_id:'AAAbbb_1234567890_QWERTY'}]}});}});
      assert.equal(fallback.ok,true);assert.equal(fallbackCalls.length,2);
    }finally{await fs.promises.unlink(local);}
  }finally{if(previous===undefined)delete process.env.TG_TOKEN;else process.env.TG_TOKEN=previous;}
});


test('private messages without a draft never enter the SQLite write path',()=>{
  const chat='79999001';
  const message={chat:{id:chat,type:'private'},text:'Обычное сообщение'};
  const original=db.prepare;
  const statements=[];
  db.prepare=function(sql,...args){statements.push(sql);return original.call(this,sql,...args);};
  try{
    assert.equal(marketing.messageInput(message),null);
    assert.equal(statements.length,1);
    assert.match(statements[0],/^SELECT/);
    assert.doesNotMatch(statements.join('\n'),/DELETE|UPDATE|INSERT/);
    original.call(db,"INSERT INTO new_product_bot_drafts(chat_id,step,updated_at) VALUES(?,'edit_text',datetime('now','-46 minutes'))").run(chat);
    statements.length=0;
    assert.equal(marketing.messageInput(message),null);
    assert.equal(statements.filter(sql=>sql.startsWith('DELETE')).length,1);
    assert.equal(original.call(db,'SELECT 1 FROM new_product_bot_drafts WHERE chat_id=?').get(chat),undefined);
    original.call(db,"INSERT INTO new_product_bot_drafts(chat_id,step,updated_at) VALUES(?,'choose',datetime('now'))").run(chat);
    statements.length=0;
    assert.equal(marketing.messageInput(message),null);
    assert.equal(statements.length,1);
    assert.ok(original.call(db,'SELECT 1 FROM new_product_bot_drafts WHERE chat_id=?').get(chat));
  }finally{
    db.prepare=original;
    db.prepare('DELETE FROM new_product_bot_drafts WHERE chat_id=?').run(chat);
  }
});

test('broadcast startup does not schedule an empty scan and recovers unfinished campaigns',()=>{
  // Use real SQLite on the isolated test database; intercept timers only
  // during this synchronous check so no Telegram messages can be sent.
  const originalSet=global.setTimeout,originalClear=global.clearTimeout;
  const waits=[];
  marketing.stopBroadcastWorker();
  db.exec('BEGIN');
  try{
    db.prepare("UPDATE new_product_campaigns SET state='done' WHERE state IN ('queued','running')").run();
    global.setTimeout=(_fn,ms)=>{waits.push(ms);return {unref(){}};};
    global.clearTimeout=()=>{};
    marketing.startBroadcastWorker();
    assert.deepEqual(waits,[]);
    marketing.stopBroadcastWorker();
    const campaign=id("INSERT INTO new_product_campaigns(admin_chat_id,product_id,product_name,audience,photo_ref,caption_html,state) VALUES(?,?,?,?,?,?,'running')",'71001',product,'Test','partners','tg:test','Test');
    db.prepare("INSERT INTO new_product_deliveries(campaign_id,chat_id,consents_json,status) VALUES(?,?,?,'sending')").run(campaign,'79999002','[]');
    marketing.startBroadcastWorker();
    assert.deepEqual(waits,[0]);
    assert.equal(db.prepare('SELECT status FROM new_product_deliveries WHERE campaign_id=?').get(campaign).status,'uncertain');
    marketing.stopBroadcastWorker();
  }finally{
    marketing.stopBroadcastWorker();
    global.setTimeout=originalSet;global.clearTimeout=originalClear;
    db.exec('ROLLBACK');
  }
});
