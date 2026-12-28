'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-notification-prefs-'));
process.env.TOKEN_SECRET='isolated-notification-preferences-test-secret';

const db=require('./db');
require('./business-founders');
const {signToken}=require('./auth');
const {preference,describe,savePreferences}=require('./notification-preferences');
const {registerNotificationPreferenceRoutes}=require('./routes-notification-preferences');

function invoke(method,token,body) {
  const routes={};
  registerNotificationPreferenceRoutes({
    get(path,handler){routes['GET '+path]=handler;},
    put(path,handler){routes['PUT '+path]=handler;},
  });
  const res={status:0,writeHead(status){this.status=status;},end(raw){this.result=JSON.parse(raw);}};
  const req={headers:{authorization:token?'Bearer '+token:''}};
  routes[method+' /api/me/notifications'](req,res,{body});
  return res;
}
db.prepare("INSERT INTO points(id,name,addr,icon,active) VALUES ('test-salon','Тестовый салон','Мира 1','🐾',1)").run();
const c=Number(db.prepare('INSERT INTO customers(phone,name,telegram_chat_id) VALUES (?,?,?)')
  .run('79135550001','Покупатель','11001').lastInsertRowid);
const p=Number(db.prepare(
  'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,telegram_chat_id,active) VALUES (?,?,?,?,?,?,?,?,1)'
).run('GR-notify-1','groomer-notify-1','hash','Грумер','79135550002','Тестовый салон','test-salon','11002').lastInsertRowid);
const o=Number(db.prepare(
  'INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,telegram_chat_id,active) VALUES (?,?,?,?,?,?,1)'
).run('owner-notify-1','hash','Владелец','79135550002','test-salon','11002').lastInsertRowid);
const m=Number(db.prepare(
  'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,telegram_chat_id,active) VALUES (?,?,?,?,?,?,1)'
).run('M-notify-1','manager-notify-1','hash','Менеджер','79135550003','11003').lastInsertRowid);
const a=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,full_name,telegram_chat_id,role,active) VALUES (?,?,?,?,?,1)'
).run('admin-notify-1','hash','Администратор','11004','super').lastInsertRowid);
const f=db.prepare('SELECT id FROM business_founders WHERE full_name=?').get('Лакомых Алексей').id;
db.prepare('UPDATE business_founders SET active=1,telegram_chat_id=? WHERE id=?').run('11005',f);

test('per-role defaults retain existing personal notices, restrict new broadcasts and marketing',()=>{
  assert.equal(preference('customer',c,'purchase'),true);
  assert.equal(preference('customer',c,'offers'),false);
  assert.equal(preference('partner',p,'sales'),true);
  assert.equal(preference('partner',p,'payouts'),true);
  assert.equal(preference('owner',o,'sales'),false);
  assert.equal(preference('owner',o,'payouts'),true);
  assert.equal(preference('manager',m,'sales'),true);
  assert.equal(preference('manager',m,'messages'),true);
  assert.equal(preference('owner',o,'messages'),true);
  assert.equal(preference('partner',p,'messages'),true);
  assert.equal(preference('admin',a,'sales'),false);
  assert.equal(preference('admin',a,'bot_connections'),true);
  assert.equal(preference('partner',p,'bot_connections'),false);
  assert.equal(preference('founder',f,'sales'),false);
  assert.equal(preference('founder',f,'bot_connections'),false);
  assert.equal(preference('owner',o,'unrecognized-topic'),false);
});

