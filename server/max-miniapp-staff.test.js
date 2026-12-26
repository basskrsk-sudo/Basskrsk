'use strict';
// Real DB and server route tests: signed MAX launch + signed own-contact
// must precede every staff role session. No SMS and no broad role token.
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const os=require('node:os');
const fs=require('node:fs');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-max-roles-'));
process.env.TOKEN_SECRET='hm-max-staff-test-token';
const db=require('./db');
const {Router}=require('./http-utils');
const {verifyToken,signToken}=require('./auth');
const {registerMaxMiniAppRoutes,verifyMaxBridgeContact}=require('./max-miniapp');
const BOT_TOKEN='hm-max-test-bot';
const router=new Router();
const sentReports=[];
let denyBeforeSend=false;
const rewardReports=require('./max-reward-reports').createMaxRewardReports(db,{
 now:()=>new Date('2026-11-25T07:10:00Z'),
 sendText:async args=>{if(denyBeforeSend)db.prepare("UPDATE admins SET active=0 WHERE phone='79135550999'").run();args.authorize();assert.equal(Object.hasOwn(args,'pdf'),false);assert.equal(Object.hasOwn(args,'filename'),false);sentReports.push(args);return {messageId:'test-mid'};},
});
registerMaxMiniAppRoutes(router,{token:()=>BOT_TOKEN,rewardReports});
const NOW=Math.floor(Date.now()/1000);

function signedLaunch(userId=812345,chatId='8877700',date=NOW) {
  const fields={
    auth_date:String(date),query_id:'max-miniapp-signature-fixture',
    user:JSON.stringify({id:userId,first_name:'Тест MAX'}),
    chat:JSON.stringify({id:chatId,type:'DIALOG'}),
  };
  const payload=Object.entries(fields).sort(([a],[b])=>a.localeCompare(b))
    .map(([k,v])=>k+'='+v).join('\n');
  const key=crypto.createHmac('sha256','WebAppData').update(BOT_TOKEN).digest();
  return new URLSearchParams({...fields,hash:crypto.createHmac('sha256',key).update(payload).digest('hex')}).toString();
}
function signedContact(userId=812345,phone='+79135550101',date=NOW){
  const authDate=String(date);
  const signedPhone=phone.startsWith('+')?phone.slice(1):phone;
  const value=['authDate='+authDate,'phone='+signedPhone,'userId='+userId].join('\n');
  const hash=crypto.createHmac('sha256',BOT_TOKEN).update(value).digest('hex');
  return {authDate,phone,hash};
}
async function api(path,body={},token){
  const match=router.match('POST',path);
  assert.ok(match,path);
  const res={status:0,json:null,headers:{},
    writeHead(code){this.status=code;},
    setHeader(k,v){this.headers[k]=v;},
    end(data){this.json=data?JSON.parse(data):null;},
  };
  await match.handler({headers:token?{authorization:'Bearer '+token}:{}},res,{body,query:{},params:match.params});
  return res;
}
let next=0;
function partner(phone,extra={}) {
  const code='MAXP-'+(++next);
  return Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,active,max_chat_id,point_id) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(code,code,'fake-passhash','Тестовый грумер',phone,'Точка',extra.active??1,extra.chat??null,extra.point??null).lastInsertRowid);
}
function owner(phone,extra={}){
  const login='MAXO-'+(++next);
  return Number(db.prepare(
    'INSERT INTO salon_owners(login,password_hash,full_name,phone,active,max_chat_id,point_id,groomer_partner_id) VALUES (?,?,?,?,?,?,?,?)'
  ).run(login,'fake-passhash','Владелец теста',phone,extra.active??1,extra.chat??null,extra.point??null,extra.partner??null).lastInsertRowid);
}
function manager(phone,chat=null){
  const code='MAXM-'+(++next);
  return Number(db.prepare(
    'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active,max_chat_id) VALUES (?,?,?,?,?,1,?)'
  ).run(code,code,'fake-passhash','Менеджер MAX',phone,chat).lastInsertRowid);
}
function admin(phone,chat=null){
  const login='MAXA-'+(++next);
  return Number(db.prepare(
    'INSERT INTO admins(login,password_hash,full_name,phone,role,active,max_chat_id) VALUES (?,?,?,?,?,1,?)'
  ).run(login,'fake-passhash','Администратор MAX',phone,'super',chat).lastInsertRowid);
}
function point(id){
  db.prepare('INSERT INTO points(id,name,addr,icon) VALUES (?,?,?,?)')
    .run(id,'Точка MAX '+id,'ул. Тест, 1','🐾');
}

test('a signed MAX launch reveals NO roles before independently signed own contact',async()=>{
  const id=partner('8(913)555-01-01',{chat:'8877700'});
  const init_data=signedLaunch();
  let r=await api('/api/max/miniapp/accounts',{init_data});
  assert.equal(r.status,200);
  assert.equal(r.json.verified,false);
  assert.deepEqual(r.json.accounts,[]);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'partner'})).status,403);
  assert.equal((await api('/api/max/miniapp/verify-phone',{
    init_data,contact:{phone:'+79135550101',authDate:String(NOW),hash:'a'.repeat(64)},
  })).status,403);
  const contact=signedContact();
  assert.equal(verifyMaxBridgeContact(contact,{id:'812345'},BOT_TOKEN,NOW),'79135550101');
  r=await api('/api/max/miniapp/verify-phone',{init_data,contact});
  assert.equal(r.status,200,JSON.stringify(r.json));
  assert.equal(r.json.verified,true);
  assert.deepEqual(r.json.accounts.map(x=>x.role),['partner']);
  assert.ok(!JSON.stringify(r.json).includes('79135550101'));
  r=await api('/api/max/miniapp/session',{init_data,role:'partner'});
  assert.equal(r.status,200,JSON.stringify(r.json));
  const claims=verifyToken(r.json.token);
  assert.equal(claims.role,'partner');
  assert.equal(claims.id,id);
  assert.equal(r.json.account.adminRole,null);
  assert.equal(r.headers['Cache-Control'],'no-store');
});

test('all four existing roles use their own signed sessions; combined owner/groomer is presentation only',async()=>{
  const phone='79135550202',user=812346,chat='8877701',salon='max-role-salon';
  point(salon);
  const groomer=partner(phone,{chat,point:salon});
  const ownership=owner(phone,{chat,point:salon,partner:groomer});
  const mgr=manager(phone,chat);
  const adm=admin(phone,chat);
  const init_data=signedLaunch(user,chat);
  assert.equal((await api('/api/max/miniapp/verify-phone',{
    init_data,contact:signedContact(user,phone),
  })).status,200);
  const accounts=(await api('/api/max/miniapp/accounts',{init_data})).json;
  assert.deepEqual(accounts.accounts.map(x=>x.role),['partner','owner','manager','admin']);
  assert.equal(accounts.combined_salon,true);
  assert.equal(accounts.accounts.some(x=>x.role==='founder'),false);
  const ids={partner:groomer,owner:ownership,manager:mgr,admin:adm};
  for(const role of Object.keys(ids)){
    const response=await api('/api/max/miniapp/session',{init_data,role});
    assert.equal(response.status,200,JSON.stringify({role,json:response.json}));
    const claims=verifyToken(response.json.token);
    assert.equal(claims.id,ids[role]);
    assert.equal(claims.role,role);
    if(role==='admin'){
      assert.equal(claims.adminRole,'super');
      assert.ok(Object.hasOwn(claims,'miniappAuthVersion'));
    }else assert.equal(claims.adminRole,undefined);
  }
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'founder'})).status,403);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'salon'})).status,400);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'customer'})).status,400);
});

test('signature, phone, launch user and chat cannot be forged or replayed after expiry',async()=>{
  const init_data=signedLaunch();
  const validContact=signedContact();
  assert.equal(verifyMaxBridgeContact({...validContact,phone:'+79135550102'}, {id:'812345'},BOT_TOKEN,NOW),null);
  assert.equal(verifyMaxBridgeContact(validContact,{id:'812348'},BOT_TOKEN,NOW),null);
  assert.equal(verifyMaxBridgeContact(signedContact(812345,'+79135550101',NOW-800),{id:'812345'},BOT_TOKEN,NOW),null);
  assert.equal((await api('/api/max/miniapp/session',{init_data:init_data+'x',role:'partner'})).status,401);
  assert.equal((await api('/api/max/miniapp/session',{init_data:signedLaunch(812345,'8877700',NOW-3700),role:'partner'})).status,401);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'admin'})).status,403);
  assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:{...validContact,hash:'0'.repeat(64)}})).status,403);
});

test('duplicate, inactive, different linked MAX chat or changed phone never grant privileged sessions',async()=>{
  const user=812347,chat='9988111',phone='79135550303';
  const init_data=signedLaunch(user,chat);
  const first=partner(phone,{chat});
  partner(phone,{chat});
  assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
  const discovery=(await api('/api/max/miniapp/accounts',{init_data})).json;
  assert.ok(discovery.ambiguous_roles.includes('partner'));
  assert.equal(discovery.accounts.some(x=>x.role==='partner'),false);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'partner'})).status,403);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(first);
  // The second record is still active and recognized.
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'partner'})).status,200);
  db.prepare("UPDATE partners SET max_chat_id='another-chat' WHERE phone=? AND active=1").run(phone);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'partner'})).status,403);
  db.prepare("UPDATE partners SET phone='79135550304' WHERE phone=? AND active=1").run(phone);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'partner'})).status,403);
});

test('MAX user switch cannot reuse earlier phone verification',async()=>{
  const foreign=signedLaunch(987999,'900099');
  const profiles=(await api('/api/max/miniapp/accounts',{init_data:foreign})).json;
  assert.equal(profiles.verified,false);
  assert.deepEqual(profiles.accounts,[]);
  assert.equal((await api('/api/max/miniapp/session',{init_data:foreign,role:'partner'})).status,403);
  assert.equal((await api('/api/max/miniapp/verify-phone',{
    init_data:foreign,contact:signedContact(),
  })).status,403);
});

