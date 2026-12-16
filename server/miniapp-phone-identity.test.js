'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-miniapp-phone-'));
const db = require('./db');
const { verifyToken } = require('./auth');
const {
  normalizeRussianPhone, recordVerifiedTelegramContact,
  verifiedPhoneForUser, availableTelegramAccounts, issueTelegramAccountSession,
  PHONE_PROOF_TTL_SECONDS,
  rememberTelegramRole, preferredRoleForUser,
} = require('./miniapp-phone-identity');
const { registerMiniAppRoutes } = require('./routes-miniapp');

const NOW = Math.floor(Date.now() / 1000);
const USER = 926341211;
const PHONE = '79135678901';
function msg(sender, phone = PHONE, fromContact = sender, type = 'private') {
  return {
    from: { id: sender },
    chat: { id: sender, type },
    contact: { user_id: fromContact, phone_number: phone },
  };
}
function addCustomer(phone) {
  return db.prepare('INSERT INTO customers (phone, name) VALUES (?, ?)').run(phone, 'Покупатель').lastInsertRowid;
}
function addPartner(phone, telegramChat = null, active = 1) {
  return db.prepare(
    'INSERT INTO partners (partner_code, login, password_hash, full_name, phone, point_name, telegram_chat_id, active) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('GR-' + crypto.randomBytes(5).toString('hex'), 'g-' + crypto.randomBytes(5).toString('hex'),
    'fakehash', 'Грумер', phone, 'БаркЛай', telegramChat, active).lastInsertRowid;
}
function addManager(phone) {
  return db.prepare(
    'INSERT INTO managers (mgr_code, login, password_hash, full_name, phone) VALUES (?, ?, ?, ?, ?)'
  ).run('M-' + crypto.randomBytes(5).toString('hex'), 'm-' + crypto.randomBytes(5).toString('hex'),
    'fakehash', 'Менеджер', phone).lastInsertRowid;
}
function addOwner(phone) {
  return db.prepare(
    'INSERT INTO salon_owners (login, password_hash, full_name, phone) VALUES (?, ?, ?, ?)'
  ).run('o-' + crypto.randomBytes(5).toString('hex'), 'fakehash', 'Владелец', phone).lastInsertRowid;
}
function addAdmin(chatId, adminRole = 'super') {
  return db.prepare(
    'INSERT INTO admins (login, password_hash, full_name, telegram_chat_id, role) VALUES (?, ?, ?, ?, ?)'
  ).run('a-' + crypto.randomBytes(5).toString('hex'), 'fakehash', 'Админ', String(chatId), adminRole).lastInsertRowid;
}

test('phone normalization handles registered 8, +7 and ten-digit mobiles only', () => {
  assert.equal(normalizeRussianPhone('8 (913) 567-89-01'), PHONE);
  assert.equal(normalizeRussianPhone('+7 913 567 89 01'), PHONE);
  assert.equal(normalizeRussianPhone('9135678901'), PHONE);
  for (const x of ['123456', '+1 202-555-1234', '0000000000', 'abc']) {
    assert.equal(normalizeRussianPhone(x), null);
  }
});

test('manual, foreign, group and forwarded contacts cannot confirm a phone', () => {
  assert.equal(recordVerifiedTelegramContact(msg(USER, PHONE, USER + 1)).verified, false);
  assert.equal(recordVerifiedTelegramContact(msg(USER, PHONE, USER, 'group')).verified, false);
  assert.equal(recordVerifiedTelegramContact({ from: { id: USER }, chat: { id: USER, type: 'private' },
    contact: { phone_number: PHONE } }).verified, false);
  assert.equal(recordVerifiedTelegramContact({ from: { id: USER }, chat: { id: USER + 1, type: 'private' },
    contact: { user_id: USER, phone_number: PHONE } }).verified, false);
  assert.equal(verifiedPhoneForUser(USER), null);
});