test('settings route belongs to signed active account and cannot alter another role',()=>{
  const partner=signToken({role:'partner',id:p});
  const owner=signToken({role:'owner',id:o});
  const start=invoke('GET',partner);
  assert.equal(start.status,200);
  assert.equal(start.result.role,'partner');
  assert.deepEqual(start.result.settings.map(x=>x.key),['sales','payouts','new_products','messages']);

  const saved=invoke('PUT',partner,{settings:{sales:false}});
  assert.equal(saved.status,200);
  assert.equal(preference('partner',p,'sales'),false);
  assert.equal(preference('owner',o,'sales'),false);
  assert.equal(preference('partner',p,'payouts'),true);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM notification_preferences').get().count,1);

  const own=invoke('PUT',owner,{settings:{sales:true,payouts:false}});
  assert.equal(own.status,200);
  assert.equal(preference('owner',o,'sales'),true);
  assert.equal(preference('owner',o,'payouts'),false);
  assert.equal(preference('partner',p,'sales'),false);

  assert.equal(invoke('GET','').status,401);
  assert.equal(invoke('PUT',partner,{settings:{sales:'false'}}).status,400);
  assert.equal(invoke('PUT',partner,{settings:{admin_sales:true}}).status,400);
  assert.equal(invoke('PUT',partner,{settings:{sales:false,unknown:true}}).status,400);
  assert.equal(invoke('PUT',partner,{settings:{}}).status,400);
  assert.equal(invoke('PUT',partner,{settings:null}).status,400);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(p);
  assert.equal(invoke('GET',partner).status,403);
  assert.equal(invoke('PUT',partner,{settings:{sales:true}}).status,403);
  db.prepare('UPDATE partners SET active=1 WHERE id=?').run(p);
});

test('transactional purchase receipt cannot be switched off, while offers require opt-in',()=>{
  const token=signToken({role:'customer',id:c});
  assert.equal(invoke('PUT',token,{settings:{purchase:false}}).status,400);
  assert.equal(invoke('PUT',token,{settings:{offers:true}}).status,200);
  assert.equal(preference('customer',c,'offers'),true);
  assert.equal(invoke('PUT',token,{settings:{offers:false}}).status,200);
  assert.equal(preference('customer',c,'offers'),false);
  db.prepare("INSERT OR REPLACE INTO notification_preferences(recipient_role,recipient_id,notification_key,enabled) VALUES ('customer',?,'purchase',0)").run(c);
  assert.equal(preference('customer',c,'purchase'),true,'mandatory receipts ignore malformed stored preferences');
  assert.equal(describe('customer',c).find(x=>x.key==='purchase').locked,true);
});

test('private paid sale notices actually respect settings; owner/admin/founder only opt-in',async()=>{
  // Reset explicitly so this regression never depends on earlier test order.
  assert.equal(savePreferences('partner',p,{sales:false}).ok,true);
  assert.equal(savePreferences('owner',o,{sales:false}).ok,true);
  const telegram=require('./telegram');
  const real=telegram.sendToChat;
  const deliveries=[];
  telegram.sendToChat=async (chatId,body)=>{
    deliveries.push({chatId:String(chatId),body});
    return {ok:true};
  };
  try {
    const path=require.resolve('./order-notifications');
    delete require.cache[path];
    const {sendPaidOrderNotifications}=require('./order-notifications');
    const order={
      customer_phone:'79135550001',customer_name:'Покупатель',customer_lname:'',
      point_id:'test-salon',partner_id:p,pickup_point:'Тестовый салон',
      order_code:'QR-test-101',commission_rate:.15,total:200,
    };
    const items=[{name:'Сердце говяжье',weight:'50 г',qty:1,price:200}];
    let sent=await sendPaidOrderNotifications(order,items);
    assert.deepEqual(sent.attempted,['customer'],'groomer opted out and only purchase receipt is mandatory');
    assert.deepEqual(deliveries.map(x=>x.chatId),['11001']);
    assert.match(deliveries[0].body,/Заказ оплачен/);
    deliveries.length=0;

    assert.equal(savePreferences('owner',o,{sales:true}).ok,true);
    assert.equal(savePreferences('admin',a,{sales:true}).ok,true);
    // Superadmins now receive a separate paid-sale profit breakdown, not a
    // second generic optional sales notice for the same order.
    assert.equal(savePreferences('founder',f,{sales:true}).ok,true);
    sent=await sendPaidOrderNotifications(order,items);
    assert.deepEqual(sent.attempted,['customer','owner','founder']);
    assert.deepEqual(deliveries.map(x=>x.chatId),['11001','11002','11005']);
    for(const row of deliveries.slice(1)) {
      assert.doesNotMatch(row.body,/Покупатель|79135550001/,
        'private optional reports should not disclose a customer phone/name');
    }
    deliveries.length=0;
    savePreferences('partner',p,{sales:true});
    savePreferences('owner',o,{sales:false});
    sent=await sendPaidOrderNotifications(order,items);
    assert.deepEqual(sent.attempted,['customer','partner','founder']);
    assert.deepEqual(deliveries.map(x=>x.chatId),['11001','11002','11005']);
    assert.doesNotMatch(deliveries.find(x=>x.chatId==='11002').body,/79135550001|Покупатель/);
    // Same Telegram user is groomer + owner. Opting into both roles never
    // generates two copies of a single sale; personal groomer card wins.
    deliveries.length=0;
    savePreferences('owner',o,{sales:true});
    sent=await sendPaidOrderNotifications(order,items);
    assert.deepEqual(sent.attempted,['customer','partner','founder']);
    assert.equal(deliveries.filter(x=>x.chatId==='11002').length,1);
    assert.match(deliveries.find(x=>x.chatId==='11002').body,/Новая продажа у вас/);
  } finally {
    telegram.sendToChat=real;
    delete require.cache[require.resolve('./order-notifications')];
  }
});