test.after(()=>{
  try{db.close()}catch(_){}
  fs.rmSync(process.env.DATA_DIR,{recursive:true,force:true});
});

test('MAX reward reports require active admin, same signed private chat and send only to requester',async()=>{
 const phone='79135550999',userId=829999,chat='8877999',salon='max-reward-test';
 point(salon);
 const pid=partner('79135550888',{chat:'8877888',point:salon});
 db.prepare("UPDATE partners SET full_name='Получатель отчёта',commission_rate=.15,payout_method='sbp' WHERE id=?").run(pid);
 db.prepare(`INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate)
 VALUES('MAX-REPORT-ORDER','Клиент','79130000000','Точка',?,?,500,500,'sbp','paid',.15)`).run(salon,pid);
 // A last sale on an earlier day does not set the calculation cutoff.
 db.prepare("UPDATE orders SET created_at='2026-11-19 07:00:00' WHERE order_code='MAX-REPORT-ORDER'").run();
 const adm=admin(phone,chat),init_data=signedLaunch(userId,chat);
 const optionsPath='/api/max/miniapp/reward-reports/options',sendPath='/api/max/miniapp/reward-reports/send';
 const token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 assert.equal((await api(optionsPath,{init_data,kind:'unpaid'},token)).status,403);
 await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(userId,phone)});
 assert.equal((await api(optionsPath,{init_data,kind:'unpaid'})).status,401);
 assert.equal((await api(optionsPath,{init_data,kind:'unpaid'},signToken({role:'partner',id:pid}))).status,401);
 assert.equal((await api(optionsPath,{init_data:signedLaunch(userId,'8877555'),kind:'unpaid'},token)).status,403);
 assert.equal((await api(optionsPath,{init_data:signedLaunch(987777,chat),kind:'unpaid'},token)).status,403);
 const other=admin('79135550998','8877998');
 assert.equal((await api(optionsPath,{init_data,kind:'unpaid'},signToken({role:'admin',id:other,adminRole:'super'}))).status,403);
 const list=await api(optionsPath,{init_data,kind:'unpaid'},token);
 assert.equal(list.status,200,JSON.stringify(list.json));
 const selected=list.json.recipients.find(p=>p.name==='Получатель отчёта');
 assert.ok(selected);assert.equal(selected.amount,75);
 assert.equal(list.json.period.label,'25.10.2026 — 24.11.2026');
 assert.equal((await api(sendPath,{init_data,kind:'unpaid',key:selected.key,expected_total:75,expected_period:'24.10.2026'},token)).status,409);
 assert.equal((await api(sendPath,{init_data,kind:'unpaid',key:selected.key,expected_total:76},token)).status,409);
 const before=db.prepare('SELECT COUNT(*) AS n FROM partner_payouts').get().n;
 const snapshots=db.prepare('SELECT COUNT(*) AS n FROM payout_reports').get().n;
 const sent=await api(sendPath,{init_data,kind:'unpaid',key:selected.key,expected_total:75,
   chat_id:'8877888',user_id:'12345678',target_user_id:'12345678'},token);
 assert.equal(sent.status,200,JSON.stringify(sent.json));
 assert.equal(sentReports.length,1);
 assert.equal(sentReports[0].userId,String(userId));
 assert.match(sentReports[0].caption,/Период: 25\.10\.2026 — 24\.11\.2026/);
 assert.match(sentReports[0].caption,/Срез начислений: 25\.11\.2026,?\s+14:10 \(Красноярск\)/);
 assert.match(sentReports[0].caption,/Способ выплаты: СБП на номер телефона/);
 assert.match(sentReports[0].caption,/К выплате: 75 ₽$/);
 assert.doesNotMatch(sentReports[0].caption,/предварительная|не зафиксирована|Перешлите/i);
 const periods=await api(optionsPath,{init_data,kind:'period'},token);
 assert.ok(periods.json.recipients.some(x=>x.role==='partner'&&x.id===pid));
 const date=db.prepare("SELECT substr(created_at,1,10) AS d FROM orders WHERE order_code='MAX-REPORT-ORDER'").get().d;
 const period=await api(sendPath,{init_data,kind:'period',role:'partner',recipient_id:pid,start:date,end:date},token);
 assert.equal(period.status,200,JSON.stringify(period.json));assert.equal(sentReports.length,2);
 assert.equal(sentReports[1].userId,String(userId));
 assert.match(sentReports[1].caption,/Период: 2026-11-19 — 2026-11-19/);
 assert.match(sentReports[1].caption,/Начислено за период: 75 ₽$/);
 assert.doesNotMatch(sentReports[1].caption,/Отчёт справочный|Перешлите/i);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM partner_payouts').get().n,before);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payout_reports').get().n,snapshots);
 denyBeforeSend=true;
 const denied=await api(sendPath,{init_data,kind:'unpaid',key:selected.key,expected_total:75},token);
 assert.equal(denied.status,403);assert.equal(sentReports.length,2);
 denyBeforeSend=false;
 assert.equal((await api(optionsPath,{init_data,kind:'unpaid'},token)).status,401);
});


test('MAX staff phone lookup uses indexed owner and manager candidates without weakening eligibility',async()=>{
  const phone='79135558881',user=823881,chat='8877881';
  const mgr=manager('8 (913) 555-88-81',chat);
  const own=owner('+7 (913) 555-88-81',{chat});
  manager('19135558881',chat);
  owner('19135558881',{chat});
  const init_data=signedLaunch(user,chat);
  assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
  const {availableMaxStaffAccounts}=require('./max-miniapp');
  const original=db.prepare,reads=[];
  db.prepare=function(sql){reads.push(String(sql));return original.call(this,sql);};
  let state;
  try{state=availableMaxStaffAccounts(user,NOW);}finally{db.prepare=original;}
  assert.deepEqual(state.accounts.map(x=>[x.role,x.id]),[['owner',own],['manager',mgr]]);
  for(const table of ['managers','salon_owners']){
    const query=reads.find(s=>s.includes('FROM '+table)&&s.includes('phone_last10=?'));
    assert.ok(query);
    const plan=db.prepare('EXPLAIN QUERY PLAN '+query).all(phone.slice(-10));
    assert.ok(plan.some(row=>row.detail.includes('idx_'+table+'_phone_last10_active')),JSON.stringify(plan));
  }
  const duplicate=owner(phone,{chat});
  assert.ok(availableMaxStaffAccounts(user,NOW).ambiguousRoles.includes('owner'));
  db.prepare('UPDATE salon_owners SET active=0 WHERE id=?').run(duplicate);
  assert.equal(availableMaxStaffAccounts(user,NOW).accounts.find(x=>x.role==='owner').id,own);
  db.prepare('UPDATE managers SET phone=? WHERE id=?').run('79135558882',mgr);
  assert.equal(availableMaxStaffAccounts(user,NOW).accounts.some(x=>x.role==='manager'),false);
});

test('manager MAX override keeps the same ID, Telegram identity, points and revokes old MAX access',async()=>{
  require('./routes-managers').registerManagerRoutes(router);
  const {recordVerifiedTelegramContact,issueTelegramAccountSession}=require('./miniapp-phone-identity');
  const {resolveMaxStockAccess}=require('./max-point-stock');
  const primary='79135557001',secondary='79135557002',other='79135557003';
  const firstUser=825701,secondUser=825702,firstChat='885701',secondChat='885702';
  const id=manager(primary,firstChat),otherId=manager(other);
  const adminId=admin('79135557009');
  const adminToken=signToken({role:'admin',id:adminId,adminRole:'super'});
  point('max-dual-phone-point');
  db.prepare("UPDATE points SET manager_id=? WHERE id='max-dual-phone-point'").run(id);
  const call=async(method,url,body,token)=>{
    const match=router.match(method,url);assert.ok(match,url);
    const res={status:0,json:null,writeHead(code){this.status=code;},setHeader(){},end(data){this.json=JSON.parse(data);}};
    await match.handler({headers:{authorization:'Bearer '+token}},res,{body,query:{},params:match.params});
    return res;
  };
  const path='/api/managers/'+id;
  const update=body=>call('PUT',path,body,adminToken);
  const mainLaunch=signedLaunch(firstUser,firstChat),maxLaunch=signedLaunch(secondUser,secondChat);
  await api('/api/max/miniapp/verify-phone',{init_data:mainLaunch,contact:signedContact(firstUser,primary)});
  const first=await api('/api/max/miniapp/session',{init_data:mainLaunch,role:'manager'});
  assert.equal(first.status,200);
  assert.equal(verifyToken(first.json.token).id,id);
  const tgUser=925701;
  const tgProof=(user,phone)=>recordVerifiedTelegramContact({from:{id:user},chat:{id:user,type:'private'},contact:{user_id:user,phone_number:phone}},NOW);
  assert.equal(tgProof(tgUser,primary).verified,true);
  const tg=issueTelegramAccountSession(tgUser,'manager',NOW);
  assert.equal(verifyToken(tg.token).id,id);
  const legacyBody=Buffer.from(JSON.stringify({role:'manager',id,exp:Date.now()+3600000})).toString('base64url');
  const legacy=legacyBody+'.'+crypto.createHmac('sha256',process.env.TOKEN_SECRET).update(legacyBody).digest('base64url');
  assert.equal(verifyToken(legacy).id,id);
  assert.equal((await call('PUT','/api/manager/profile',{max_phone:secondary},tg.token)).status,403);
  assert.equal((await update({max_phone:'invalid'})).status,400);
  assert.equal((await update({max_phone:other})).status,409);
  assert.equal((await update({max_phone:'8 (913) 555-70-02'})).status,200);
  let row=db.prepare('SELECT phone,max_phone,max_chat_id,telegram_chat_id,max_manager_auth_version FROM managers WHERE id=?').get(id);
  assert.equal(row.phone,primary);assert.equal(row.max_phone,secondary);
  assert.equal(row.max_chat_id,null);assert.equal(row.telegram_chat_id,String(tgUser));
  assert.equal(row.max_manager_auth_version,1);
  assert.equal(verifyToken(first.json.token),null);
  assert.equal(verifyToken(legacy),null);
  assert.equal(verifyToken(tg.token).id,id);
  assert.equal(resolveMaxStockAccess(firstChat),null);
  assert.equal((await api('/api/max/miniapp/session',{init_data:mainLaunch,role:'manager'})).status,403);
  assert.equal(tgProof(tgUser+1,secondary).verified,true);
  assert.equal(issueTelegramAccountSession(tgUser+1,'manager',NOW),null);
  await api('/api/max/miniapp/verify-phone',{init_data:maxLaunch,contact:signedContact(secondUser,secondary)});
  const next=await api('/api/max/miniapp/session',{init_data:maxLaunch,role:'manager'});
  assert.equal(next.status,200);
  assert.equal(verifyToken(next.json.token).id,id);
  const profile=await call('GET','/api/managers/me',{},next.json.token);
  assert.equal(profile.status,200);
  assert.equal(profile.json.manager.id,id);
  assert.equal(profile.json.manager.current_points[0].point_id,'max-dual-phone-point');
  assert.equal(Object.hasOwn(profile.json.manager,'max_manager_auth_version'),false);
  assert.equal((await call('PUT','/api/managers/'+otherId,{max_phone:secondary},adminToken)).status,409);
  assert.equal((await call('PUT','/api/managers/'+otherId,{phone:secondary},adminToken)).status,409);
  assert.equal((await update({max_phone:'+7 913 555-70-02'})).status,200);
  assert.equal(verifyToken(next.json.token).id,id,'format-only change keeps MAX session');
  assert.equal((await update({max_phone:null})).status,200);
  assert.equal(verifyToken(next.json.token),null);
  assert.equal((await api('/api/max/miniapp/session',{init_data:maxLaunch,role:'manager'})).status,403);
  assert.equal((await api('/api/max/miniapp/session',{init_data:mainLaunch,role:'manager'})).status,200);
  assert.equal(verifyToken(tg.token).id,id);
  assert.equal(db.prepare("SELECT manager_id FROM points WHERE id='max-dual-phone-point'").get().manager_id,id);
});