test('self-consented Telegram contact unlocks each existing registered account role', () => {
  const customer = addCustomer('89135678901');
  const partner = addPartner('+7 (913) 567-89-01');
  const manager = addManager('9135678901');
  const owner = addOwner(PHONE);
  const verified = recordVerifiedTelegramContact(msg(USER), NOW);
  assert.deepEqual(verified, { verified: true, phoneMasked: '+7 (***) ***-**-01' });
  const accounts = availableTelegramAccounts(USER, NOW);
  assert.equal(accounts.verified, true);
  assert.deepEqual(accounts.accounts.map(a => a.role), ['customer', 'partner', 'manager', 'owner']);
  assert.equal(accounts.accounts.some(a => a.role === 'admin'), false);
  for (const [role, expectedId] of Object.entries({ customer, partner, manager, owner })) {
    const session = issueTelegramAccountSession(USER, role, NOW);
    assert.ok(session.token);
    const claims = verifyToken(session.token);
    assert.equal(claims.role, role);
    assert.equal(Number(claims.id), Number(expectedId));
    const table = { customer: 'customers', partner: 'partners', manager: 'managers', owner: 'salon_owners' }[role];
    assert.equal(db.prepare('SELECT telegram_chat_id FROM ' + table + ' WHERE id = ?').get(expectedId).telegram_chat_id, String(USER));
  }
});

test('admin role requires prior authenticated Telegram linking, not only phone match', () => {
  const other = addAdmin(USER + 1, 'super');
  assert.ok(other);
  assert.equal(issueTelegramAccountSession(USER, 'admin', NOW), null);
  const adminId = addAdmin(USER, 'super');
  const data = issueTelegramAccountSession(USER, 'admin', NOW);
  assert.ok(data && data.token);
  const claims = verifyToken(data.token);
  assert.equal(Number(claims.id), Number(adminId));
  assert.equal(claims.role, 'admin');
  assert.equal(claims.adminRole, 'super');
});

test('existing link to another Telegram account cannot be hijacked by phone reassignment', () => {
  const victim = addPartner('79135556677', '888888888');
  const newTelegram = 555666777;
  recordVerifiedTelegramContact(msg(newTelegram, '79135556677'), NOW);
  assert.equal(availableTelegramAccounts(newTelegram, NOW).accounts.some(a => a.role === 'partner'), false);
  assert.equal(issueTelegramAccountSession(newTelegram, 'partner', NOW), null);
  assert.equal(db.prepare('SELECT telegram_chat_id FROM partners WHERE id = ?').get(victim).telegram_chat_id, '888888888');
});

test('expired phone proof cannot mint a new staff or customer session', () => {
  assert.equal(verifiedPhoneForUser(USER, NOW + PHONE_PROOF_TTL_SECONDS + 1), null);
  assert.equal(issueTelegramAccountSession(USER, 'customer', NOW + PHONE_PROOF_TTL_SECONDS + 1), null);
});

test('duplicate groomer accounts sharing a phone are not arbitrarily selected', () => {
  const phone = '79132225566', user = 555123444;
  addPartner(phone);
  addPartner(phone);
  recordVerifiedTelegramContact(msg(user, phone), NOW);
  const result = availableTelegramAccounts(user, NOW);
  assert.ok(result.ambiguousRoles.includes('partner'));
  assert.equal(result.accounts.some(a => a.role === 'partner'), false);
  assert.equal(issueTelegramAccountSession(user, 'partner', NOW), null);
});

test('inactive staff are never eligible, and unverified strangers cannot see accounts', () => {
  const phone = '79136667788', user = 777111444;
  addPartner(phone, null, 0);
  recordVerifiedTelegramContact(msg(user, phone), NOW);
  assert.equal(availableTelegramAccounts(user, NOW).accounts.some(a => a.role === 'partner'), false);
  assert.equal(availableTelegramAccounts(999999999, NOW).verified, false);
  assert.equal(issueTelegramAccountSession(999999999, 'customer', NOW), null);
});

function initData(token, userId) {
  const params = new URLSearchParams({
    user: JSON.stringify({ id: userId, first_name: 'Тест' }),
    auth_date: String(NOW),
  });
  const check = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => k + '=' + v).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', key).update(check).digest('hex'));
  return params.toString();
}
function invoke(path, body) {
  const routes = {};
  registerMiniAppRoutes({
    post(route, handler) { routes[route] = handler; },
  });
  const response = {
    status: 0,
    writeHead(status) { this.status = status; },
    end(value) { this.result = JSON.parse(value); },
  };
  routes[path]({}, response, { body });
  return response;
}