test('legacy Telegram tokens cannot send staff sale notice to a chat bound only by phone',()=>{
  const {connectedChatId}=require('./order-notifications');
  const original=db.prepare('SELECT telegram_chat_id FROM partners WHERE id=?').get(p).telegram_chat_id;
  db.prepare('UPDATE partners SET telegram_chat_id=NULL WHERE id=?').run(p);
  try {
    db.prepare(
      "INSERT INTO telegram_login_tokens(token,phone,role,account_id,verified,chat_id,expires_at) "+
      "VALUES (?,?,?,?,1,?,datetime('now','+1 hour'))"
    ).run('legacy-phone-only','79135550002','partner',null,'99111');
    assert.equal(connectedChatId('partner',{id:p,phone:'79135550002',telegram_chat_id:null}),null);
    db.prepare(
      "INSERT INTO telegram_login_tokens(token,phone,role,account_id,verified,chat_id,expires_at) "+
      "VALUES (?,?,?,?,1,?,datetime('now','+1 hour'))"
    ).run('verified-account-bound','79135550002','partner',p,'99112');
    assert.equal(connectedChatId('partner',{id:p,phone:'79135550002',telegram_chat_id:null}),'99112');
    assert.equal(connectedChatId('owner',{id:o,phone:'79135550002',telegram_chat_id:null}),null);
  } finally {
    db.prepare('UPDATE partners SET telegram_chat_id=? WHERE id=?').run(original,p);
  }
});

test('a sale is not sent to a guessed manager if multiple or inactive assignments exist',async()=>{
  const telegram=require('./telegram');
  const old=telegram.sendToChat;
  const chats=[];
  telegram.sendToChat=async(chatId,body)=>{chats.push({chatId:String(chatId),body});return {ok:true};};
  const modulePath=require.resolve('./order-notifications');
  delete require.cache[modulePath];
  const {sendPaidOrderNotifications}=require('./order-notifications');
  const another=Number(db.prepare(
    'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,telegram_chat_id,active) '+
    'VALUES (?,?,?,?,?,?,1)'
  ).run('M-notify-2','manager-notify-2','hash','Другой менеджер','79135550123','11006').lastInsertRowid);
  const link=db.prepare(
    'INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES (?,?,?,?)'
  );
  link.run(m,'test-salon','Тестовый салон','Грумминг');
  link.run(another,'test-salon','Тестовый салон','Грумминг');
  const order={customer_phone:'79135550001',customer_name:'Покупатель',
    customer_lname:'',point_id:'test-salon',partner_id:p,
    pickup_point:'Тестовый салон',order_code:'QR-test-no-manager',commission_rate:.15,total:200};
  const items=[{name:'Сердце говяжье',weight:'50 г',qty:1,price:200}];
  try {
    db.prepare('UPDATE points SET manager_id=NULL WHERE id=?').run('test-salon');
    await sendPaidOrderNotifications(order,items);
    assert.equal(chats.some(x=>x.chatId==='11003'||x.chatId==='11006'),false);
    chats.length=0;
    db.prepare('UPDATE points SET manager_id=? WHERE id=?').run(m,'test-salon');
    await sendPaidOrderNotifications(order,items);
    assert.equal(chats.filter(x=>x.chatId==='11003').length,1);
    assert.equal(chats.filter(x=>x.chatId==='11006').length,0);
    assert.doesNotMatch(chats.find(x=>x.chatId==='11003').body,/79135550001|Покупатель/);
    chats.length=0;
    db.prepare('UPDATE managers SET active=0 WHERE id=?').run(m);
    assert.equal(db.prepare('SELECT telegram_chat_id FROM managers WHERE id=?').get(m).telegram_chat_id,null);
    await sendPaidOrderNotifications(order,items);
    assert.equal(chats.some(x=>x.chatId==='11003'||x.chatId==='11006'),false);
  } finally {
    // Restore the shared fixture with a confirmed chat for subsequent
    // payout tests. Production reactivation requires a fresh connection.
    db.prepare('UPDATE managers SET active=1,telegram_chat_id=? WHERE id=?').run('11003',m);
    db.prepare('UPDATE points SET manager_id=NULL WHERE id=?').run('test-salon');
    telegram.sendToChat=old;
    delete require.cache[modulePath];
  }
});