test('MAX override has an indexed exact lookup; duplicate direct rows fail closed',async()=>{
  const number='79135557101',user=825710,chat='885710';
  const first=manager('79135557102'),second=manager('79135557103');
  db.prepare('UPDATE managers SET max_phone=? WHERE id=?').run(number,first);
  const launch=signedLaunch(user,chat);
  await api('/api/max/miniapp/verify-phone',{init_data:launch,contact:signedContact(user,number)});
  assert.equal(verifyToken((await api('/api/max/miniapp/session',{init_data:launch,role:'manager'})).json.token).id,first);
  const plan=db.prepare('EXPLAIN QUERY PLAN SELECT id FROM managers WHERE active=1 AND max_phone=?').all(number);
  assert.ok(plan.some(row=>row.detail.includes('idx_managers_max_phone_active')));
  db.prepare('UPDATE managers SET max_phone=? WHERE id=?').run(number,second);
  assert.equal((await api('/api/max/miniapp/session',{init_data:launch,role:'manager'})).status,403);
});

test('admin manager registry has a full editor and an archive filter',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/taiga-admin.html'),'utf8');
  assert.match(html,/id="manager-telegram-phone"/);
  assert.match(html,/id="manager-max-phone"/);
  assert.match(html,/id="manager-edit-login"/);
  assert.match(html,/id="manager-edit-city"/);
  assert.match(html,/label:'Редактировать данные'/);
  assert.match(html,/id="managers-show-archived"/);
  assert.match(html,/max_phone:max_phone\|\|null/);
});

test('manager archive preserves CRM, point assignments and finance; editor and restore are admin-only',async()=>{
  const {recordVerifiedTelegramContact,issueTelegramAccountSession}=require('./miniapp-phone-identity');
  const id=manager('79135557301','885731'),adminId=admin('79135557309');
  const token=signToken({role:'admin',id:adminId,adminRole:'super'});
  const plain=signToken({role:'manager',id});
  const call=async(method,url,body={},auth=token,query={})=>{
    const route=router.match(method,url);assert.ok(route,url);
    const res={status:0,json:null,writeHead(code){this.status=code;},setHeader(){},end(data){this.json=JSON.parse(data);}};
    await route.handler({headers:{authorization:'Bearer '+auth}},res,{body,query,params:route.params});
    return res;
  };
  const path='/api/managers/'+id;
  point('manager-archive-point');
  db.prepare("UPDATE points SET manager_id=? WHERE id='manager-archive-point'").run(id);
  const lead=db.prepare("INSERT INTO partner_leads(salon_name,assigned_manager_id) VALUES('Archive lead',?)").run(id).lastInsertRowid;
  db.prepare("INSERT INTO partner_lead_notes(lead_id,author,note) VALUES(?,'Manager','Preserve note')").run(lead);
  db.prepare("INSERT INTO manager_commission_payouts(manager_id,manager_name,amount) VALUES(?,'Manager',300)").run(id);
  const mp=db.prepare("INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES(?,'manager-archive-point','Test','Grooming')").run(id).lastInsertRowid;
  assert.equal((await call('PUT',path,{full_name:'Corrected',login:'corrected-manager',email:'corrected@example.com',max_phone:'79135557302'})).status,200);
  let row=db.prepare('SELECT * FROM managers WHERE id=?').get(id);
  assert.equal(row.full_name,'Corrected');assert.equal(row.login,'corrected-manager');assert.equal(row.email,'corrected@example.com');
  assert.equal(row.phone,'79135557301');assert.equal(row.max_phone,'79135557302');
  const user=925731;
  recordVerifiedTelegramContact({from:{id:user},chat:{id:user,type:'private'},contact:{user_id:user,phone_number:row.phone}},NOW);
  const tg=issueTelegramAccountSession(user,'manager',NOW);assert.ok(tg);
  assert.equal((await call('PUT',path,{phone:'79135557303'})).status,200);
  assert.equal(verifyToken(tg.token),null);
  row=db.prepare('SELECT * FROM managers WHERE id=?').get(id);
  assert.equal(row.telegram_chat_id,null);assert.equal(row.max_phone,'79135557302');
  assert.equal(issueTelegramAccountSession(user,'manager',NOW),null);
  const launch=signedLaunch(825731,'885732');
  await api('/api/max/miniapp/verify-phone',{init_data:launch,contact:signedContact(825731,'79135557302')});
  const max=await api('/api/max/miniapp/session',{init_data:launch,role:'manager'});assert.equal(max.status,200);
  const nonAdmin=await call('DELETE',path,{},max.json.token);assert.equal(nonAdmin.status,401);
  const archive=await call('DELETE',path,{force:true});assert.equal(archive.status,200);
  assert.equal(archive.json.archived,true);assert.equal(archive.json.unassigned_leads,1);assert.equal(archive.json.assigned_points,1);
  row=db.prepare('SELECT * FROM managers WHERE id=?').get(id);
  assert.ok(row.archived_at);assert.equal(row.active,0);assert.equal(verifyToken(max.json.token),null);assert.equal(verifyToken(plain),null);
  assert.equal(db.prepare('SELECT assigned_manager_id FROM partner_leads WHERE id=?').get(lead).assigned_manager_id,null);
  assert.equal(db.prepare('SELECT note FROM partner_lead_notes WHERE lead_id=?').get(lead).note,'Preserve note');
  assert.equal(db.prepare("SELECT manager_id FROM points WHERE id='manager-archive-point'").get().manager_id,id);
  assert.equal(db.prepare('SELECT manager_id FROM manager_points WHERE id=?').get(mp).manager_id,id);
  assert.equal(db.prepare('SELECT amount FROM manager_commission_payouts WHERE manager_id=?').get(id).amount,300);
  assert.equal((await call('GET','/api/managers')).json.managers.some(x=>x.id===id),false);
  assert.equal((await call('GET','/api/managers',{},token,{view:'options'})).json.managers.some(x=>x.id===id),false);
  assert.equal((await call('GET','/api/managers',{},token,{include_archived:'1'})).json.managers.some(x=>x.id===id),true);
  assert.equal((await call('PUT',path,{active:true})).status,409);
  assert.equal((await call('PUT',path,{restore:true})).status,200);
  assert.equal(db.prepare('SELECT active,archived_at FROM managers WHERE id=?').get(id).archived_at,null);
  assert.equal(verifyToken(max.json.token),null,'restore does not resurrect old sessions');
});