test('signed Telegram initData gates role discovery and passwordless sessions', () => {
  const before = process.env.TG_TOKEN;
  try {
    process.env.TG_TOKEN = '777777:test-telegram-identity';
    const signed = initData(process.env.TG_TOKEN, USER);
    const profiles = invoke('/api/miniapp/accounts', { initData: signed });
    assert.equal(profiles.status, 200);
    assert.equal(profiles.result.verified, true);
    assert.ok(profiles.result.accounts.some(a => a.role === 'manager'));
    assert.equal(JSON.stringify(profiles.result).includes(PHONE), false, 'no raw phone leakage');

    const forged = invoke('/api/miniapp/session', { initData: signed, phone: '79130001122', role: 'manager' });
    assert.equal(forged.status, 200);
    assert.equal(verifyToken(forged.result.token).role, 'manager');

    assert.equal(invoke('/api/miniapp/session', {
      initData: signed.replace('auth_date=', 'auth_date=2'), role: 'manager',
    }).status, 401);
    assert.equal(invoke('/api/miniapp/session', {
      initData: initData(process.env.TG_TOKEN, 999444111), role: 'admin',
    }).status, 403);
    assert.equal(invoke('/api/miniapp/session', { initData: signed, role: 'arbitrary-admin' }).status, 400);
  } finally {
    if (before === undefined) delete process.env.TG_TOKEN;
    else process.env.TG_TOKEN = before;
  }
});


test('phone entry must match Telegram self-contact before revealing user-linked roles', () => {
  const before = process.env.TG_TOKEN;
  try {
    process.env.TG_TOKEN = '777777:test-telegram-identity';
    const signed = initData(process.env.TG_TOKEN, USER);
    const wrong = invoke('/api/miniapp/verify-phone', {
      initData: signed, phone: '+7 913 111-11-11',
    });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.result.accounts, undefined, 'mismatch must never disclose names or roles');

    const matched = invoke('/api/miniapp/verify-phone', {
      initData: signed, phone: '8 (913) 567-89-01',
    });
    assert.equal(matched.status, 200);
    assert.equal(matched.result.verified, true);
    assert.equal(matched.result.phone_masked, '+7 (***) ***-**-01');
    assert.ok(matched.result.accounts.some(a => a.role === 'manager'));
    assert.equal(JSON.stringify(matched.result).includes(PHONE), false, 'no raw phone is returned');

    const badSig = invoke('/api/miniapp/verify-phone', {
      initData: signed.replace('auth_date=', 'auth_date=2'), phone: PHONE,
    });
    assert.equal(badSig.status, 401);
    const notShared = invoke('/api/miniapp/verify-phone', {
      initData: initData(process.env.TG_TOKEN, 999444111), phone: PHONE,
    });
    assert.equal(notShared.status, 403);
    const badPhone = invoke('/api/miniapp/verify-phone', {
      initData: signed, phone: '12345',
    });
    assert.equal(badPhone.status, 400);
  } finally {
    if (before === undefined) delete process.env.TG_TOKEN;
    else process.env.TG_TOKEN = before;
  }
});