test('customer offer consent remains explicit and retired Win-back cannot send or award bonuses',()=>{
  const routes={};
  require('./winback').registerWinbackRoutes({
    get:(url,fn)=>routes['GET '+url]=fn,
    post:(url,fn)=>routes['POST '+url]=fn
  });
  const token=signToken({role:'admin',id:a,adminRole:'super'});
  const before=db.prepare('SELECT bones_balance,winback_sent_at FROM customers WHERE id=?').get(c);
  try{
    for(const enabled of [false,true]){
      savePreferences('customer',c,{offers:enabled});
      assert.equal(preference('customer',c,'offers'),enabled);
      for(const name of ['GET /api/admin/winback/candidates','POST /api/admin/winback/run']){
        const res={status:0,writeHead(status){this.status=status;},end(raw){this.result=JSON.parse(raw);}};
        routes[name]({headers:{authorization:'Bearer '+token}},res,{body:{},query:{},params:{}});
        assert.equal(res.status,410);
        assert.equal(res.result.code,'WINBACK_RETIRED');
      }
    }
    assert.deepEqual(db.prepare('SELECT bones_balance,winback_sent_at FROM customers WHERE id=?').get(c),before);
  }finally{savePreferences('customer',c,{offers:false});}
});

test('recorded payout notices obey independent partner/owner/manager toggles without reserving suppressed deliveries',async()=>{
  const telegram=require('./telegram');
  const old=telegram.sendToChat;
  const chats=[];
  telegram.sendToChat=async(chat,message)=>{chats.push({chat:String(chat),message});return {ok:true};};
  const file=require.resolve('./payout-reminders');
  delete require.cache[file];
  try {
    const payouts=require('./payout-reminders');
    savePreferences('partner',p,{payouts:false});
    savePreferences('owner',o,{payouts:false});
    savePreferences('manager',m,{payouts:false});
    const partnerPayout={id:90001,paid_at:'2026-11-01 11:00:00'};
    const ownerPayout={id:90002,paid_at:'2026-11-01 11:00:00'};
    assert.equal((await payouts.sendPartnerPayoutNotification(p,partnerPayout,'Оплачено'))[0].disabled,true);
    assert.equal((await payouts.sendOwnerPayoutNotification(o,ownerPayout,'Оплачено'))[0].disabled,true);
    assert.equal((await payouts.sendManagerPayoutNotification(m,{id:90003},'Оплачено','launch_bonus'))[0].disabled,true);
    assert.deepEqual(chats,[]);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM payout_notification_log').get().n,0,
      'suppressed payouts should not occupy a delivery reservation');
    savePreferences('partner',p,{payouts:true});
    savePreferences('owner',o,{payouts:true});
    savePreferences('manager',m,{payouts:true});
    assert.equal((await payouts.sendPartnerPayoutNotification(p,partnerPayout,'Оплачено'))[0].ok,true);
    assert.equal((await payouts.sendOwnerPayoutNotification(o,ownerPayout,'Оплачено'))[0].ok,true);
    assert.equal((await payouts.sendManagerPayoutNotification(m,{id:90003},'Оплачено','launch_bonus'))[0].ok,true);
    assert.deepEqual(chats.map(x=>x.chat),['11002','11002','11003']);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM payout_notification_log WHERE status='sent'").get().n,3);
  } finally {
    telegram.sendToChat=old;
    delete require.cache[file];
  }
});