test('MAX founder is an independent, provisioned and revocable role; no salon or admin privilege escalation',async()=>{
  const phone='79135559601',user=899601,chat='8899601';
  const init_data=signedLaunch(user,chat);
  const id=db.prepare('SELECT id FROM business_founders ORDER BY id LIMIT 1').get().id;
  const duplicateId=db.prepare('SELECT id FROM business_founders WHERE id<>? ORDER BY id LIMIT 1').get(id).id;
  const put=db.prepare("UPDATE business_founders SET phone=?,login=?,password_hash=?,active=? WHERE id=?");
  put.run(phone,'max-founder-fixture','fixture-hash',0,id);
  const session=async(init=init_data)=>api('/api/max/miniapp/session',{init_data:init,role:'founder'});
  const contact=async(u,p,init)=>api('/api/max/miniapp/verify-phone',{init_data:init,contact:signedContact(u,p)});
  assert.equal((await session()).status,403,'signed launch alone never grants access');
  let r=await contact(user,phone,init_data);
  assert.equal(r.status,200);
  assert.equal(r.json.accounts.some(a=>a.role==='founder'),false,'disabled founder');
  put.run(phone,'max-founder-fixture','',1,id);
  assert.equal((await session()).status,403,'unconfigured founder');
  put.run(phone,'max-founder-fixture','fixture-hash',1,id);
  put.run(phone,'max-founder-duplicate','fixture-hash',1,duplicateId);
  r=await api('/api/max/miniapp/accounts',{init_data});
  assert.ok(r.json.ambiguous_roles.includes('founder'));
  assert.equal((await session()).status,403,'duplicate founder phone');
  put.run(null,'max-founder-duplicate','fixture-hash',0,duplicateId);
  r=await api('/api/max/miniapp/accounts',{init_data});
  assert.deepEqual(r.json.accounts.map(a=>a.role),['founder']);
  assert.ok(!JSON.stringify(r.json).includes(phone));
  assert.equal(db.prepare('SELECT max_founder_user_id FROM business_founders WHERE id=?').get(id).max_founder_user_id,null,'account list must not bind');
  r=await session();
  assert.equal(r.status,200,JSON.stringify(r.json));
  const bearer=r.json.token,claims=verifyToken(bearer);
  assert.equal(claims.role,'founder');
  assert.equal(claims.id,id);
  assert.equal(claims.founderMaxUserId,String(user));
  assert.equal(claims.adminRole,undefined);
  assert.equal(r.json.account.adminRole,null);
  assert.equal(r.headers['Cache-Control'],'no-store');
  assert.ok(!JSON.stringify(claims).includes(phone));
  assert.equal(db.prepare('SELECT max_founder_user_id FROM business_founders WHERE id=?').get(id).max_founder_user_id,String(user));

  const founderRouter=new Router();
  require('./routes-business-founders').registerBusinessFounderRoutes(founderRouter);
  function get(pathname,token,query={}){
    const match=founderRouter.match('GET',pathname);
    const res={status:0,body:null,writeHead(code){this.status=code;},end(body){this.body=JSON.parse(body);}};
    match.handler({headers:{authorization:'Bearer '+token}},res,{params:match.params,query,body:{}});
    return res;
  }
  assert.equal(get('/api/business-founder/me',bearer).body.founder.id,id);
  assert.equal(get('/api/business-founder/dashboard',bearer,{period:'30d'}).status,200);
  assert.equal(get('/api/business-founders',bearer).status,401,'founder cannot provision other accounts');
  assert.equal(get('/api/business-founder/me',signToken({role:'owner',id})).status,401);
  assert.equal((await api('/api/max/miniapp/session',{init_data,role:'admin'})).status,403);

  const other=899602,otherLaunch=signedLaunch(other,'8899602');
  await contact(other,phone,otherLaunch);
  assert.equal((await session(otherLaunch)).status,403,'different MAX profile cannot claim a bound founder');
  db.prepare("UPDATE max_miniapp_verified_phones SET verified_at=? WHERE max_user_id=?").run(NOW-31*86400,String(user));
  assert.equal(verifyToken(bearer),null,'expired own-contact proof');
  await contact(user,phone,init_data);
  assert.ok(verifyToken(bearer));
  await contact(user,'79135559603',init_data);
  assert.equal(verifyToken(bearer),null,'a different verified phone revokes access');
  await contact(user,phone,init_data);
  db.prepare('UPDATE business_founders SET active=0 WHERE id=?').run(id);
  assert.equal(verifyToken(bearer),null);
  db.prepare('UPDATE business_founders SET active=1 WHERE id=?').run(id);
  assert.equal(verifyToken(bearer),null,'reactivation does not resurrect old MAX session');
  const current=(await session()).json.token;
  assert.ok(verifyToken(current));
  db.prepare("UPDATE business_founders SET phone='79135559604' WHERE id=?").run(id);
  assert.equal(verifyToken(current),null);
  assert.equal((await session()).status,403);
  assert.equal(db.prepare('SELECT max_founder_user_id FROM business_founders WHERE id=?').get(id).max_founder_user_id,null);
  assert.ok(verifyToken(signToken({role:'founder',id,login:'max-founder-fixture'})),'existing non-MAX founder tokens keep their previous semantics');
});

test('MAX deposit API requires a signed private admin session and current super role',async()=>{
 const phone='79135557991',user=825991,chat='885991',salon='max-deposit-auth';
 point(salon);
 const pid=partner('79135557992',{point:salon}),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 const endpoint='/api/max/miniapp/deposits',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api(endpoint,{init_data,...body},auth);
 assert.equal((await call({action:'overview'})).status,403);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 assert.equal((await call({action:'overview'},signToken({role:'partner',id:pid}))).status,401);
 assert.equal((await call({action:'overview',init_data:signedLaunch(user,'885999')})).status,403);
 assert.equal((await call({action:'overview',point:salon})).json.enabled,false);
 const credit={action:'credit',point:salon,role:'partner',recipient:pid,kopecks:25000,transfer_id:'MAX-TEST-1',confirmed:true};
 assert.equal((await call(credit)).status,409);
 assert.equal((await call({action:'mode',point:salon,enabled:true})).status,200);
 assert.equal((await call({...credit,confirmed:false})).status,400);
 assert.equal((await call(credit)).json.inserted,true);
 assert.equal((await call(credit)).json.inserted,false);
 assert.equal((await call({action:'overview',point:salon})).json.accounts.find(a=>a.id===pid&&a.role==='partner').balance_kopecks,25000);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 const regular=signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0});
 assert.equal((await call({action:'mode',point:salon,enabled:false},regular)).status,403);
 db.prepare("UPDATE admins SET active=0 WHERE id=?").run(adm);
 assert.equal((await call({action:'overview'})).status,401);
});

test('MAX settlements use original commission and bonus registries and one-time hourly payments',async()=>{
 const phone='79135557981',user=825981,chat='885981',salon='max-settlement-test';
 point(salon);const pid=partner('79135557982',{point:salon}),mid=manager('79135557983'),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 db.prepare("UPDATE partners SET commission_rate=.2 WHERE id=?").run(pid);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('MAX-SETTLE-SALE','Client','79999999999','Salon',?,?,1000,1000,'sbp','paid',.2)").run(salon,pid);
 const endpoint='/api/max/miniapp/settlements',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api(endpoint,{init_data,...body},auth);
 assert.equal((await call({action:'list'})).status,403);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 assert.equal((await call({action:'list'},signToken({role:'partner',id:pid}))).status,401);
 let list=await call({action:'list'});assert.equal(list.status,200,JSON.stringify(list.json));
 let row=list.json.rows.find(r=>r.role==='partner'&&r.id===pid);assert.equal(row.commission,200);
 let p=await call({action:'preview',role:'partner',id:pid,key:row.key,kind:'commission'});assert.equal(p.status,200,JSON.stringify(p.json));assert.equal(p.json.amount,200);
 assert.equal((await call({action:'confirm',token:p.json.token,method:'sbp',confirmed:false})).status,400);
 let paid=await call({action:'confirm',token:p.json.token,method:'sbp',confirmed:true});assert.equal(paid.status,200,JSON.stringify(paid.json));
 assert.equal((await call({action:'confirm',token:p.json.token,method:'sbp',confirmed:true})).json.already,true);
 assert.equal(db.prepare('SELECT SUM(amount) amount FROM partner_payouts WHERE partner_id=?').get(pid).amount,200);
 const referred='max-settlement-referred';
 point(referred);
 db.prepare("INSERT INTO manager_points(manager_id,point_id,point_name,point_type,referred_groomer_id,referred_groomer_amount,referral_bonus_accrued_at) VALUES(?,?,?,?,?,1000,CURRENT_TIMESTAMP)").run(mid,referred,'Referral','Груминг',pid);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status) VALUES('MAX-SETTLE-REF','Client','79999999999','Salon',?,1000,1000,'sbp','paid')").run(referred);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('MAX-SETTLE-NEW','Client','79999999999','Salon',?,?,500,500,'sbp','paid',.2)").run(salon,pid);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 ledger.setEnabled(salon,true);
 ledger.recordAdvance({operationId:'advance:unified-referral-test',point:salon,role:'partner',recipient:pid,kopecks:50000,actor:adm});
 list=await call({action:'list'});row=list.json.rows.find(r=>r.role==='partner'&&r.id===pid);
 assert.equal(row.referral,1000);assert.equal(row.blocked,true);
 assert.equal((await call({action:'preview',role:'partner',id:pid,key:row.key,kind:'commission'})).status,409);
 p=await call({action:'preview',role:'partner',id:pid,key:row.key,kind:'all'});assert.equal(p.status,200,JSON.stringify(p.json));assert.equal(p.json.amount,1000);
 paid=await call({action:'confirm',token:p.json.token,method:'sbp',confirmed:true});assert.equal(paid.status,200,JSON.stringify(paid.json));
 assert.equal(db.prepare("SELECT SUM(amount) amount FROM referral_bonus_payouts WHERE role='partner' AND recipient_id=?").get(pid).amount,1000);
 assert.equal(ledger.balance(salon,'partner',pid),50000);
 assert.equal(db.prepare('SELECT SUM(amount) amount FROM partner_payouts WHERE partner_id=?').get(pid).amount,200);
 const date=list.json.today;
 const hour={action:'record_hours',id:mid,day:date,minutes:120,confirmed:true};
 assert.equal((await call(hour)).json.amount,500);assert.equal((await call(hour)).json.inserted,false);
 assert.equal((await call({...hour,minutes:60})).status,409);
 const entry=(await call({action:'hour_entries',id:mid})).json.rows[0];
 const correction={action:'correct_hours',entry_id:entry.id,expected_minutes:120,minutes:60,reason:'Test correction',confirmed:true};
 assert.equal((await call(correction)).json.amount,250);
 assert.equal((await call(correction)).status,409);
 assert.equal((await call({...correction,expected_minutes:60,minutes:120})).json.amount,500);
 assert.equal(require('./manager-hour-summary').readManagerHours(db,mid).pending,500);
 p=await call({action:'preview',role:'manager',id:mid,kind:'hours'});assert.equal(p.status,200,JSON.stringify(p.json));assert.equal(p.json.amount,500);
 paid=await call({action:'confirm',token:p.json.token,method:'cash',confirmed:true});assert.equal(paid.status,200,JSON.stringify(paid.json));
 assert.equal((await call({action:'preview',role:'manager',id:mid,kind:'hours'})).status,409);
 assert.equal((await call(correction)).status,409);
 assert.equal(require('./manager-hour-summary').readManagerHours(db,mid).paid,500);
 const history=await call({action:'history',role:'manager',id:mid});assert.equal(history.json.rows[0].amount,500);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 assert.equal((await call({action:'list'},signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0}))).status,403);
});