test('one active groomer-owner linked to the same salon gets only a presentation-level combined flag', () => {
  const phone = '79137774455', user = 775533112;
  const point = 'combined-salon-verified';
  db.prepare('INSERT INTO points (id,name,addr,icon,active) VALUES (?,?,?,?,?)')
    .run(point,'Zveryuga','Тестовая улица, 10','🐾',1);
  const partner = db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,active) ' +
    'VALUES (?,?,?,?,?,?,?,1)'
  ).run('C-G-01','combined-groomer-01','hash','Грумер-владелец',phone,'Zveryuga',point).lastInsertRowid;
  const owner = db.prepare(
    'INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,groomer_partner_id,active) ' +
    'VALUES (?,?,?,?,?,?,1)'
  ).run('combined-owner-01','hash','Грумер-владелец',phone,point,partner).lastInsertRowid;
  recordVerifiedTelegramContact(msg(user,phone),NOW);
  let accounts = availableTelegramAccounts(user,NOW);
  assert.equal(accounts.combinedSalon,true);
  assert.deepEqual(accounts.accounts.map(a=>a.role),['partner','owner']);
  assert.equal(issueTelegramAccountSession(user,'salon',NOW),null,
    'combined salon must not mint a privileged third role token');

  const before = process.env.TG_TOKEN;
  try {
    process.env.TG_TOKEN = '777777:test-telegram-identity';
    const signed = initData(process.env.TG_TOKEN, user);
    const response = invoke('/api/miniapp/verify-phone',{initData:signed,phone});
    assert.equal(response.status,200);
    assert.equal(response.result.combined_salon,true);
    assert.equal(response.result.accounts.length,2);
    const signedGroomer = invoke('/api/miniapp/session',{initData:signed,role:'partner'});
    const signedOwner = invoke('/api/miniapp/session',{initData:signed,role:'owner'});
    assert.equal(verifyToken(signedGroomer.result.token).role,'partner');
    assert.equal(verifyToken(signedOwner.result.token).role,'owner');
  } finally {
    if(before===undefined)delete process.env.TG_TOKEN;
    else process.env.TG_TOKEN=before;
  }

  // An explicit link to ANOTHER groomer must override coincident phone.
  const someoneElse = db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,active) ' +
    'VALUES (?,?,?,?,?,?,?,1)'
  ).run('C-G-02','combined-groomer-02','hash','Другой грумер','79139998877','Zveryuga',point).lastInsertRowid;
  db.prepare('UPDATE salon_owners SET groomer_partner_id=? WHERE id=?').run(someoneElse,owner);
  accounts=availableTelegramAccounts(user,NOW);
  assert.equal(accounts.combinedSalon,false,'do not merge an owner with a different explicitly linked groomer');
  db.prepare('UPDATE salon_owners SET groomer_partner_id=? WHERE id=?').run(partner,owner);
  assert.equal(availableTelegramAccounts(user,NOW).combinedSalon,true);

  // Different point: even equal phone and explicit link cannot merge.
  const otherPoint='combined-other-point';
  db.prepare('INSERT INTO points (id,name,addr,icon,active) VALUES (?,?,?,?,?)')
    .run(otherPoint,'Другая точка','Тестовая улица, 11','🐾',1);
  db.prepare('UPDATE salon_owners SET point_id=? WHERE id=?').run(otherPoint,owner);
  assert.equal(availableTelegramAccounts(user,NOW).combinedSalon,false);
  db.prepare('UPDATE salon_owners SET point_id=? WHERE id=?').run(point,owner);

  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(partner);
  assert.equal(availableTelegramAccounts(user,NOW).combinedSalon,false);
  db.prepare('UPDATE partners SET active=1 WHERE id=?').run(partner);

  db.prepare('UPDATE salon_owners SET active=0 WHERE id=?').run(owner);
  assert.equal(availableTelegramAccounts(user,NOW).combinedSalon,false);
  db.prepare('UPDATE salon_owners SET active=1 WHERE id=?').run(owner);

  // Historical salons without an explicit groomer id can merge by unique
  // verified phone on the SAME active point, not by name.
  db.prepare('UPDATE salon_owners SET groomer_partner_id=NULL WHERE id=?').run(owner);
  assert.equal(availableTelegramAccounts(user,NOW).combinedSalon,true);
});

test('home-screen shortcut remembers last authorized role on server, not via browser storage', () => {
  const user=667788990, phone='79137776655';
  addPartner(phone);
  recordVerifiedTelegramContact(msg(user,phone),NOW);
  let info=availableTelegramAccounts(user,NOW);
  assert.equal(info.verified,true);
  assert.equal(info.preferredRole,'partner');
  assert.equal(rememberTelegramRole(user,'partner',NOW),true);
  assert.equal(preferredRoleForUser(user,info.accounts,false),'partner');
  assert.equal(rememberTelegramRole(user,'shop',NOW),true);
  assert.equal(availableTelegramAccounts(user,NOW).preferredRole,'shop');
  assert.equal(rememberTelegramRole(user,'founder',NOW),false);
  assert.equal(rememberTelegramRole(user,'admin',NOW),false);
  assert.equal(rememberTelegramRole(user,'salon',NOW),false);
  assert.equal(availableTelegramAccounts(user,NOW).preferredRole,'shop');
  assert.equal(rememberTelegramRole(99889911,'shop',NOW),false);
  // Role disappears when the account is disabled; preference cannot grant it.
  assert.equal(rememberTelegramRole(user,'partner',NOW),true);
  db.prepare('UPDATE partners SET active=0 WHERE phone=?').run(phone);
  assert.equal(availableTelegramAccounts(user,NOW).preferredRole,'shop');
  assert.equal(issueTelegramAccountSession(user,'partner',NOW),null);
  assert.equal(availableTelegramAccounts(user,NOW+PHONE_PROOF_TTL_SECONDS+1).verified,false);
});

