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
// Active groomers (including referral-only partners) and salon owners are
// automatic members. Use their live registration records as the source of
// truth, not a second copy: existing partners, every signup path, phone edits
// and deactivations stay in sync without migrations, timers or extra writes.
const PARTNER_TABLES=['partners','salon_owners'];
function registeredPhone(value){return phoneKey(String(value||'').replace(/\D/g,''));}
function hasAutomaticPartnerPhone(db,key){
  return !!key&&PARTNER_TABLES.some(table=>db.prepare(
    'SELECT phone FROM '+table+' WHERE phone_last10=? AND active=1'
  ).all(key.slice(1)).some(row=>registeredPhone(row.phone)===key));
}
function validatePersonalPhone(db,phone){
  const key=phoneKey(phone);
  if(!key||(!db.prepare('SELECT 1 FROM personal_promos WHERE phone=? AND active=1').get(key)&&!hasAutomaticPartnerPhone(db,key)))return {valid:false,error:INVALID};
  return {valid:true,personal:true,promoCode:MARKER,discountPercent:DISCOUNT,notice:NOTICE,
    normalizedPhone:key,partnerId:null,partnerName:null,pointId:null,pointName:null};
}
const REWARD_NOTICE='Выбрано вознаграждение грумера по действующему тарифу. Скидка «Своим» не применяется.';
function rewardAvailable(db,phone,pointId,partnerId){
  const key=phoneKey(phone);
  if(!key||!pointId||!['string','number'].includes(typeof partnerId)||!/^\d+$/.test(String(partnerId))||!Number.isSafeInteger(Number(partnerId))||Number(partnerId)<1)return false;
  const row=db.prepare("SELECT phone FROM partners WHERE id=? AND point_id=? AND active=1 AND partner_type='groomer'").get(Number(partnerId),String(pointId));
  return !!row&&registeredPhone(row.phone)===key;
}
function selectCheckoutPromo(db,code,phone,pointId,validateFirstPurchase,{benefit,partnerId}={}){
  if(benefit==='reward'){
    if(!rewardAvailable(db,phone,pointId,partnerId))return {valid:false,error:'Выбор вознаграждения недоступен. Проверьте номер и выбранного грумера.',code:'PERSONAL_PROMO_CHANGED'};
    return {valid:true,reward:true,personal:false,promoCode:null,discountPercent:0,notice:REWARD_NOTICE,
      normalizedPhone:phoneKey(phone),partnerId:Number(partnerId),pointId:String(pointId)};
  }
  if(benefit!=null&&benefit!==''&&benefit!=='discount')return {valid:false,error:'Проверьте выбранный вариант расчёта.',code:'PERSONAL_PROMO_CHANGED'};
  const automatic=validatePersonalPhone(db,phone);
  if(automatic.valid)return automatic;
  // A stale personal marker or obsolete issued code is not an entitlement.
  // Do not disclose private discount eligibility or its name to unlisted phones.
  if(isPersonalPromoCode(code))return {valid:false,error:'Промокод не подходит для этой покупки.'};
  return String(code||'').trim()?validateFirstPurchase(code,phone,pointId):null;
}
function assertPersonalPromoSelection(db,validation,phone,{pointId,partnerId}={}){
  const valid=validation?.reward===true
    ? validation.partnerId===Number(partnerId)&&validation.pointId===String(pointId)&&rewardAvailable(db,phone,pointId,partnerId)
    : !!validation?.personal===validatePersonalPhone(db,phone).valid;
  if(!valid){
    const error=new Error('Условия скидки изменились. Проверьте сумму заказа и подтвердите повторно.');
    error.statusCode=409;error.code='PERSONAL_PROMO_CHANGED';throw error;
  }
}
function normalizeManualFullName(value){
  if(value===undefined||value===null)return value;
  if(typeof value!=='string'||value.length>300)throw new Error('Укажите ФИО длиной до 120 символов');
  const name=value.trim().replace(/\s+/g,' ');
  if(name.length>120||/[\u0000-\u001f\u007f]/.test(name))throw new Error('Укажите ФИО длиной до 120 символов');
  return name||null;
}
function listPersonalPromos(db){
  // Merge manual and live automatic eligibility into one super-admin list.
  // An owner who is also a groomer has exactly one entry per normalized number.
  const entries=new Map(db.prepare('SELECT phone,active,updated_at,updated_by,manual_full_name FROM personal_promos').all()
    .map(row=>[row.phone,{...row,manual_active:!!row.active,manual_registered:true,automatic:false,full_name:row.manual_full_name||null}]));
  const namesByPhone=new Map();
  for(const table of PARTNER_TABLES){
    for(const row of db.prepare('SELECT phone,full_name,created_at FROM '+table+' WHERE active=1 ORDER BY id').all()){
      const phone=registeredPhone(row.phone);if(!phone)continue;
      const previous=entries.get(phone);
      if(previous){previous.active=1;previous.automatic=true;}
      else entries.set(phone,{phone,active:1,automatic:true,manual_active:false,manual_registered:false,manual_full_name:null,updated_at:row.created_at,updated_by:null,full_name:null});
      // Names come only from active registration cards. A shared phone may
      // represent several people; preserve distinct names instead of guessing.
      const name=String(row.full_name||'').trim().replace(/\s+/g,' ');
      if(name){
        let names=namesByPhone.get(phone);
        if(!names){names=new Map();namesByPhone.set(phone,names);}
        const key=name.toLocaleLowerCase('ru');
        if(!names.has(key))names.set(key,name);
      }
    }
  }
  for(const [phone,names] of namesByPhone)entries.get(phone).full_name=[...names.values()].join(' / ');
  return [...entries.values()].sort((a,b)=>b.active-a.active||
    String(b.updated_at||'').localeCompare(String(a.updated_at||''))||a.phone.localeCompare(b.phone));
}
function activatePersonalPhone(db,phone,adminId,fullName){
  const name=normalizeManualFullName(fullName);
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  // Legacy NOT NULL secret_hash column remains for schema compatibility only.
  // Never create a credential or return it to the caller.
  const result=db.prepare("INSERT INTO personal_promos(phone,secret_hash,active,updated_by) VALUES(?,?,1,?) "+
    "ON CONFLICT(phone) DO UPDATE SET active=1,updated_by=excluded.updated_by,updated_at=datetime('now') WHERE personal_promos.active=0")
    .run(key,'0'.repeat(64),adminId);
  if(result.changes)db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'issue',?)").run(key,adminId);
  if(name!==undefined)saveManualFullName(db,key,adminId,name);
  return {phone:key,active:1,discount_percent:DISCOUNT};
}
function saveManualFullName(db,phone,adminId,fullName){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  const name=normalizeManualFullName(fullName);
  if(name===undefined)throw new Error('Укажите ФИО или пустую строку');
  const existing=db.prepare('SELECT active FROM personal_promos WHERE phone=?').get(key);
  if(!existing)return null;
  db.prepare("UPDATE personal_promos SET manual_full_name=?,updated_by=?,updated_at=datetime('now') WHERE phone=? AND manual_full_name IS NOT ?")
    .run(name,adminId,key,name);
  return {phone:key,active:existing.active,manual_full_name:name};
}
function revokePersonalPromo(db,phone,adminId){
  const key=phoneKey(phone);if(!key)throw new Error('Укажите российский мобильный номер');
  const result=db.prepare("UPDATE personal_promos SET active=0,updated_by=?,updated_at=datetime('now') WHERE phone=? AND active=1").run(adminId,key);
  if(result.changes)db.prepare("INSERT INTO personal_promo_events(phone,action,admin_id) VALUES(?,'revoke',?)").run(key,adminId);
  const automatic=hasAutomaticPartnerPhone(db,key);
  return {phone:key,active:automatic?1:0,automatic};
}
module.exports={MARKER,DISCOUNT,phoneKey,isPersonalPromoCode,hasAutomaticPartnerPhone,rewardAvailable,validatePersonalPhone,selectCheckoutPromo,assertPersonalPromoSelection,listPersonalPromos,normalizeManualFullName,activatePersonalPhone,saveManualFullName,revokePersonalPromo};
