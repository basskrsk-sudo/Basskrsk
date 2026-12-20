'use strict';
// Separate timing preference. Existing payout_method remains the manual channel.
// The wallet is isolated from generic account/profile queries. No real-money client.
const TABLE='payout_mode_preferences';
const CONFIG=Object.freeze({
  partner:{table:'partners',path:'/api/partners/me/payout-mode',adminPath:'/api/admin/partners/:id/payout-mode',condition:" AND COALESCE(partner_type,'groomer')<>'referrer'"},
  owner:{table:'salon_owners',path:'/api/owner/me/payout-mode',adminPath:'/api/admin/salon-owners/:id/payout-mode',condition:''}
});
const WALLET=/^41001[0-9]{7,11}$/;
function cfg(role){if(!Object.hasOwn(CONFIG,role))throw Error('invalid_role');return CONFIG[role];}
function validId(id){return Number.isSafeInteger(Number(id))&&Number(id)>0;}
function available(db,role,id){
  const c=cfg(role);
  return validId(id)&&!!db.prepare('SELECT id FROM '+c.table+' WHERE id=? AND active=1'+c.condition).get(Number(id));
}
function exists(db){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE);}
function stored(db,role,id){
  cfg(role);
  if(!validId(id)||!exists(db))return null;
  return db.prepare('SELECT wallet FROM '+TABLE+' WHERE role=? AND recipient_id=?').get(role,Number(id))||null;
}
function state(db,role,id,canChoose=true){
  const row=canChoose?stored(db,role,id):null;
  const hasWallet=!!row&&WALLET.test(row.wallet);
  return {mode:hasWallet?'yookassa':'accumulate',wallet_masked:hasWallet?'•••• '+row.wallet.slice(-4):null,
    available:!!canChoose,live_enabled:false,wallet_verified:false};
}
function optedIn(db,role,id){const row=stored(db,role,id);return !!row&&WALLET.test(row.wallet);}
function invalid(message,statusCode=400){return Object.assign(Error(message),{publicMessage:true,statusCode});}
function save(db,role,id,body){
  if(!available(db,role,id))throw invalid('Настройки доступны только активному получателю вознаграждений',404);
  const mode=body?.mode;
  if(mode==='accumulate'){
    if(exists(db))db.prepare('DELETE FROM '+TABLE+' WHERE role=? AND recipient_id=?').run(role,Number(id));
    return state(db,role,id);
  }
  if(mode!=='yookassa')throw invalid('Выберите накопление или моментальную выплату через ЮKassa');
  if(body?.wallet_confirmed!==true)throw invalid('Подтвердите, что кошелёк принадлежит вам');
  if(body.wallet!==undefined&&typeof body.wallet!=='string')throw invalid('Проверьте номер кошелька ЮMoney');
  const input=(body.wallet||'').trim();
  const wallet=input||stored(db,role,id)?.wallet||'';
  if(!WALLET.test(wallet))throw invalid('Введите номер кошелька ЮMoney: 12–16 цифр, начинается с 41001');
  db.exec('CREATE TABLE IF NOT EXISTS '+TABLE+
    " (role TEXT NOT NULL CHECK(role IN ('partner','owner')),recipient_id INTEGER NOT NULL,wallet TEXT NOT NULL,"+
    ' confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(role,recipient_id))');
  db.prepare('INSERT INTO '+TABLE+'(role,recipient_id,wallet) VALUES(?,?,?) '+
    'ON CONFLICT(role,recipient_id) DO UPDATE SET wallet=excluded.wallet,confirmed_at=CURRENT_TIMESTAMP')
    .run(role,Number(id),wallet);
  return state(db,role,id);
}
// Check the signed role AND the live account. An old superadmin token cannot
// edit payout destinations after demotion/deactivation. Never trust body IDs.
function activeSuper(db,actor){
  if(actor?.role!=='admin'||actor.adminRole!=='super'||!validId(actor.id))return null;
  return db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(Number(actor.id))||null;
}
function targetId(raw){
  const value=String(raw??'');
  return /^[1-9]\d{0,14}$/.test(value)&&validId(value)?Number(value):null;
}
function saveAsAdmin(db,role,id,actor,body){
  // Separate transaction for mode and audit record. On audit failure nothing
  // is saved. Does not enter the real payout ledger or contact YooKassa.
  db.exec('BEGIN IMMEDIATE');
  try{
    const admin=activeSuper(db,actor);
    if(!admin)throw invalid('Только действующий суперадминистратор может менять режим выплат',403);
    if(!available(db,role,id))throw invalid('Настройки выплат недоступны',404);
    if(body?.mode==='yookassa'&&body.partner_consent_confirmed!==true)
      throw invalid('Подтвердите согласие получателя и принадлежность ему кошелька');
    const before=state(db,role,id),oldWallet=stored(db,role,id)?.wallet||null;
    const after=save(db,role,id,{mode:body?.mode,wallet:body?.wallet,
      wallet_confirmed:body?.partner_consent_confirmed===true});
    const newWallet=stored(db,role,id)?.wallet||null;
    const changes={};
    if(before.mode!==after.mode)changes.payout_mode={old:before.mode,new:after.mode};
    // Never log a wallet number (not even the mask). Detect same-suffix changes.
    if(oldWallet!==newWallet)changes.payout_wallet={old:oldWallet?'сохранён':'не указан',
      new:newWallet?(oldWallet?'изменён':'сохранён'):'удалён'};
    if(Object.keys(changes).length){
      if(after.mode==='yookassa')changes.payout_consent={old:null,new:'подтверждено суперадминистратором'};
      const person=db.prepare('SELECT full_name FROM '+cfg(role).table+' WHERE id=?').get(id);
      db.prepare('INSERT INTO account_profile_change_log(admin_id,admin_login,subject_type,subject_id,subject_name,changes_json) VALUES(?,?,?,?,?,?)')
        .run(admin.id,admin.login,role,id,person?.full_name||null,JSON.stringify(changes));
    }
    db.exec('COMMIT');
    return after;
  }catch(e){try{db.exec('ROLLBACK');}catch(_){}throw e;}
}
function registerPayoutModeRoutes(router,role,{db,requireAuth,sendJson}){
  const {path,adminPath}=cfg(role);
  router.get(path,(req,res,ctx)=>{
    const actor=requireAuth([role])(req,res,ctx);if(!actor)return;
    if(!available(db,role,actor.id))return sendJson(res,404,{error:'Настройки выплат недоступны'});
    return sendJson(res,200,{payout_preference:state(db,role,actor.id)});
  });
  router.put(path,(req,res,ctx)=>{
    const actor=requireAuth([role])(req,res,ctx);if(!actor)return;
    try{return sendJson(res,200,{ok:true,payout_preference:save(db,role,actor.id,ctx.body)});}
    catch(e){return sendJson(res,e.publicMessage?e.statusCode:500,
      {error:e.publicMessage?e.message:'Не удалось сохранить настройки выплат'});}
  });
  router.get(adminPath,(req,res,ctx)=>{
    const actor=requireAuth(['admin'])(req,res,ctx);if(!actor)return;
    if(!activeSuper(db,actor))return sendJson(res,403,{error:'Только действующий суперадминистратор'});
    const id=targetId(ctx.params?.id);
    if(id===null||!available(db,role,id))return sendJson(res,404,{error:'Настройки выплат недоступны'});
    return sendJson(res,200,{payout_preference:state(db,role,id)});
  });
  router.put(adminPath,(req,res,ctx)=>{
    const actor=requireAuth(['admin'])(req,res,ctx);if(!actor)return;
    if(!activeSuper(db,actor))return sendJson(res,403,{error:'Только действующий суперадминистратор'});
    const id=targetId(ctx.params?.id);
    if(id===null)return sendJson(res,404,{error:'Настройки выплат недоступны'});
    try{return sendJson(res,200,{ok:true,payout_preference:saveAsAdmin(db,role,id,actor,ctx.body)});}
    catch(e){return sendJson(res,e.publicMessage?e.statusCode:500,
      {error:e.publicMessage?e.message:'Не удалось сохранить режим выплат'});}
  });
}
module.exports={state,save,optedIn,registerPayoutModeRoutes};