test('preferred-role endpoint requires signed Telegram identity and an eligible existing account', () => {
  const savedToken=process.env.TG_TOKEN;
  const user=779921344,phone='79137771122';
  addPartner(phone);
  recordVerifiedTelegramContact(msg(user,phone),NOW);
  try {
    process.env.TG_TOKEN='777777:test-telegram-identity';
    const signed=initData(process.env.TG_TOKEN,user);
    const listed=invoke('/api/miniapp/accounts',{initData:signed});
    assert.equal(listed.status,200);
    assert.equal(listed.result.preferred_role,'partner');
    assert.equal(listed.result.verified,true);
    const chosen=invoke('/api/miniapp/preferred-role',{initData:signed,role:'shop'});
    assert.equal(chosen.status,200);
    assert.equal(chosen.result.preferred_role,'shop');
    assert.equal(invoke('/api/miniapp/accounts',{initData:signed}).result.preferred_role,'shop');
    assert.equal(invoke('/api/miniapp/preferred-role',{initData:signed,role:'admin'}).status,403);
    assert.equal(invoke('/api/miniapp/preferred-role',{initData:signed,role:'salon'}).status,403);
    assert.equal(invoke('/api/miniapp/preferred-role',{initData:signed,role:'unknown'}).status,400);
    assert.equal(invoke('/api/miniapp/preferred-role',{initData:signed.replace('auth_date=','auth_date=2'),role:'shop'}).status,401);
    assert.equal(invoke('/api/miniapp/preferred-role',{initData:initData(process.env.TG_TOKEN,123123123),role:'shop'}).status,403);
    assert.equal(invoke('/api/miniapp/accounts',{initData:signed}).result.preferred_role,'shop');
  } finally {
    if(savedToken===undefined)delete process.env.TG_TOKEN;
    else process.env.TG_TOKEN=savedToken;
  }
});


test('indexed Telegram candidates preserve strict legacy formatting, role ambiguity and immediate account changes',()=>{
  const user=778899321,phone='79135558765';
  const customer=addCustomer('+7 (913) 555-87-65');
  const partner=addPartner('8 (913) 😸555-87-65');
  const manager=addManager('913\t555.87/65');
  const owner=addOwner('8-913-555-87-65');
  // The same last ten digits with an invalid country prefix is only a
  // candidate, not an eligible account.
  addManager('19135558765');
  addOwner('19135558765');
  addPartner(phone,'999999999',0);
  recordVerifiedTelegramContact(msg(user,phone),NOW);
  const original=db.prepare,reads=[];
  db.prepare=function(sql){reads.push(String(sql));return original.call(this,sql);};
  let result;
  try{result=availableTelegramAccounts(user,NOW);}finally{db.prepare=original;}
  assert.deepEqual(result.accounts.map(a=>[a.role,Number(a.id)]),[
    ['customer',Number(customer)],['partner',Number(partner)],['manager',Number(manager)],['owner',Number(owner)]
  ]);
  assert.deepEqual(result.ambiguousRoles,[]);
  for(const [table,index] of [
    ['customers','idx_customers_phone_last10'],
    ['partners','idx_partners_phone_last10_active'],
    ['managers','idx_managers_phone_last10_active'],
    ['salon_owners','idx_salon_owners_phone_last10_active']
  ]){
    const lookup=reads.find(s=>s.includes('FROM '+table)&&s.includes('phone_last10=?'));
    assert.ok(lookup,table+' must use the indexed candidate lookup');
    const plan=db.prepare('EXPLAIN QUERY PLAN '+lookup).all(phone.slice(-10));
    assert.ok(plan.some(row=>row.detail.includes(index)),JSON.stringify(plan));
  }
  const duplicate=addManager(phone);
  assert.ok(availableTelegramAccounts(user,NOW).ambiguousRoles.includes('manager'));
  assert.equal(issueTelegramAccountSession(user,'manager',NOW),null);
  db.prepare('UPDATE managers SET active=0 WHERE id=?').run(duplicate);
  assert.ok(availableTelegramAccounts(user,NOW).accounts.some(a=>a.role==='manager'));
  db.prepare('UPDATE managers SET phone=? WHERE id=?').run('8 (913) 555-87-66',manager);
  assert.equal(db.prepare('SELECT phone_last10 FROM managers WHERE id=?').get(manager).phone_last10,'9135558766');
  assert.equal(availableTelegramAccounts(user,NOW).accounts.some(a=>a.role==='manager'),false);
  db.prepare('UPDATE salon_owners SET telegram_chat_id=? WHERE id=?').run('999999999',owner);
  assert.equal(availableTelegramAccounts(user,NOW).accounts.some(a=>a.role==='owner'),false);
});

