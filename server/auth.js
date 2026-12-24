// auth.js — хэширование паролей и лёгкие подписанные токены на встроенном node:crypto.
// Аналог bcrypt + jsonwebtoken, но без единой внешней зависимости.
'use strict';

const crypto = require('node:crypto');

const TOKEN_SECRET = process.env.TOKEN_SECRET || 'dev-secret-change-in-production';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 часов

// ── Пароли: scrypt с случайной солью, формат "salt:hash" (обе части в hex) ──
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}


// Keep password verification outside the main HTTP event loop. Limit libuv
// scrypt concurrency so a login burst cannot exhaust a small Amvera container.
const MAX_PARALLEL_CHECKS = 2;
const MAX_WAITING_CHECKS = 8;
let activeChecks = 0;
const waitingChecks = [];

function acquireCheckSlot() {
  if (activeChecks < MAX_PARALLEL_CHECKS) {
    activeChecks++;
    return Promise.resolve();
  }
  if (waitingChecks.length >= MAX_WAITING_CHECKS) {
    const err = new Error('Вход временно занят. Повторите попытку через несколько секунд.');
    err.statusCode = 503;
    return Promise.reject(err);
  }
  return new Promise((resolve) => waitingChecks.push(resolve));
}

function releaseCheckSlot() {
  const next = waitingChecks.shift();
  if (next) next(); // Slot transfers to the oldest queued verification.
  else activeChecks--;
}

async function verifyPasswordAsync(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  const [saltHex, hashHex] = parts;
  if (!/^[0-9a-f]+$/i.test(saltHex) || saltHex.length % 2 !== 0 ||
      !/^[0-9a-f]{128}$/i.test(hashHex)) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  await acquireCheckSlot();
  try {
    return await new Promise((resolve, reject) => {
      crypto.scrypt(String(password), salt, 64, (error, actual) => {
        if (error) return reject(error);
        resolve(crypto.timingSafeEqual(actual, expected));
      });
    });
  } finally {
    releaseCheckSlot();
  }
}

// ── Токены: base64url(payload).base64url(hmac-sha256(payload)) ──────────
function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signToken(payload) {
  // Explicitly distinguish newly issued website/Telegram manager sessions
  // from MAX sessions. Legacy unmarked manager tokens cannot be attributed
  // to a channel and are invalidated only for a changed manager.
  const body = {
    ...payload,
    ...(payload.role === 'manager' && !Object.hasOwn(payload,'managerMaxAuthVersion')
      ? {managerMaxAuthVersion:null} : {}),
    ...(payload.role === 'admin' && !Object.hasOwn(payload,'adminMaxAuthVersion')
      ? {adminMaxAuthVersion:null} : {}),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const payloadB64 = base64url(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url');
  return payloadB64 + '.' + sig;
}

function verifyToken(token, database) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig || '');
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload.exp || payload.exp < Date.now()) return null;
  if (payload.role === 'manager') {
    // Archived/deactivated managers must not retain access via an old token.
    // MAX and website/Telegram have independent revocation versions.
    const manager = (database || require('./db')).prepare(
      'SELECT active,archived_at,max_manager_auth_version,manager_auth_version FROM managers WHERE id=?'
    ).get(payload.id);
    if (!manager || Number(manager.active)!==1 || manager.archived_at) return null;
    if(payload.managerMaxAuthVersion===null){
      if((payload.managerAuthVersion??0)!==Number(manager.manager_auth_version))return null;
    }else if(payload.managerMaxAuthVersion===undefined){
      if(Number(manager.max_manager_auth_version)!==0||Number(manager.manager_auth_version)!==0)return null;
    }else if(!Number.isSafeInteger(payload.managerMaxAuthVersion)||
      payload.managerMaxAuthVersion!==Number(manager.max_manager_auth_version))return null;
  }
  if(payload.role==='admin'&&payload.adminMaxAuthVersion!==null&&
      (Object.hasOwn(payload,'adminMaxAuthVersion')||Object.hasOwn(payload,'miniappAuthVersion'))){
    // Existing unmarked privileged sessions cannot be attributed to MAX or
    // Telegram. Revoke them only for the affected admin on a MAX change.
    const row=(database||require('./db')).prepare(
      'SELECT active,role,miniapp_auth_version,max_admin_auth_version FROM admins WHERE id=?'
    ).get(payload.id);
    if(!row||Number(row.active)!==1||row.role!==payload.adminRole||
       Number(row.miniapp_auth_version)!==payload.miniappAuthVersion)return null;
    if(payload.adminMaxAuthVersion===undefined){
      if(Number(row.max_admin_auth_version)!==0)return null;
    }else if(!Number.isSafeInteger(payload.adminMaxAuthVersion)||
      payload.adminMaxAuthVersion!==Number(row.max_admin_auth_version))return null;
  }
  if(payload.role==='founder'&&(Object.hasOwn(payload,'founderMaxUserId')||
      Object.hasOwn(payload,'founderMaxAuthVersion'))){
    // MAX founder credentials are independent of existing website/Telegram
    // sessions. Check the current binding, active account and own-phone proof
    // on every protected API request, including expenses and task actions.
    if(typeof payload.founderMaxUserId!=='string'||!/^[1-9]\d{0,19}$/.test(payload.founderMaxUserId)||
      !Number.isSafeInteger(payload.founderMaxAuthVersion))return null;
    const row=(database||require('./db')).prepare(
      "SELECT f.active,f.login,f.phone,f.max_founder_user_id,f.max_founder_auth_version,"+
      "CASE WHEN f.password_hash IS NOT NULL AND f.password_hash<>'' THEN 1 ELSE 0 END AS configured,"+
      "v.phone AS verified_phone,v.verified_at FROM business_founders f "+
      "JOIN max_miniapp_verified_phones v ON v.max_user_id=? WHERE f.id=?"
    ).get(payload.founderMaxUserId,payload.id);
    const now=Math.floor(Date.now()/1000);
    if(!row||Number(row.active)!==1||!row.login||!row.configured||
       row.login!==payload.login||row.max_founder_user_id!==payload.founderMaxUserId||
       Number(row.max_founder_auth_version)!==payload.founderMaxAuthVersion||
       !/^79\d{9}$/.test(row.phone||'')||row.phone!==row.verified_phone||
       !Number.isFinite(Number(row.verified_at))||Number(row.verified_at)>now+60||
       Number(row.verified_at)+30*24*60*60<now)return null;
  }
  return payload;
}

module.exports = { hashPassword, verifyPassword, verifyPasswordAsync, signToken, verifyToken };
