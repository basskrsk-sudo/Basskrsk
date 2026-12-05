'use strict';
// Separate remuneration ledger: never create a sale or change stock.
const fail=(message,statusCode=400)=>Object.assign(new Error(message),{statusCode});
const positive=v=>{if(!Number.isSafeInteger(v)||v<=0)throw fail('Некорректный идентификатор или сумма');return v;};
const validRole=role=>{if(!['partner','owner'].includes(role))throw fail('Выберите грумера или владельца салона');return role;};
function reasonText(v){const s=typeof v==='string'?v.trim():'';if(s.length<3||s.length>500)throw fail('Укажите причину (3–500 символов)');return s;}
function initializeManualBonuses(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS manual_bonus_accruals(
      id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL CHECK(role IN ('partner','owner')),
      recipient_id INTEGER NOT NULL, recipient_name TEXT NOT NULL, recipient_code TEXT,
      point_id TEXT, point_name TEXT, amount INTEGER NOT NULL CHECK(amount>0 AND amount<=1000000),
      reason TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE,
      created_by_admin_id INTEGER NOT NULL, created_by_admin_login TEXT NOT NULL,
      accrued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      voided_at TEXT, voided_by_admin_id INTEGER, voided_by_admin_login TEXT, void_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_manual_bonus_recipient ON manual_bonus_accruals(role,recipient_id,voided_at);
    CREATE TABLE IF NOT EXISTS manual_bonus_payouts(
      id INTEGER PRIMARY KEY AUTOINCREMENT, manual_bonus_id INTEGER NOT NULL UNIQUE REFERENCES manual_bonus_accruals(id),
      role TEXT NOT NULL CHECK(role IN ('partner','owner')), recipient_id INTEGER NOT NULL,
      recipient_name TEXT NOT NULL, recipient_code TEXT, point_id TEXT, point_name TEXT,
      amount INTEGER NOT NULL CHECK(amount>0), reason TEXT NOT NULL, accrued_at TEXT NOT NULL,
      paid_by_admin_id INTEGER NOT NULL, paid_by_admin_login TEXT NOT NULL,
      paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, payout_method TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_manual_bonus_payout_recipient ON manual_bonus_payouts(role,recipient_id);
  `);
}
function actor(db,admin){
  const row=db.prepare('SELECT id,login FROM admins WHERE id=? AND active=1').get(positive(Number(admin?.id)));
  if(!row)throw fail('Учётная запись администратора отключена',403);
  return row;
}
function recipient(db,role,id){
  const c=require('./payout-reports').roleConfig(validRole(role));
  const person=db.prepare('SELECT a.id,a.full_name,a.'+c.code+' AS code,a.point_id,p.name AS point_name'+(role==='partner'?',a.partner_type':'')+' FROM '+c.table+' a LEFT JOIN points p ON p.id=a.point_id WHERE a.id=?').get(id);
  if(!person)throw fail('Получатель не найден',404);
  if(role==='partner'&&person.partner_type==='referrer')throw fail('Выберите грумера, а не рекомендателя');
  return person;
}
function write(db,fn,inTransaction=false){
  if(!inTransaction)db.exec('BEGIN IMMEDIATE');
  try{const result=fn();if(!inTransaction)db.exec('COMMIT');return result;}
  catch(error){if(!inTransaction)try{db.exec('ROLLBACK');}catch(_){}throw error;}
}
function createManualBonus(db,body,admin){
  const role=validRole(body?.role),id=positive(body?.recipient_id),amount=positive(body?.amount);
  if(amount>1000000)throw fail('Сумма должна быть от 1 до 1 000 000 ₽');
  const reason=reasonText(body?.reason),key=body?.request_key;
  if(typeof key!=='string'||!(/^[a-zA-Z0-9_-]{16,80}$/).test(key))throw fail('Некорректный ключ запроса');
  return write(db,()=>{
    const by=actor(db,admin);
    const old=db.prepare('SELECT * FROM manual_bonus_accruals WHERE request_key=?').get(key);
    if(old){
      if(old.role!==role||old.recipient_id!==id||old.amount!==amount||old.reason!==reason||old.created_by_admin_id!==by.id)
        throw fail('Ключ уже использован для другого начисления',409);
      return old;
    }
    const p=recipient(db,role,id);
    const info=db.prepare('INSERT INTO manual_bonus_accruals(role,recipient_id,recipient_name,recipient_code,point_id,point_name,amount,reason,request_key,created_by_admin_id,created_by_admin_login) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(role,id,p.full_name,p.code||null,p.point_id||null,p.point_name||null,amount,reason,key,by.id,by.login);
    return db.prepare('SELECT * FROM manual_bonus_accruals WHERE id=?').get(Number(info.lastInsertRowid));
  });
}
function voidManualBonus(db,body,admin){
  const role=validRole(body?.role),id=positive(body?.manual_bonus_id),rid=positive(body?.recipient_id),amount=positive(body?.expected_amount);
  const reason=reasonText(body?.reason);
  return write(db,()=>{
    const by=actor(db,admin);
    const row=db.prepare('SELECT * FROM manual_bonus_accruals WHERE id=? AND role=? AND recipient_id=?').get(id,role,rid);
    if(!row||row.voided_at||row.amount!==amount)throw fail('Начисление изменилось. Обновите список',409);
    if(db.prepare('SELECT id FROM manual_bonus_payouts WHERE manual_bonus_id=?').get(id))throw fail('Бонус уже выплачен',409);
    db.prepare('UPDATE manual_bonus_accruals SET voided_at=CURRENT_TIMESTAMP,voided_by_admin_id=?,voided_by_admin_login=?,void_reason=? WHERE id=?').run(by.id,by.login,reason,id);
    return {ok:true};
  });
}
function createManualBonusPayout(db,role,id,rid,amount,admin,options={}){
  validRole(role);positive(id);positive(rid);positive(amount);
  return write(db,()=>{
    const by=actor(db,admin);
    const row=db.prepare('SELECT * FROM manual_bonus_accruals WHERE id=? AND role=? AND recipient_id=? AND voided_at IS NULL').get(id,role,rid);
    if(!row||row.amount!==amount||db.prepare('SELECT id FROM manual_bonus_payouts WHERE manual_bonus_id=?').get(id))
      throw fail('Начисление уже выплачено или изменилось. Обновите данные',409);
    recipient(db,role,rid);
    const method=require('./payout-methods').parseActualPayoutMethod(options.payout_method);
    const info=db.prepare('INSERT INTO manual_bonus_payouts(manual_bonus_id,role,recipient_id,recipient_name,recipient_code,point_id,point_name,amount,reason,accrued_at,paid_by_admin_id,paid_by_admin_login,payout_method) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,role,rid,row.recipient_name,row.recipient_code,row.point_id,row.point_name,row.amount,row.reason,row.accrued_at,by.id,by.login,method);
    const payout=db.prepare('SELECT * FROM manual_bonus_payouts WHERE id=?').get(Number(info.lastInsertRowid));
    const report=require('./payout-reports').snapshotBonusPayout(db,role,{id:rid,full_name:row.recipient_name,code:row.recipient_code,point_name:row.point_name},payout,by.id,'manual_bonus',row.accrued_at);
    return {payout,report};
  },!!options.inTransaction);
}
function pendingManualBonuses(db,role,ids){
  if(role==='manager'||!ids.length)return [];
  validRole(role);
  return db.prepare('SELECT a.id AS manual_bonus_id,a.recipient_id,a.point_id,a.point_name,a.amount,a.reason,a.accrued_at,a.created_by_admin_login FROM manual_bonus_accruals a LEFT JOIN manual_bonus_payouts p ON p.manual_bonus_id=a.id WHERE a.role=? AND a.recipient_id IN ('+ids.map(()=>'?').join(',')+') AND a.voided_at IS NULL AND p.id IS NULL ORDER BY a.id').all(role,...ids)
    .map(row=>({...row,bonus_type:'manual_bonus'}));
}
function paidManualBonuses(db,role,id){
  if(role==='manager')return [];
  validRole(role);
  return db.prepare('SELECT p.*,a.created_by_admin_login FROM manual_bonus_payouts p JOIN manual_bonus_accruals a ON a.id=p.manual_bonus_id WHERE p.role=? AND p.recipient_id=? ORDER BY p.paid_at,p.id').all(role,id)
    .map(row=>({...row,bonus_type:'manual_bonus',payout_id:row.id,already_paid:true}));
}
function manualLifetime(db,role,id){
  if(role==='manager')return 0;
  validRole(role);
  return Number(db.prepare('SELECT COALESCE(SUM(amount),0) AS n FROM manual_bonus_accruals WHERE role=? AND recipient_id=? AND voided_at IS NULL').get(role,id).n);
}
function hasManualBonusHistory(db,role,id){
  validRole(role);
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_bonus_accruals'").get())return false;
  return !!db.prepare('SELECT 1 FROM manual_bonus_accruals WHERE role=? AND recipient_id=? LIMIT 1').get(role,id);
}
function manualPendingTotal(db,role,id){
  validRole(role);
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_bonus_accruals'").get())return 0;
  return Number(db.prepare('SELECT COALESCE(SUM(a.amount),0) AS n FROM manual_bonus_accruals a LEFT JOIN manual_bonus_payouts p ON p.manual_bonus_id=a.id WHERE a.role=? AND a.recipient_id=? AND a.voided_at IS NULL AND p.id IS NULL').get(role,id).n);
}
function manualBonusTotals(db,role){
  validRole(role);
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_bonus_accruals'").get())return new Map();
  return new Map(db.prepare('SELECT a.recipient_id,SUM(CASE WHEN p.id IS NULL THEN a.amount ELSE 0 END) AS pending,SUM(CASE WHEN p.id IS NOT NULL THEN a.amount ELSE 0 END) AS paid FROM manual_bonus_accruals a LEFT JOIN manual_bonus_payouts p ON p.manual_bonus_id=a.id WHERE a.role=? AND a.voided_at IS NULL GROUP BY a.recipient_id').all(role).map(r=>[Number(r.recipient_id),{pending:Number(r.pending),paid:Number(r.paid)}]));
}
function listRecipients(db){
  return ['partner','owner'].flatMap(role=>{
    const c=require('./payout-reports').roleConfig(role);
    const totals=manualBonusTotals(db,role);
    const filter=role==='partner'?"WHERE COALESCE(a.partner_type,'groomer')<>'referrer'":'';
    return db.prepare('SELECT a.id,a.full_name,a.'+c.code+' AS code,p.name AS point_name FROM '+c.table+' a LEFT JOIN points p ON p.id=a.point_id '+filter+' ORDER BY a.full_name,a.id').all().map(row=>({...row,role,pending:totals.get(Number(row.id))?.pending||0}));
  });
}
function history(db,role,id){
  validRole(role);positive(id);
  return db.prepare('SELECT a.id,a.amount,a.reason,a.accrued_at,a.created_by_admin_login,a.voided_at,a.void_reason,p.id AS payout_id,p.paid_at FROM manual_bonus_accruals a LEFT JOIN manual_bonus_payouts p ON p.manual_bonus_id=a.id WHERE a.role=? AND a.recipient_id=? ORDER BY a.id DESC LIMIT 100').all(role,id);
}
module.exports={initializeManualBonuses,createManualBonus,voidManualBonus,createManualBonusPayout,pendingManualBonuses,paidManualBonuses,manualLifetime,hasManualBonusHistory,manualPendingTotal,manualBonusTotals,listRecipients,history};