test('admin MAX override is independent of Telegram and revokes previous MAX sessions',async()=>{
 const primary='79135558401',secondary='79135558402',third='79135558403';
 const id=admin(primary,'88778401'),user=81298401,chat='88778401';
 const {recordVerifiedTelegramContact,issueTelegramAccountSession}=require('./miniapp-phone-identity');
 recordVerifiedTelegramContact({from:{id:user},chat:{id:user,type:'private'},contact:{user_id:user,phone_number:primary}});
 const telegram=issueTelegramAccountSession(user,'admin');
 assert.ok(telegram);
 const oldInit=signedLaunch(user,chat);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data:oldInit,contact:signedContact(user,primary)})).status,200);
 const oldMax=await api('/api/max/miniapp/session',{init_data:oldInit,role:'admin'});
 assert.equal(oldMax.status,200);
 assert.equal(verifyToken(oldMax.json.token).adminMaxAuthVersion,0);
 db.prepare('UPDATE admins SET max_phone=? WHERE id=?').run(secondary,id);
 const row=db.prepare('SELECT phone,max_phone,max_chat_id,telegram_chat_id,max_admin_auth_version FROM admins WHERE id=?').get(id);
 assert.equal(row.phone,primary);assert.equal(row.max_phone,secondary);
 assert.equal(row.max_chat_id,null);assert.equal(row.telegram_chat_id,String(user));
 assert.equal(row.max_admin_auth_version,1);
 assert.equal(verifyToken(oldMax.json.token),null);
 assert.ok(verifyToken(telegram.token));
 assert.ok(issueTelegramAccountSession(user,'admin'));
 assert.equal((await api('/api/max/miniapp/session',{init_data:oldInit,role:'admin'})).status,403);
 const user2=user+1,init2=signedLaunch(user2,'88778402');
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data:init2,contact:signedContact(user2,secondary)})).status,200);
 const newMax=await api('/api/max/miniapp/session',{init_data:init2,role:'admin'});
 assert.equal(newMax.status,200);
 const claims=verifyToken(newMax.json.token);
 assert.equal(claims.id,id);assert.equal(claims.adminRole,'super');assert.equal(claims.adminMaxAuthVersion,1);
 assert.equal(issueTelegramAccountSession(user2,'admin'),null);
 db.prepare('UPDATE admins SET max_phone=? WHERE id=?').run(secondary,id);
 assert.ok(verifyToken(newMax.json.token));
 db.prepare('UPDATE admins SET max_phone=? WHERE id=?').run(third,id);
 assert.equal(verifyToken(newMax.json.token),null);
 assert.equal((await api('/api/max/miniapp/session',{init_data:init2,role:'admin'})).status,403);
 db.prepare('UPDATE admins SET max_phone=NULL WHERE id=?').run(id);
 assert.equal((await api('/api/max/miniapp/session',{init_data:oldInit,role:'admin'})).status,200);
});

test('admin with only an explicit MAX number can open MAX but not Telegram',async()=>{
 const id=admin(null),phone='79135558409',user=81298409;
 db.prepare('UPDATE admins SET max_phone=? WHERE id=?').run(phone,id);
 const init_data=signedLaunch(user,'88778409');
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const result=await api('/api/max/miniapp/session',{init_data,role:'admin'});
 assert.equal(result.status,200);assert.equal(verifyToken(result.json.token).id,id);
});


test('direct receipt route exposes only assigned retail points and posts one audited increase without warehouse inventory',async()=>{
 require('./routes-point-receipts').registerPointReceiptRoutes(router);
 const id=manager('79135558601'),other=manager('79135558602'),adm=admin('79135558603');
 point('direct-receipt-test');point('direct-receipt-other');point('direct-receipt-closed');
 db.prepare("UPDATE points SET manager_id=? WHERE id='direct-receipt-test'").run(id);
 db.prepare("UPDATE points SET manager_id=? WHERE id='direct-receipt-other'").run(other);
 db.prepare("UPDATE points SET manager_id=?,active=0 WHERE id='direct-receipt-closed'").run(id);
 const product=Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp) VALUES('direct-receipt-test','Direct product','treats','x','test','[]')").run().lastInsertRowid);
 const variant=Number(db.prepare("INSERT INTO product_variants(product_id,weight,price) VALUES(?,'50 g',250)").run(product).lastInsertRowid);
 db.prepare("INSERT INTO stock(variant_id,point_id,qty) VALUES(?,'direct-receipt-test',4)").run(variant);
 const token=signToken({role:'manager',id}),adminToken=signToken({role:'admin',id:adm,adminRole:'super'});
 const call=async(method,body={},auth=token)=>{
  const route=router.match(method,'/api/point-receipts');assert.ok(route);
  const res={status:0,json:null,headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(s){this.status=s;},end(raw){this.json=JSON.parse(raw);}};
  await route.handler({headers:auth?{authorization:'Bearer '+auth}:{}},res,{body,query:{},params:{}});
  return res;
 };
 const before=await call('GET');
 assert.equal(before.status,200);assert.equal(before.headers['Cache-Control'],'private, no-store');
 assert.equal(before.json.manager_id,id);
 assert.deepEqual(before.json.points.map(p=>p.id),['direct-receipt-test']);
 assert.ok(before.json.products.some(p=>p.variants.some(v=>v.id===variant)));
 assert.equal((await call('GET',{},adminToken)).status,401);
 assert.equal((await call('GET',{},'')).status,401);
 const body={point_id:'direct-receipt-test',items:[{variant_id:variant,qty:3}],comment:'New goods',receipt_key:'b'.repeat(32),confirmed:true};
 assert.equal((await call('POST',{...body,point_id:'direct-receipt-other',manager_id:other})).status,403);
 assert.equal((await call('POST',body,adminToken)).status,401);
 const added=await call('POST',body);
 assert.equal(added.status,201);assert.equal(added.json.source_type,'direct_receipt');
 const retried=await call('POST',body);
 assert.equal(retried.status,200);assert.equal(retried.json.movement_id,added.json.movement_id);
 assert.equal(retried.json.replayed,true);
 assert.equal(db.prepare("SELECT qty FROM stock WHERE variant_id=? AND point_id='direct-receipt-test'").get(variant).qty,7);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM warehouse_stock WHERE variant_id=?').get(variant).n,0);
 const history=await call('GET');
 assert.equal(history.json.history[0].id,added.json.movement_id);
 assert.equal(history.json.history[0].quantity,3);
});


test('MAX monthly settlement report includes closed cycle operations and zero-balance recipients without creating payouts',async()=>{
 const phone='79135558951',user=825951,chat='885951',salon='max-monthly-settlement-test';
 point(salon);const pid=partner('79135558952',{point:salon}),mid=manager('79135558953'),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 const endpoint='/api/max/miniapp/settlements',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api(endpoint,{init_data,...body},auth);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const monthly=require('./max-settlement-monthly'),p=monthly.period('cycle'),at=p.from;
 assert.deepEqual(monthly.period('cycle',new Date('2026-12-25T05:00:00Z')).start,'2026-11-25');
 assert.equal(monthly.period('cycle',new Date('2026-12-25T05:00:00Z')).end,'2026-12-24');
 assert.equal(monthly.period('calendar',new Date('2026-12-25T05:00:00Z')).start,'2026-11-01');
 db.prepare('UPDATE partners SET commission_rate=.2 WHERE id=?').run(pid);
 const insert=db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate,created_at) VALUES(?,'Client','79999999999','Salon',?,?,1000,1000,'sbp','paid',.2,?)");
 const old=Number(insert.run('MONTHLY-PAID',salon,pid,at).lastInsertRowid);
 const paid=require('./partner-payouts').createPartnerPayout(pid,{id:adm,login:'Test'},{payout_method:'sbp'});
 db.prepare('UPDATE partner_payouts SET paid_at=? WHERE id=?').run(at,paid.id);
 insert.run('MONTHLY-PENDING',salon,pid,at);
 insert.run('MONTHLY-OUTSIDE',salon,pid,p.until);
 db.prepare("INSERT INTO manual_bonus_accruals(role,recipient_id,recipient_name,amount,reason,request_key,created_by_admin_id,created_by_admin_login,accrued_at) VALUES('partner',?,'Test',100,'test bonus','monthly-test-unique',?,'Test',?)").run(pid,adm,at);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 ledger.setEnabled(salon,true);ledger.recordAdvance({operationId:'advance:monthly-test',point:salon,role:'partner',recipient:pid,kopecks:50000,actor:adm});
 db.prepare("UPDATE partner_deposit_entries SET created_at=? WHERE operation_id='advance:monthly-test'").run(at);
 const count=()=>db.prepare('SELECT count(*) n FROM partner_payouts WHERE partner_id=?').get(pid).n;
 const before=count(),report=await call({action:'monthly_report',role:'partner',id:pid,period:'cycle'});
 assert.equal(report.status,200,JSON.stringify(report.json));assert.equal(count(),before);
 assert.equal(report.json.totals.commission,400);assert.equal(report.json.totals.bonuses,100);assert.equal(report.json.totals.cash_paid,200);assert.equal(report.json.totals.advances,500);
 assert.ok(report.json.accruals.some(x=>x.label.includes('MONTHLY-PAID')));assert.ok(!report.json.accruals.some(x=>x.label.includes('MONTHLY-OUTSIDE')));
 assert.equal(report.json.operations.filter(x=>x.kind==='payment').length,1);
 const empty=await call({action:'monthly_report',role:'manager',id:mid,period:'calendar'});
 assert.equal(empty.status,200);assert.equal(empty.json.totals.accrued,0);
 assert.equal((await call({action:'monthly_report',role:'manager',id:mid,period:'invalid'})).status,400);
 assert.equal((await call({action:'monthly_report',role:'partner',id:pid},signToken({role:'partner',id:pid}))).status,401);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 assert.equal((await call({action:'monthly_report',role:'partner',id:pid},signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0}))).status,403);
});