test('admin alone may disable bot-connection alerts, independently from sales',()=>{
  const admin=signToken({role:'admin',id:a});
  assert.ok(describe('admin',a).some(x=>x.key==='bot_connections'&&x.enabled));
  assert.equal(invoke('PUT',admin,{settings:{bot_connections:false}}).status,200);
  assert.equal(preference('admin',a,'bot_connections'),false);
  assert.equal(preference('admin',a,'sales'),true);
  const partner=signToken({role:'partner',id:p});
  assert.equal(invoke('PUT',partner,{settings:{bot_connections:true}}).status,400);
  assert.equal(invoke('PUT',admin,{settings:{bot_connections:true}}).status,200);
});


test('one fresh subscription query covers optional recipients, scopes owners and skips disabled/inactive accounts',async()=>{
  const telegram=require('./telegram'),originalSend=telegram.sendToChat;
  const originalPrepare=db.prepare;
  const modulePath=require.resolve('./order-notifications');
  const previousServiceChat=process.env.TG_CHAT_ID;
  const deliveries=[];
  let subscriptionQueries=0;
  telegram.sendToChat=async(chat,body)=>{deliveries.push({chat:String(chat),body});return {ok:true};};
  const point='batched-notify-salon';
  db.prepare("INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)").run(point,'Точка пакетной проверки','','🐾');
  const addOwner=db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,telegram_chat_id,active) VALUES(?,?,?,?,?,?,?)');
  const own=Number(addOwner.run('owner-batch-on','hash','Владелец','79135550201',point,'22001',1).lastInsertRowid);
  const disabled=Number(addOwner.run('owner-batch-off','hash','Другой','79135550202',point,'22002',1).lastInsertRowid);
  const inactive=Number(addOwner.run('owner-batch-inactive','hash','Неактивный','79135550203',point,'22003',0).lastInsertRowid);
  const admin=Number(db.prepare("INSERT INTO admins(login,password_hash,full_name,telegram_chat_id,role,active) VALUES(?,?,?,?,?,1)")
    .run('admin-batch','hash','Администратор','22004','admin').lastInsertRowid);
  const serviceAdmin=Number(db.prepare("INSERT INTO admins(login,password_hash,full_name,telegram_chat_id,role,active) VALUES(?,?,?,?,?,1)")
    .run('admin-batch-service','hash','Служебный','22005','admin').lastInsertRowid);
  try{
    savePreferences('owner',own,{sales:true});
    savePreferences('owner',disabled,{sales:false});
    // Seed a formerly active account's persisted opt-in.
    db.prepare("INSERT INTO notification_preferences(recipient_role,recipient_id,notification_key,enabled) VALUES('owner',?,'sales',1)").run(inactive);
    savePreferences('owner',o,{sales:true});
    savePreferences('admin',a,{sales:true});
    savePreferences('admin',admin,{sales:true});
    savePreferences('admin',serviceAdmin,{sales:true});
    savePreferences('founder',f,{sales:true});
    process.env.TG_CHAT_ID='22005';
    delete require.cache[modulePath];
    const {sendPaidOrderNotifications}=require('./order-notifications');
    db.prepare=function(sql,...args){
      if(String(sql).includes('notification_preferences'))subscriptionQueries++;
      return originalPrepare.call(this,sql,...args);
    };
    const order={customer_phone:'79135550001',point_id:point,partner_id:null,
      pickup_point:'Точка',order_code:'QR-BATCH-NOTIFY',total:250,commission_rate:0};
    const items=[{name:'Лёгкое',weight:'50 г',qty:1,price:250}];
    const first=await sendPaidOrderNotifications(order,items);
    assert.deepEqual(first.attempted,['customer','owner','admin','founder']);
    assert.deepEqual(deliveries.map(x=>x.chat),['11001','22001','22004','11005']);
    assert.equal(subscriptionQueries,1,'one optional recipient query, independent of recipient count');
    for(const row of deliveries.slice(1))assert.doesNotMatch(row.body,/79135550001/);
    db.prepare=originalPrepare;
    savePreferences('owner',own,{sales:false});
    savePreferences('owner',disabled,{sales:true});
    savePreferences('admin',admin,{sales:false});
    deliveries.length=0;
    await sendPaidOrderNotifications(order,items);
    assert.deepEqual(deliveries.map(x=>x.chat),['11001','22002','11005'],
      'current preferences are read afresh, not cached');
    deliveries.length=0;
    await sendPaidOrderNotifications({...order,point_id:null},items);
    assert.deepEqual(deliveries.map(x=>x.chat),['11001'],
      'preserve no optional subscriber notices without a point');
  }finally{
    db.prepare=originalPrepare;
    telegram.sendToChat=originalSend;
    if(previousServiceChat===undefined)delete process.env.TG_CHAT_ID;
    else process.env.TG_CHAT_ID=previousServiceChat;
    delete require.cache[modulePath];
  }
});


