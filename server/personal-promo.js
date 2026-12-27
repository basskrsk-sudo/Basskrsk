'use strict';

// Permanent eligibility belongs to the normalized phone, not to a promo code.
// Keep the previous schema and audit event names for existing deployments.
const MARKER='SVOI15';
const DISCOUNT=15;
const NOTICE='Скидка «Для своих» — 15% на товары, автоматически по номеру телефона.';
const INVALID='Скидка «Для своих» не действует для указанного номера телефона.';
function phoneKey(value){
  const raw=typeof value==='string'?value.trim():'';
  if(!/^[+0-9()\s-]{10,30}$/.test(raw))return '';
  const d=raw.replace(/\D/g,'');
  if(/^9\d{9}$/.test(d))return '7'+d;
  return /^[78]9\d{9}$/.test(d)?'7'+d.slice(1):'';
}
function isPersonalPromoCode(value){return typeof value==='string'&&/^SVOI15(?:-|$)/i.test(value.trim());}
function validatePersonalPhone(db,phone){
  const key=phoneKey(phone);
  if(!key||!db.prepare('SELECT 1 FROM personal_promos WHERE phone=? AND active=1').get(key))return {valid:false,error:INVALID};
  return {valid:true,personal:true,promoCode:MARKER,discountPercent:DISCOUNT,notice:NOTICE,
    normalizedPhone:key,partnerId:null,partnerName:null,pointId:null,pointName:null};
}
function selectCheckoutPromo(db,code,phone,pointId,validateFirstPurchase){
  const automatic=validatePersonalPhone(db,phone);
  if(automatic.valid)return automatic;
  // A stale personal marker or obsolete issued code is not an entitlement.
  // Do not disclose private discount eligibility or its name to unlisted phones.
  if(isPersonalPromoCode(code))return {valid:false,error:'Промокод не подходит для этой покупки.'};
  return String(code||'').trim()?validateFirstPurchase(code,phone,pointId):null;
}
function assertPersonalPromoSelection(db,validation,phone){
  if(!!validation?.personal!==validatePersonalPhone(db,phone).valid){
    const error=new Error('Условия скидки изменились. Проверьте сумму заказа и подтвердите повторно.');
    error.statusCode=409;error.code='PERSONAL_PROMO_CHANGED';throw error;
  }
}
function listPersonalPromos(db){
  return db.prepare('SELECT phone,active,updated_at,updated_by FROM personal_promos ORDER BY active DESC,updated_at DESC,phone LIMIT 1000').all();
}
function activatePersonalPhone(db,phone,adminId){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  // Legacy NOT NULL secret_hash column remains for schema compatibility only.
  // Never create a credential or return it to the caller.
  const result=db.prepare("INSERT INTO personal_promos(phone,secret_hash,active,updated_by) VALUES(?,?,1,?) "+
    "ON CONFLICT(phone) DO UPDATE SET active=1,updated_by=excluded.updated_by,updated_at=datetime('now') WHERE personal_promos.active=0")
    .run(key,'0'.repeat(64),adminId);
  if(result.changes)db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'issue',?)").run(key,adminId);
  return {phone:key,active:1,discount_percent:DISCOUNT};
}
function revokePersonalPromo(db,phone,adminId){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  const result=db.prepare("UPDATE personal_promos SET active=0,updated_by=?,updated_at=datetime('now') WHERE phone=? AND active=1").run(adminId,key);
  if(result.changes)db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'revoke',?)").run(key,adminId);
  return {phone:key,active:0};
}
module.exports={MARKER,DISCOUNT,phoneKey,isPersonalPromoCode,validatePersonalPhone,selectCheckoutPromo,assertPersonalPromoSelection,listPersonalPromos,activatePersonalPhone,revokePersonalPromo};