test('MAX settlement cards read the current admin payout preference for every recipient without mutating it',async()=>{
 const phone='79135559851',user=825851,chat='885851',salon='max-settlement-preferences';
 point(salon);const pid=partner('8 (913) 555-98-52',{point:salon}),oid=owner('79135559853',{point:salon}),mid=manager('79135559854'),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 const endpoint='/api/max/miniapp/settlements',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api(endpoint,{init_data,...body},auth);
 db.prepare("UPDATE partners SET payout_method='sbp',bank_details='private-test-details',commission_rate=.2 WHERE id=?").run(pid);
 db.prepare("UPDATE salon_owners SET payout_method='bank_account' WHERE id=?").run(oid);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('MAX-SETTLE-PREFERENCE','Client','79999999999','Salon',?,?,1000,1000,'sbp','paid',.2)").run(salon,pid);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const list=await call({action:'list'});assert.equal(list.status,200,JSON.stringify(list.json));assert.equal(list.headers['Cache-Control'],'private, no-store');
 const account=(role,id)=>list.json.accounts.find(x=>x.role===role&&x.id===id);
 assert.deepEqual(account('partner',pid).ordinary_payment,{method:'sbp',label:'СБП на номер телефона',phone:'+79135559852'});
 assert.deepEqual(account('owner',oid).ordinary_payment,{method:'bank_account',label:'Безналичный расчёт по договору (на счёт)',phone:null});
 assert.deepEqual(account('manager',mid).ordinary_payment,{method:null,label:'Не указан',phone:null});
 assert.ok(!JSON.stringify(list.json).includes('private-test-details'));
 assert.equal(Object.hasOwn(account('partner',pid),'phone'),false);
 const row=list.json.rows.find(x=>x.role==='partner'&&x.id===pid);
 db.prepare("UPDATE partners SET payout_method='mobile_balance' WHERE id=?").run(pid);
 const preview=await call({action:'preview',role:'partner',id:pid,key:row.key,kind:'all'});
 assert.equal(preview.status,200,JSON.stringify(preview.json));
 assert.deepEqual(preview.json.ordinary_payment,{method:'mobile_balance',label:'Пополнение баланса мобильного телефона',phone:'+79135559852'});
 const result=await call({action:'confirm',token:preview.json.token,method:'cash',confirmed:true});
 assert.equal(result.status,200,JSON.stringify(result.json));
 assert.equal(db.prepare('SELECT payout_method FROM partners WHERE id=?').get(pid).payout_method,'mobile_balance');
 assert.equal(db.prepare('SELECT payout_method FROM partner_payouts WHERE partner_id=?').get(pid).payout_method,'cash');
 db.prepare("UPDATE partners SET payout_method=NULL WHERE id=?").run(pid);
 const next=await call({action:'list'});
 assert.deepEqual(next.json.accounts.find(x=>x.role==='partner'&&x.id===pid).ordinary_payment,{method:null,label:'Не указан',phone:null});
 assert.equal((await call({action:'list'},signToken({role:'partner',id:pid}))).status,401);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 assert.equal((await call({action:'list'},signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0}))).status,403);
});


test('MAX settlement center includes the shared deposit even without outstanding accruals and never counts both roles twice',async()=>{
 const phone='79135559861',user=825861,chat='885861',salon='max-settlement-shared-deposit',oldPoint='max-settlement-old-deposit';
 point(salon);point(oldPoint);
 const pid=partner('79135559862',{point:salon}),oid=owner('79135559862',{point:salon}),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 const endpoint='/api/max/miniapp/settlements',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=body=>api(endpoint,{init_data,...body},token);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 const before=await call({action:'list'});assert.equal(before.status,200,JSON.stringify(before.json));
 ledger.setEnabled(salon,true);ledger.linkPerson(salon,pid,oid,adm);
 ledger.recordAdvance({operationId:'advance:shared-card-test',point:salon,role:'partner',recipient:pid,kopecks:300000,actor:adm});
 ledger.recordRepayment({operationId:'repayment:shared-card-test',point:salon,role:'owner',recipient:oid,kopecks:25000,actor:adm});
 const count=()=>db.prepare('SELECT count(*) n FROM partner_deposit_entries').get().n;
 const n=count(),result=await call({action:'list'});
 assert.equal(result.status,200,JSON.stringify(result.json));assert.equal(count(),n);
 const pool=(role,id)=>result.json.accounts.find(x=>x.role===role&&x.id===id).deposits.find(x=>x.point_id===salon);
 const a=pool('partner',pid),b=pool('owner',oid);
 assert.equal(a.shared,true);assert.equal(a.key,b.key);assert.equal(a.balance_kopecks,275000);
 assert.equal(a.balance_kopecks,ledger.balance(salon,'partner',pid));assert.equal(b.balance_kopecks,ledger.balance(salon,'owner',oid));
 assert.equal(a.advanced_kopecks,300000);assert.equal(a.repaid_kopecks,25000);assert.equal(a.offset_kopecks,0);assert.equal(a.can_open,true);
 assert.equal(result.json.deposits.balance_kopecks-before.json.deposits.balance_kopecks,275000);
 assert.equal(result.json.deposits.people-before.json.deposits.people,1);
 assert.ok(!result.json.rows.some(x=>x.role==='partner'&&x.id===pid));
 assert.ok(!result.json.rows.some(x=>x.role==='owner'&&x.id===oid));
 ledger.setEnabled(salon,false);
 const disabled=await call({action:'list'});
 const disabledPool=disabled.json.accounts.find(x=>x.role==='owner'&&x.id===oid).deposits.find(x=>x.point_id===salon);
 assert.equal(disabledPool.enabled,false);assert.equal(disabledPool.balance_kopecks,275000);
 db.prepare('UPDATE partners SET point_id=? WHERE id=?').run(oldPoint,pid);
 const moved=await call({action:'list'});
 const historical=moved.json.accounts.find(x=>x.role==='partner'&&x.id===pid).deposits.find(x=>x.point_id===salon);
 assert.equal(historical.balance_kopecks,275000);assert.equal(historical.can_open,false);
});


test('MAX deposit transfers generate a durable operation ID, retry atomically and recover without manual entry',async()=>{
 const phone='79135559871',user=825871,chat='885871',salon='max-deposit-transfer-ticket';
 point(salon);const pid=partner('79135559872',{point:salon}),adm=admin(phone,chat),init_data=signedLaunch(user,chat);
 const endpoint='/api/max/miniapp/deposits',token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=body=>api(endpoint,{init_data,...body},token);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const prepare={action:'transfer_prepare',kind:'credit',point:salon,role:'partner',recipient:pid,kopecks:300000,confirmed:true};
 assert.equal((await call(prepare)).status,409);
 assert.equal((await call({action:'mode',point:salon,enabled:true})).status,200);
 assert.equal((await call({...prepare,confirmed:false})).status,400);
 const one=await call(prepare);assert.equal(one.status,200,JSON.stringify(one.json));
 const t=one.json.transfer.token;assert.match(t,/^[a-f0-9]{32}$/);
 assert.equal((await call(prepare)).json.transfer.token,t);
 assert.equal((await call({...prepare,kopecks:1})).status,409);
 assert.equal((await call({action:'overview'})).json.transfer.token,t);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 assert.equal(ledger.balance(salon,'partner',pid),0);
 const commit={action:'transfer_commit',token:t,confirmed:true};
 assert.equal((await call({...commit,confirmed:false})).status,400);
 const done=await call(commit);assert.equal(done.status,200,JSON.stringify(done.json));assert.equal(done.json.transfer.state,'recorded');
 assert.equal((await call(commit)).json.already,true);
 assert.equal((await call({action:'overview'})).json.transfer.state,'recorded');
 assert.equal((await call({action:'transfer_cancel',token:t,confirmed:true})).status,409);
 assert.equal(ledger.balance(salon,'partner',pid),300000);
 assert.equal((await call({action:'transfer_ack',token:t})).json.transfer,null);
 assert.equal((await call(commit)).json.already,true);
 const refund=await call({...prepare,kind:'repayment',kopecks:100000});
 assert.equal(refund.status,200,JSON.stringify(refund.json));
 const rt=refund.json.transfer.token;
 assert.notEqual(rt,t);
 assert.equal((await call({action:'transfer_commit',token:rt,confirmed:true})).status,200);
 assert.equal((await call({action:'transfer_commit',token:rt,confirmed:true})).json.already,true);
 assert.equal(ledger.balance(salon,'partner',pid),200000);
 assert.equal((await call({action:'transfer_ack',token:rt})).json.transfer,null);
 const pending=(await call(prepare)).json.transfer.token;
 assert.equal((await call({action:'transfer_cancel',token:pending,confirmed:true})).status,200);
 assert.equal((await call({action:'transfer_commit',token:pending,confirmed:true})).status,409);
 assert.equal(ledger.balance(salon,'partner',pid),200000);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM partner_deposit_entries WHERE point_id=?").get(salon).n,2);
});