test('notification settings read in one query and only actual saved changes are written',()=>{
  const id=Number(db.prepare(
    'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active) VALUES(?,?,?,?,?,1)'
  ).run('prefs-noop','prefs-noop','hash','Менеджер','79135558997').lastInsertRowid);
  const originalPrepare=db.prepare,originalExec=db.exec;
  const statements=[],transactions=[];
  db.prepare=function(sql){statements.push(String(sql));return originalPrepare.call(this,sql);};
  db.exec=function(sql){transactions.push(String(sql));return originalExec.call(this,sql);};
  const changes=()=>originalPrepare.call(db,'SELECT total_changes() AS n').get().n;
  const rows=()=>originalPrepare.call(db,'SELECT notification_key,enabled,updated_at FROM notification_preferences WHERE recipient_role=? AND recipient_id=? ORDER BY notification_key').all('manager',id);
  try{
    statements.length=0;
    const defaults=describe('manager',id);
    assert.equal(defaults.length,4);
    assert.equal(statements.filter(s=>s.includes('notification_preferences')).length,1);
    // Persist an explicit opt-in even when that is the current default.
    const first=savePreferences('manager',id,{sales:true,payouts:false});
    assert.equal(first.ok,true);
    assert.equal(rows().length,2);
    originalPrepare.call(db,"UPDATE notification_preferences SET updated_at='2000-01-01 00:00:00' WHERE recipient_role='manager' AND recipient_id=?").run(id);
    const before=changes(),saved=rows();
    transactions.length=0;statements.length=0;
    const repeated=savePreferences('manager',id,{sales:true,payouts:false});
    assert.deepEqual(repeated,first);
    assert.equal(changes(),before);
    assert.deepEqual(rows(),saved);
    assert.equal(transactions.length,0);
    assert.equal(statements.filter(s=>s.includes('notification_preferences')).length,1);
    const updated=savePreferences('manager',id,{sales:true,payouts:true});
    assert.equal(updated.ok,true);
    assert.equal(changes(),before+1);
    assert.equal(rows().find(row=>row.notification_key==='sales').updated_at,'2000-01-01 00:00:00');
    assert.equal(rows().find(row=>row.notification_key==='payouts').enabled,1);
    assert.equal(preference('manager',id,'payouts'),true);
    originalPrepare.call(db,'UPDATE managers SET active=0 WHERE id=?').run(id);
    assert.equal(savePreferences('manager',id,{sales:true}).status,403);
  }finally{db.prepare=originalPrepare;db.exec=originalExec;}
});