test('legacy staff login uses indexed phone candidates and refuses ambiguous accounts',()=>{
  const {registerAuthRoutes}=require('./routes-auth');
  const {Router}=require('./http-utils');
  const router=new Router();
  registerAuthRoutes(router);
  const old=process.env.TG_TOKEN;
  process.env.TG_TOKEN='777777:test-legacy-phone-index';
  const phone='79135558771';
  const id=addManager('8 (913) 555-87-71');
  function request(method,path,body={},query={}){
    const route=router.match(method,path);
    const res={status:0,writeHead(status){this.status=status;return this;},end(raw){this.result=JSON.parse(raw);}};
    route.handler({headers:{}},res,{body,query,params:{}});
    return res;
  }
  try{
    const start=request('POST','/api/managers/telegram/start',{phone});
    assert.equal(start.status,200);
    db.prepare('UPDATE telegram_login_tokens SET verified=1 WHERE token=?').run(start.result.token);
    let checked=request('GET','/api/managers/telegram/check',{}, {token:start.result.token});
    assert.equal(checked.status,200);
    assert.equal(Number(verifyToken(checked.result.token).id),Number(id));
    assert.equal(Object.hasOwn(checked.result.user,'phone_last10'),false);
    const duplicate=addManager(phone);
    assert.equal(request('POST','/api/managers/telegram/start',{phone}).status,404);
    assert.equal(request('GET','/api/managers/telegram/check',{}, {token:start.result.token}).status,404);
    db.prepare('UPDATE managers SET active=0 WHERE id=?').run(duplicate);
    // A legacy token is scoped only by phone, not by account ID. Once a
    // duplicate is disabled it must be discarded rather than risk authorizing
    // the wrong account. The remaining manager can start a fresh login.
    assert.equal(request('GET','/api/managers/telegram/check',{}, {token:start.result.token}).status,404);
    const fresh=request('POST','/api/managers/telegram/start',{phone});
    assert.equal(fresh.status,200);
    db.prepare('UPDATE telegram_login_tokens SET verified=1 WHERE token=?').run(fresh.result.token);
    checked=request('GET','/api/managers/telegram/check',{}, {token:fresh.result.token});
    assert.equal(checked.status,200);
    assert.equal(Number(verifyToken(checked.result.token).id),Number(id));
    const pphone='79135558772';
    const partner=addPartner('8 (913) 555-87-72');
    const pstart=request('POST','/api/partners/telegram/start',{phone:pphone});
    assert.equal(pstart.status,200);
    db.prepare('UPDATE telegram_login_tokens SET verified=1 WHERE token=?').run(pstart.result.token);
    checked=request('GET','/api/partners/telegram/check',{}, {token:pstart.result.token});
    assert.equal(checked.status,200);
    assert.equal(Number(verifyToken(checked.result.token).id),Number(partner));
    addPartner(pphone);
    assert.equal(request('GET','/api/partners/telegram/check',{}, {token:pstart.result.token}).status,404);
  }finally{if(old===undefined)delete process.env.TG_TOKEN;else process.env.TG_TOKEN=old;}
});


test('unchanged preferred role does not write or bypass live authorization',()=>{
  const user=778899398,phone='79135558998';
  const partner=addPartner(phone);
  recordVerifiedTelegramContact(msg(user,phone),NOW);
  const changes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const stored=()=>db.prepare('SELECT role,updated_at FROM telegram_miniapp_last_role WHERE telegram_user_id=?').get(String(user));
  assert.equal(availableTelegramAccounts(user,NOW).preferredRole,'partner');
  assert.equal(stored(),undefined);
  assert.equal(rememberTelegramRole(user,'partner',NOW),true);
  assert.equal(stored().updated_at,NOW);
  const before=changes();
  assert.equal(rememberTelegramRole(user,'partner',NOW+60),true);
  assert.equal(changes(),before);
  assert.equal(stored().updated_at,NOW);
  assert.equal(rememberTelegramRole(user,'shop',NOW+61),true);
  assert.equal(stored().role,'shop');
  assert.equal(stored().updated_at,NOW+61);
  assert.equal(rememberTelegramRole(user,'partner',NOW+62),true);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(partner);
  const disabled=changes();
  assert.equal(rememberTelegramRole(user,'partner',NOW+63),false);
  assert.equal(changes(),disabled);
});