// All-role financial reporting never creates payouts or changes the shared pool.
test('MAX person report includes all roles, single deposit, paid and unpaid accruals and zero recipients',async()=>{
 const phone='79135559681',user=825681,chat='885681',salon='max-person-finance';
 point(salon);
 const pid=partner('79135559682',{point:salon}),oid=owner('79135559683',{point:salon}),mid=manager('79135559682'),other=partner('79135559684',{point:salon});
 const adm=admin(phone,chat),init_data=signedLaunch(user,chat),token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api('/api/max/miniapp/settlements',{init_data,...body},auth);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 db.prepare("UPDATE partners SET full_name='Иванова Анна',commission_rate=.2 WHERE id=?").run(pid);
 db.prepare("UPDATE partners SET full_name='Иванова Анна' WHERE id=?").run(other);
 db.prepare("UPDATE salon_owners SET full_name='Анна Иванова',commission_rate=.05 WHERE id=?").run(oid);
 db.prepare("UPDATE managers SET full_name='Анна Иванова' WHERE id=?").run(mid);
 const p=require('./max-settlement-monthly').period('cycle'),at=p.from;
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate,created_at) VALUES('PERSON-FINANCE-ORDER','Client','79999999999','Salon',?,?,1000,1000,'sbp','paid',.2,?)").run(salon,pid,at);
 const orderId=db.prepare("SELECT id FROM orders WHERE order_code='PERSON-FINANCE-ORDER'").get().id;
 const insertProduct=db.prepare("INSERT INTO order_items(order_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,1)");
 insertProduct.run(orderId,'Сердце говяжье','50 г',360,2);
 insertProduct.run(orderId,'Лёгкое говяжье','30 г',280,1);
 // A recorded cash payout is part of earnings even after it leaves the pending list.
 const paid=require('./partner-payouts').createPartnerPayout(pid,{id:adm,login:'Test'},{payout_method:'sbp'});
 db.prepare('UPDATE partner_payouts SET paid_at=? WHERE id=?').run(at,paid.id);
 db.prepare("INSERT INTO manual_bonus_accruals(role,recipient_id,recipient_name,amount,reason,request_key,created_by_admin_id,created_by_admin_login,accrued_at) VALUES('owner',?,'Анна Иванова',500,'test bonus','person-finance-manual',?,'Test',?)").run(oid,adm,at);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 ledger.setEnabled(salon,true);ledger.linkPerson(salon,pid,oid,adm);
 ledger.recordAdvance({operationId:'advance:person-finance',point:salon,role:'partner',recipient:pid,kopecks:300000,actor:adm});
 db.prepare("UPDATE partner_deposit_entries SET created_at=? WHERE operation_id='advance:person-finance'").run(at);
 const count=()=>['partner_payouts','owner_payouts','manual_bonus_payouts','partner_deposit_entries'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
 const before=count(),list=await call({action:'list'});assert.equal(list.status,200,JSON.stringify(list.json));
 const person=list.json.people.find(g=>g.members.some(m=>m.role==='partner'&&m.id===pid));
 assert.ok(person);assert.equal(person.members.length,3);
 assert.ok(person.members.some(m=>m.role==='owner'&&m.id===oid));
 assert.ok(person.members.some(m=>m.role==='manager'&&m.id===mid));
 assert.ok(!person.members.some(m=>m.role==='partner'&&m.id===other));
 assert.equal(person.current.deposit_balance_kopecks,300000);
 assert.equal(person.current.deposit_advanced_kopecks,300000);
 assert.equal(person.current.cash,500);
 assert.ok(list.json.people.some(g=>g.members.length===1&&g.members[0].role==='partner'&&g.members[0].id===other));
 const request={action:'person_report',role:'owner',id:oid,person_key:person.key,period:'cycle'};
 const report=await call(request);assert.equal(report.status,200,JSON.stringify(report.json));
 assert.equal(report.json.sections.length,3);assert.equal(report.json.totals.accrued,750);
 assert.equal(report.json.totals.commission,250);assert.equal(report.json.totals.bonuses,500);
 assert.equal(report.json.totals.cash_paid,200);assert.equal(report.json.totals.advances,3000);
 assert.equal(report.json.current.deposit_balance_kopecks,300000);
 assert.equal(report.json.accruals.filter(x=>x.kind==='manual_bonus').length,1);
 const originalSales=report.json.accruals.filter(x=>x.label.includes('PERSON-FINANCE-ORDER'));
 assert.equal(originalSales.length,2);
 const expectedProducts=[{name:'Сердце говяжье',weight:'50 г',qty:2},{name:'Лёгкое говяжье',weight:'30 г',qty:1}];
 for(const sale of originalSales)assert.deepEqual(sale.products,expectedProducts);
 assert.equal(report.json.operations.filter(x=>x.kind==='deposit_advance').length,1);
 // Exercise the real grouped financial statement against the exact deployed
 // cloud contract, not just a synthetic shape; no network or private key.
 const projected=require('./settlement-pdf-contract.cjs').project(report.json);
 assert.equal(projected.totals.find(x=>x.label==='Начислено').amount,750);
 assert.equal(projected.totals.find(x=>x.label==='Денежные выплаты').amount,200);
 assert.equal(projected.current.find(x=>x.label==='Остаток депозита').amount,3000);
 assert.equal(projected.sections.length,3);
 const sales=projected.accruals.filter(x=>x.label.startsWith('Покупка'));
 assert.equal(sales.length,1);
 assert.equal(sales[0].amount,250);
 const compact=report.json.compact_accruals;
 assert.equal(compact.sales.length,1);assert.equal(compact.sales[0].amount,250);
 assert.equal(compact.sales[0].rate,'20% + 5%');assert.equal(compact.sales[0].status,'!');
 assert.match(compact.sales[0].extra,/Закрыто выплатой: 200 ₽ · Не закрыто: 50 ₽/);
 assert.equal(compact.other.length,1);assert.equal(compact.other[0].kind,'manual_bonus');
 assert.doesNotMatch(JSON.stringify(compact.sales),/PERSON-FINANCE-ORDER|79999999999|в отчёте/);
 assert.match(sales[0].detail,/Ставка 20% \+ 5%/);
 assert.equal(sales[0].role,'');
 assert.match(sales[0].label,/Сердце говяжье \(50 г\) × 2/);
 assert.match(sales[0].label,/Лёгкое говяжье \(30 г\) × 1/);
 assert.equal(sales[0].date,p.start.slice(8,10)+'.'+p.start.slice(5,7)+'.'+p.start.slice(0,4)+', 00:00');
 assert.match(sales[0].status,/Закрыто выплатой: 200 ₽ · Не закрыто: 50 ₽/);
 const {orderClock}=require('./max-settlement-monthly');
 assert.equal(orderClock('2026-12-24 07:32:00'),'14:32');
 assert.equal(orderClock('2026-12-24T17:05:00Z'),'00:05');
 assert.equal(orderClock('2026-12-24'),'');
 assert.doesNotMatch(JSON.stringify(projected),/PERSON-FINANCE-ORDER|\[скрыто\]/);
 assert.equal(projected.operations.filter(x=>x.label.includes('Аванс')).length,report.json.operations.filter(x=>x.label.includes('Аванс')).length);
 assert.doesNotMatch(JSON.stringify(projected),/79999999999|customer_phone|account_id|test bonus/);
 assert.deepEqual(count(),before);
 // The payout snapshot remains the authority for a closed historical sale;
 // deleted live positions do not erase it or fabricate the pending role's basket.
 db.prepare('DELETE FROM order_items WHERE order_id=?').run(orderId);
 const archived=await call(request);
 assert.equal(archived.status,200);
 const archivedSales=archived.json.accruals.filter(x=>x.kind==='commission');
 assert.deepEqual(archivedSales.find(x=>x.role==='partner').products,expectedProducts);
 assert.deepEqual(archivedSales.find(x=>x.role==='owner').products,[]);
 assert.equal(archived.json.totals.accrued,750);
 assert.deepEqual(count(),before);
 // The same person has a referral bonus recorded in the owner ledger and
 // one in the partner ledger. Their original accounting identities stay intact.
 const referred='max-person-finance-referred';
 point(referred);
 const mp=Number(db.prepare("INSERT INTO manager_points(manager_id,point_id,point_name,point_type,referred_owner_id,referred_owner_amount,referred_groomer_id,referred_groomer_amount,referral_bonus_accrued_at) VALUES(?,?,?,?,?,700,?,300,?)").run(mid,referred,'Новая точка','Груминг',oid,pid,at).lastInsertRowid);
 const insertReferral=db.prepare("INSERT INTO referral_bonus_payouts(role,manager_point_id,recipient_id,recipient_name,point_id,point_name,amount,paid_at,payout_method) VALUES(?,?,?,'Анна Иванова',?,'Новая точка',?,?,'sbp')");
 // The recorded payout may occur outside the selected accrual month.
 const paidAt=p.until;
 insertReferral.run('owner',mp,oid,referred,700,paidAt);
 insertReferral.run('partner',mp,pid,referred,300,paidAt);
 const referralBefore=db.prepare('SELECT * FROM referral_bonus_payouts WHERE manager_point_id=? ORDER BY id').all(mp);
 const categorized=await call(request);
 assert.equal(categorized.status,200,JSON.stringify(categorized.json));
 assert.equal(categorized.json.totals.accrued,1750);
 assert.equal(categorized.json.totals.bonuses,1500);
 assert.equal(categorized.json.totals.referral_bonuses,1000);
 assert.equal(categorized.json.compact_accruals.sales.length,1);
 assert.equal(categorized.json.compact_accruals.other.filter(x=>x.kind==='referral_bonus').length,2);
 assert.ok(categorized.json.compact_accruals.other.filter(x=>x.kind==='referral_bonus').every(x=>x.status.startsWith('Выплачено ')));
 assert.equal(categorized.json.totals.cash_paid,200);
 assert.equal(categorized.json.current.cash,500);
 assert.match(categorized.json.recipient.role_label,/Рекомендатель/);
 const recommendations=categorized.json.accruals.filter(x=>x.kind==='referral_bonus');
 assert.equal(recommendations.length,2);
 assert.deepEqual(recommendations.map(x=>x.role).sort(),['owner','partner']);
 assert.ok(recommendations.every(x=>x.role_label==='Рекомендатель'&&x.point==='Новая точка'));
 const partnerPdf=require('./settlement-pdf-contract.cjs').project(categorized.json);
 assert.equal(partnerPdf.sections.find(x=>x.label.startsWith('Рекомендатель')).amount,1000);
 assert.equal(partnerPdf.sections.find(x=>x.label.startsWith('Грумер')).amount,200);
 assert.equal(partnerPdf.sections.find(x=>x.label.startsWith('Владелец')).amount,550);
 assert.equal(partnerPdf.sections.reduce((s,x)=>s+x.amount,0),1750);
 assert.ok(partnerPdf.accruals.filter(x=>x.label==='Рекомендация').every(x=>x.status.startsWith('Выплачено ')));
 assert.deepEqual(db.prepare('SELECT * FROM referral_bonus_payouts WHERE manager_point_id=? ORDER BY id').all(mp),referralBefore);
 assert.deepEqual(count(),before);
 assert.equal((await call({...request,person_key:'0'.repeat(16)})).status,409);
 assert.equal((await call(request,signToken({role:'partner',id:pid}))).status,401);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 assert.equal((await call(request,signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0}))).status,403);
});