test('assigned manager routing uses one projected read, preserving inactive and ambiguous legacy safeguards',()=>{
  const {findManagerAndPoint}=require('./order-notifications');
  const pointId='routing-query-test';
  const createManager=db.prepare('INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,telegram_chat_id,active) VALUES(?,?,?,?,?,?,1)');
  const first=Number(createManager.run('ROUTE-1','route-1','hash','First','79135558991','88101').lastInsertRowid);
  const second=Number(createManager.run('ROUTE-2','route-2','hash','Second','79135558992','88102').lastInsertRowid);
  db.prepare('INSERT INTO points(id,name,addr,icon,manager_id) VALUES(?,?,?,?,?)').run(pointId,'Routing point','','P',first);
  const link=db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type,commission_rate) VALUES(?,?,?,?,?)');
  link.run(first,pointId,'Routing point','Test',0.07);
  link.run(second,pointId,'Routing point','Test',0.11);
  const original=db.prepare,sql=[];
  db.prepare=function(q){sql.push(String(q));return Reflect.apply(original,this,[q]);};
  try{
    let result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,1);
    assert.deepEqual(result.point,{id:pointId,name:'Routing point',manager_id:first,active:1});
    assert.deepEqual(result.manager,{id:first,full_name:'First',telegram_chat_id:'88101',active:1});
    assert.equal(result.rate,0.07);
    assert.ok(!sql.some(q=>/SELECT\s+\*|password_hash/i.test(q)));
    original.call(db,'UPDATE managers SET active=0 WHERE id=?').run(first);
    sql.length=0;
    result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,1);
    assert.equal(result.manager,null);
    assert.equal(result.point.manager_id,first);
    original.call(db,'UPDATE points SET manager_id=NULL WHERE id=?').run(pointId);
    sql.length=0;
    result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,2);
    assert.equal(result.manager.id,second);
    assert.equal(result.manager.active,1);
    assert.equal(result.point.active,1);
    assert.equal(result.rate,0.11);
    original.call(db,'UPDATE managers SET active=1 WHERE id=?').run(first);
    sql.length=0;
    result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,2);
    assert.equal(result.manager,null);
    assert.equal(result.rate,null);
    original.call(db,'UPDATE manager_points SET active=0 WHERE point_id=? AND manager_id=?').run(pointId,second);
    original.call(db,'UPDATE points SET manager_id=? WHERE id=?').run(first,pointId);
    original.call(db,'UPDATE manager_points SET active=0 WHERE point_id=? AND manager_id=?') .run(pointId,first);
    sql.length=0;
    result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,1);
    assert.equal(result.manager.id,first);
    assert.equal(result.rate,null);
    original.call(db,'UPDATE points SET active=0 WHERE id=?').run(pointId);
    sql.length=0;
    result=findManagerAndPoint({point_id:pointId});
    assert.equal(sql.length,1);
    assert.equal(result.point.active,0,'unpaid alerts must see the real point status');
    assert.equal(result.manager.active,1);
    sql.length=0;
    assert.deepEqual(findManagerAndPoint({point_id:'missing-notification-point'}),{manager:null,point:null,rate:null});
    assert.equal(sql.length,1);
    sql.length=0;
    assert.deepEqual(findManagerAndPoint({point_id:null}),{manager:null,point:null,rate:null});
    assert.equal(sql.length,0);
  }finally{db.prepare=original;}
});

