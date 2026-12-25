'use strict';

// Independent recurring discounts. Store a random credential's SHA-256,
// never the credential itself, and use only a non-secret marker on orders.
const {randomBytes,createHash,timingSafeEqual}=require('node:crypto');
const MARKER='SVOI15';
const DISCOUNT=15;
const NOTICE='Персональная скидка «Для своих» — 15% на товары при каждой покупке.';
const INVALID='Персональный промокод не действует для указанного номера телефона.';
function phoneKey(value){
  const raw=typeof value==='string'?value.trim():'';
  if(!/^[+0-9()\s-]{10,30}$/.test(raw))return '';
  const d=raw.replace(/\D/g,'');
  if(/^9\d{9}$/.test(d))return '7'+d;
  return /^[78]9\d{9}$/.test(d)?'7'+d.slice(1):'';
}
function normalizeCode(value){return typeof value==='string'?value.trim().toUpperCase():'';}
function isPersonalPromoCode(value){return /^SVOI15(?:-|$)/.test(normalizeCode(value));}
function digest(code){return createHash('sha256').update('hvost-personal-promo-v1:'+code).digest('hex');}
function activeEntry(db,phone){return db.prepare('SELECT phone,secret_hash FROM personal_promos WHERE phone=? AND active=1').get(phone);}
function invalid(){return {valid:false,error:INVALID};}
function accepted(row){return {valid:true,personal:true,promoCode:MARKER,discountPercent:DISCOUNT,notice:NOTICE,
  normalizedPhone:row.phone,secretHash:row.secret_hash,partnerId:null,partnerName:null,pointId:null,pointName:null};}
function validatePersonalPromo(db,value,phone){
  const code=normalizeCode(value),key=phoneKey(phone);
  if(!key||!/^SVOI15-[A-F0-9]{24}$/.test(code))return invalid();
  const row=activeEntry(db,key);
  if(!row||!timingSafeEqual(Buffer.from(row.secret_hash,'hex'),Buffer.from(digest(code),'hex')))return invalid();
  return accepted(row);
}
// Only the server's confirmed-cancellation path may reconstruct a discount
// for the exact predecessor. Never trust a request-body flag or bare marker.
function validatePersonalPromoRetry(db,phone){
  const key=phoneKey(phone),row=key?activeEntry(db,key):null;
  return row?accepted(row):invalid();
}
function assertPersonalPromoActive(db,validation){
  const row=activeEntry(db,validation.normalizedPhone);
  if(!row||row.secret_hash!==validation.secretHash){
    const error=new Error(INVALID);error.statusCode=409;error.code='PERSONAL_PROMO_INVALID';throw error;
  }
}
function listPersonalPromos(db){
  return db.prepare('SELECT phone,active,updated_at,updated_by FROM personal_promos ORDER BY active DESC,updated_at DESC,phone LIMIT 1000').all();
}
function issuePersonalPromo(db,phone,adminId){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  const code=MARKER+'-'+randomBytes(12).toString('hex').toUpperCase();
  db.prepare("INSERT INTO personal_promos(phone,secret_hash,active,updated_by) VALUES(?,?,1,?) "+
    "ON CONFLICT(phone) DO UPDATE SET secret_hash=excluded.secret_hash,active=1,updated_by=excluded.updated_by,updated_at=datetime('now')")
    .run(key,digest(code),adminId);
  db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'issue',?)").run(key,adminId);
  return {phone:key,code,discount_percent:DISCOUNT};
}
function revokePersonalPromo(db,phone,adminId){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  const result=db.prepare("UPDATE personal_promos SET active=0,updated_by=?,updated_at=datetime('now') WHERE phone=? AND active=1").run(adminId,key);
  if(result.changes)db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'revoke',?)").run(key,adminId);
  return {phone:key,active:0};
}
module.exports={MARKER,DISCOUNT,phoneKey,isPersonalPromoCode,validatePersonalPromo,validatePersonalPromoRetry,assertPersonalPromoActive,listPersonalPromos,issuePersonalPromo,revokePersonalPromo};