test('MAX one person payout commits both roles atomically, rejects stale snapshots, and safely retries',async()=>{
 const phone='79135559811',user=825811,chat='885811',salon='max-person-one-payment';
 point(salon);
 const pid=partner('79135559812',{point:salon}),oid=owner('79135559812',{point:salon}),other=partner('79135559813',{point:salon}),adm=admin(phone,chat);
 db.prepare("UPDATE partners SET full_name='Мария Орлова',commission_rate=.15,payout_method='sbp' WHERE id=?").run(pid);
 db.prepare("UPDATE partners SET full_name='Мария Орлова' WHERE id=?").run(other);
 db.prepare("UPDATE salon_owners SET full_name='Орлова Мария',commission_rate=.05,payout_method='cash' WHERE id=?").run(oid);
 const init_data=signedLaunch(user,chat),token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api('/api/max/miniapp/settlements',{init_data,...body},auth);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const sale=db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES(?,'Client','79999999999','Salon',?,?,?,?, 'sbp','paid',.15)");
 sale.run('PERSON-ONE-PAYMENT-1',salon,pid,1000,1000);
 const listed=await call({action:'list'});assert.equal(listed.status,200,JSON.stringify(listed.json));
 const person=listed.json.people.find(p=>p.members.some(m=>m.role==='partner'&&m.id===pid));
 assert.equal(person.members.length,2);
 assert.equal(person.current.cash,200);
 assert.ok(!person.members.some(m=>m.role==='partner'&&m.id===other));
 const request={action:'person_preview',role:'partner',id:pid,person_key:person.key};
 assert.equal((await call({...request,id:other})).status,409);
 assert.equal((await call({...request,person_key:'0'.repeat(16)})).status,409);
 assert.equal((await call(request,signToken({role:'partner',id:pid}))).status,401);
 const first=await call(request);assert.equal(first.status,200,JSON.stringify(first.json));
 assert.equal(first.json.amount,200);
 assert.deepEqual(first.json.parts.map(x=>[x.role,x.amount]),[['owner',50],['partner',150]]);
 assert.equal(first.json.ordinary_payment.method,null);
 assert.equal(first.json.ordinary_payment.phone,null);
 assert.equal(first.json.payment_preferences_differ,true);
 const confirm=(p,method='sbp')=>({action:'confirm',token:p.json.token,method,confirmed:true});
 assert.equal((await call({...confirm(first),confirmed:false})).status,400);
 const totals=()=>['partner','owner'].map(role=>db.prepare('SELECT COALESCE(SUM(amount),0) n FROM '+role+'_payouts WHERE '+role+'_id=?').get(role==='partner'?pid:oid).n);
 assert.deepEqual(totals(),[0,0]);
 sale.run('PERSON-ONE-PAYMENT-2',salon,pid,200,200);
 assert.equal((await call(confirm(first))).status,409);
 assert.deepEqual(totals(),[0,0]);
 const fresh=await call(request);assert.equal(fresh.status,200,JSON.stringify(fresh.json));assert.equal(fresh.json.amount,240);
 // The owner write precedes the partner write. Force the latter to fail
 // in the actual database, verifying rollback of the former and its reports.
 db.exec("CREATE TEMP TRIGGER max_person_payment_fail BEFORE INSERT ON partner_payouts WHEN NEW.partner_id="+pid+" BEGIN SELECT RAISE(ABORT,'test second ledger failure'); END");
 try{
  assert.equal((await call(confirm(fresh))).status,409);
  assert.deepEqual(totals(),[0,0]);
  assert.equal(db.prepare('SELECT used_at FROM max_settlement_quotes WHERE id=?').get(fresh.json.token).used_at,null);
 }finally{db.exec('DROP TRIGGER max_person_payment_fail');}
 const paid=await call(confirm(fresh));assert.equal(paid.status,200,JSON.stringify(paid.json));
 assert.equal(paid.json.amount,240);assert.equal(paid.json.results.length,2);
 assert.deepEqual(totals(),[180,60]);
 assert.equal((await call(confirm(fresh))).json.already,true);
 assert.equal((await call(confirm(fresh,'cash'))).status,409);
 assert.deepEqual(totals(),[180,60]);
 assert.equal((await call(request)).status,409);
 assert.equal(db.prepare('SELECT payout_method FROM partners WHERE id=?').get(pid).payout_method,'sbp');
 assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(oid).payout_method,'cash');
 // The same group stays combined when one commission is blocked by a
 // deposit. Pay only the independently eligible part, not the advance.
 sale.run('PERSON-ONE-PAYMENT-3',salon,pid,1000,1000);
 const ledger=require('./partner-deposit-ledger').openLedger(db);
 ledger.setEnabled(salon,true);
 ledger.recordAdvance({operationId:'advance:one-person-payment',point:salon,role:'partner',recipient:pid,kopecks:50000,actor:adm});
 const next=await call(request);assert.equal(next.status,200,JSON.stringify(next.json));
 assert.equal(next.json.amount,50);assert.equal(next.json.parts.length,1);assert.equal(next.json.parts[0].role,'owner');
 const remaining=await call(confirm(next,'cash'));assert.equal(remaining.status,200,JSON.stringify(remaining.json));
 assert.deepEqual(totals(),[180,110]);assert.equal(ledger.balance(salon,'partner',pid),50000);
});

test('MAX separate transfer phone is private, shared only by verified roles, and editable without paying',async()=>{
 const phone='79135559741',user=825741,chat='885741',salon='max-transfer-phone-test';
 point(salon);
 const primary='79135559742',pid=partner(primary,{point:salon}),oid=owner(primary,{point:salon}),other=partner('79135559743',{point:salon}),adm=admin(phone,chat);
 db.prepare("UPDATE partners SET full_name='Мария Смирнова',commission_rate=.15,payout_method='sbp' WHERE id=?").run(pid);
 db.prepare("UPDATE partners SET full_name='Мария Смирнова' WHERE id=?").run(other);
 db.prepare("UPDATE salon_owners SET full_name='Смирнова Мария',commission_rate=.05,payout_method='sbp' WHERE id=?").run(oid);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('MAX-TRANSFER-PHONE-SALE','Client','79999999999','Salon',?,?,1000,1000,'sbp','paid',.15)").run(salon,pid);
 const init_data=signedLaunch(user,chat),token=signToken({role:'admin',id:adm,adminRole:'super',miniappAuthVersion:0});
 const call=(body,auth=token)=>api('/api/max/miniapp/settlements',{init_data,...body},auth);
 assert.equal((await api('/api/max/miniapp/verify-phone',{init_data,contact:signedContact(user,phone)})).status,200);
 const listed=await call({action:'list'});assert.equal(listed.status,200,JSON.stringify(listed.json));
 const person=listed.json.people.find(p=>p.members.some(m=>m.role==='partner'&&m.id===pid));
 assert.equal(person.members.length,2);
 const request={action:'person_preview',role:'partner',id:pid,person_key:person.key};
 const preview=await call(request);assert.equal(preview.status,200,JSON.stringify(preview.json));
 const original=preview.json.transfer_phone;
 assert.equal(original.number,'+'+primary);assert.equal(original.custom,false);assert.equal(original.conflict,false);assert.equal(original.role_count,2);
 const save={action:'set_transfer_phone',token:preview.json.token,phone:'8 (999) 555-97-43',expected_revision:original.revision,scope:original.scope};
 assert.equal((await call({...save,phone:'123'})).status,400);
 assert.equal((await call({...save,scope:'0'.repeat(64)})).status,409);
 assert.equal((await call(save,signToken({role:'partner',id:pid}))).status,401);
 const saved=await call(save);assert.equal(saved.status,200,JSON.stringify(saved.json));
 assert.equal(saved.json.transfer_phone.number,'+79995559743');assert.equal(saved.json.transfer_phone.custom,true);
 assert.equal(saved.json.profiles.length,2);
 assert.ok(saved.json.profiles.every(p=>p.ordinary_payment.phone==='+79995559743'));
 assert.equal((await call(save)).status,200,'same edit safely retries after lost response');
 assert.equal((await call({...save,phone:'+79995559744'})).status,409,'old revision cannot overwrite a different number');
 assert.equal(db.prepare('SELECT phone FROM partners WHERE id=?').get(pid).phone,primary);
 assert.equal(db.prepare('SELECT phone FROM salon_owners WHERE id=?').get(oid).phone,primary);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM max_settlement_transfer_phones WHERE role=? AND recipient_id=?').get('partner',other).n,0);
 const next=await call({action:'list'});
 assert.equal(next.json.people.find(p=>p.key===person.key).members.length,2);
 assert.equal(next.json.accounts.find(a=>a.role==='partner'&&a.id===pid).ordinary_payment.phone,'+79995559743');
 const reopened=await call(request);assert.equal(reopened.status,200,JSON.stringify(reopened.json));
 assert.equal(reopened.json.amount,preview.json.amount);
 assert.equal(reopened.json.transfer_phone.number,'+79995559743');
 const reset=await call({action:'set_transfer_phone',token:reopened.json.token,phone:null,expected_revision:reopened.json.transfer_phone.revision,scope:reopened.json.transfer_phone.scope});
 assert.equal(reset.status,200,JSON.stringify(reset.json));assert.equal(reset.json.transfer_phone.number,'+'+primary);assert.equal(reset.json.transfer_phone.custom,false);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM max_settlement_transfer_phones WHERE (role=? AND recipient_id=?) OR (role=? AND recipient_id=?)').get('partner',pid,'owner',oid).n,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM partner_payouts WHERE partner_id=?').get(pid).n,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM owner_payouts WHERE owner_id=?').get(oid).n,0);
 db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(adm);
 assert.equal((await call(save,signToken({role:'admin',id:adm,adminRole:'admin',miniappAuthVersion:0}))).status,403);
});