test('verified account chat lookup is indexed and preserves role, account and latest nonempty token',()=>{
  const {connectedChatId}=require('./order-notifications');
  const account=987654;
  const insert=db.prepare("INSERT INTO telegram_login_tokens(token,phone,role,account_id,verified,chat_id,expires_at) VALUES(?,?,?,?,?,?,datetime('now','+1 hour'))");
  insert.run('route-chat-old','79135558881','manager',account,1,'88101');
  insert.run('route-chat-new','79135558881','manager',account,1,'88102');
  insert.run('route-chat-unverified','79135558881','manager',account,0,'88103');
  insert.run('route-chat-blank','79135558881','manager',account,1,'  ');
  insert.run('route-chat-other-role','79135558881','partner',account,1,'88104');
  insert.run('route-chat-other-id','79135558881','manager',account+1,1,'88105');
  assert.equal(connectedChatId('manager',{id:account,telegram_chat_id:null}),'88102');
  assert.equal(connectedChatId('manager',{id:account,telegram_chat_id:'88109'}),'88109');
  assert.equal(connectedChatId('owner',{id:account,telegram_chat_id:null}),null);
  const plan=db.prepare("EXPLAIN QUERY PLAN SELECT chat_id FROM telegram_login_tokens WHERE role=? AND account_id=? AND verified=1 AND TRIM(COALESCE(chat_id,''))<>'' ORDER BY id DESC LIMIT 1").all('manager',account);
  assert.match(plan.map(row=>row.detail).join(' '),/idx_telegram_login_verified_account_chat/);
  assert.doesNotMatch(plan.map(row=>row.detail).join(' '),/SCAN telegram_login_tokens|USE TEMP B-TREE/);
});


test('paid staff routing resolves both preferences and verified legacy bindings in one fresh read',()=>{
  const {staffPaidSaleChats}=require('./order-notifications');
  const original=db.prepare;
  const queries=[];
  const partnerId=Number(db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,active) VALUES(?,?,?,?,?,?,1)").run('GR-staff-batch','staff-batch-partner','hash','Groomer','79135558971','Staff batch test').lastInsertRowid);
  const managerId=Number(db.prepare("INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active) VALUES(?,?,?,?,?,1)").run('M-staff-batch','staff-batch-manager','hash','Manager','79135558972').lastInsertRowid);
  const insert=db.prepare("INSERT INTO telegram_login_tokens(token,phone,role,account_id,verified,chat_id,expires_at) VALUES(?,?,?,?,?,?,datetime('now','+1 hour'))");
  insert.run('staff-batch-p-old','79135558971','partner',partnerId,1,'88121');
  insert.run('staff-batch-p-new','79135558971','partner',partnerId,1,'88122');
  insert.run('staff-batch-p-unverified','79135558971','partner',partnerId,0,'88123');
  insert.run('staff-batch-p-blank','79135558971','partner',partnerId,1,'  ');
  insert.run('staff-batch-p-wrong-role','79135558971','customer',partnerId,1,'88124');
  insert.run('staff-batch-p-wrong-id','79135558971','partner',partnerId+100000,1,'88125');
  insert.run('staff-batch-m-old','79135558972','manager',managerId,1,'88131');
  const partner={id:partnerId,telegram_chat_id:null},manager={id:managerId,telegram_chat_id:'88132'};
  try{
    db.prepare=function(sql,...args){queries.push(String(sql));return original.call(this,sql,...args);};
    assert.deepEqual(staffPaidSaleChats(null,null),{});
    assert.equal(queries.length,0);
    assert.deepEqual(staffPaidSaleChats(partner,manager),{partner:'88122',manager:'88132'});
    assert.equal(queries.length,1);
    assert.match(queries[0],/notification_preferences/);
    assert.match(queries[0],/telegram_login_tokens/);
    db.prepare=original;
    savePreferences('partner',partnerId,{sales:false});
    savePreferences('manager',managerId,{sales:false});
    queries.length=0;
    db.prepare=function(sql,...args){queries.push(String(sql));return original.call(this,sql,...args);};
    assert.deepEqual(staffPaidSaleChats(partner,manager),{partner:null,manager:null});
    assert.equal(queries.length,1);
    db.prepare=original;
    savePreferences('manager',managerId,{sales:true});
    queries.length=0;
    db.prepare=function(sql,...args){queries.push(String(sql));return original.call(this,sql,...args);};
    assert.deepEqual(staffPaidSaleChats(null,{...manager,telegram_chat_id:null}),{manager:'88131'});
    assert.equal(queries.length,1);
    assert.deepEqual(staffPaidSaleChats(null,{...manager,telegram_chat_id:'invalid-direct'}),{manager:'invalid-direct'},
      'invalid direct binding must not silently fall back to another chat');
  }finally{db.prepare=original;}
});
