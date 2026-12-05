'use strict';

function initializeBonusLedger(db) {
  require('./manual-bonuses').initializeManualBonuses(db);
  db.exec(`CREATE TABLE IF NOT EXISTS referral_bonus_payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL CHECK(role IN ('owner','partner')),
    manager_point_id INTEGER NOT NULL, recipient_id INTEGER NOT NULL,
    recipient_name TEXT NOT NULL, recipient_code TEXT, point_id TEXT, point_name TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount > 0), paid_by_admin_id INTEGER, paid_by_admin_login TEXT,
    paid_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(role, manager_point_id)
  );`);
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='manager_points'").get() &&
      !db.prepare('PRAGMA table_info(manager_points)').all().some(c => c.name === 'bonus_accrued_at')) {
    db.exec('ALTER TABLE manager_points ADD COLUMN bonus_accrued_at TEXT');
  }
}

// Keep financial rules shared with the individual bonus ledger.
function bonusColumns(role){
  const manager=role==='manager';
  if(!manager&&role!=='owner'&&role!=='partner')throw Error('Invalid payout role');
  const field=role==='owner'?'referred_owner':'referred_groomer';
  return {manager,where:manager?'mp.manager_id':`mp.${field}_id`,
    amount:manager?'COALESCE(mp.bonus_manager_amount, 2000)':`mp.${field}_amount`,
    accruedAt:manager?'mp.bonus_accrued_at':'COALESCE(mp.referral_bonus_accrued_at,mp.bonus_accrued_at)',
    paidTable:manager?'manager_launch_bonus_payouts':'referral_bonus_payouts',
    paidCondition:manager?'':' AND bp.role = ?'};
}
function pendingBonusRows(db,role,ids,grouped){
  const {manager,where,amount,accruedAt,paidTable,paidCondition}=bonusColumns(role);
  const predicate=grouped?' IN ('+ids.map(()=>'?').join(',')+')':' = ?';
  return db.prepare(`SELECT ${grouped?where+' AS recipient_id, ':''}mp.id AS manager_point_id, mp.point_id, mp.point_name,
    ${amount} AS amount, ${accruedAt} AS accrued_at
    FROM manager_points mp LEFT JOIN ${paidTable} bp ON bp.manager_point_id = mp.id${paidCondition}
    WHERE ${where}${predicate} AND ${manager ? 'mp.bonus_paid = 1' : `${amount} > 0`} AND bp.id IS NULL AND ${amount} > 0
    ORDER BY ${grouped?where+', ':''}mp.id`).all(...(manager?ids:[role,...ids]));
}
function splitPendingBonuses(role,rows,revenueForPoint){
  const held=[],pending=[];
  const {REFERRAL_REVENUE_THRESHOLD}=require('./referral-policy');
  for(const item of rows){
    if(role!=='manager'&&item.point_id&&revenueForPoint(item.point_id)<REFERRAL_REVENUE_THRESHOLD)
      held.push({...item,reason:'После возвратов выручка ниже 1 000 ₽'});
    else pending.push(item);
  }
  return {pending,held};
}
// Use the same bounded, request-local net-revenue lookup in both individual
// and bulk reports. Do not query each point separately or retain stale totals.
function loadReferralRevenue(db,role,rows){
  const revenue=new Map();
  if(role==='manager')return revenue;
  const {RECIPIENT_BATCH_SIZE,placeholders}=require('./payout-read-batches');
  const {NET_PAID_REVENUE_SQL}=require('./net-paid-revenue');
  const points=[...new Set(rows.map(row=>row.point_id).filter(Boolean))];
  for(let offset=0;offset<points.length;offset+=RECIPIENT_BATCH_SIZE){
    const batch=points.slice(offset,offset+RECIPIENT_BATCH_SIZE);
    const totals=db.prepare(`SELECT point_id,COALESCE(SUM(${NET_PAID_REVENUE_SQL}),0) AS revenue FROM orders
      WHERE status='paid' AND point_id IN (${placeholders(batch)}) GROUP BY point_id`).all(...batch);
    for(const row of totals)revenue.set(row.point_id,Number(row.revenue||0));
  }
  return revenue;
}
function getPendingBonusesBatch(db,role,ids){
  const {checkedRecipientIds}=require('./payout-read-batches');
  ids=checkedRecipientIds(ids);
  const grouped=new Map(ids.map(id=>[id,[]]));
  if(!ids.length)return grouped;
  const rows=pendingBonusRows(db,role,ids,true);
  for(const {recipient_id,...item} of rows)grouped.get(Number(recipient_id)).push(item);
  const revenue=loadReferralRevenue(db,role,rows);
  const result=new Map([...grouped].map(([id,items])=>[id,splitPendingBonuses(role,items,point=>revenue.get(point)||0).pending]));
  for(const {recipient_id,...item} of require('./manual-bonuses').pendingManualBonuses(db,role,ids))result.get(Number(recipient_id)).push(item);
  return result;
}
function pendingBonusDetails(db,role,recipientId){
  const rows=pendingBonusRows(db,role,[recipientId],false);
  const revenue=loadReferralRevenue(db,role,rows);
  const result=splitPendingBonuses(role,rows,point=>revenue.get(point)||0);
  result.pending.push(...require('./manual-bonuses').pendingManualBonuses(db,role,[recipientId]).map(({recipient_id,...item})=>item));
  return result;
}
function paidBonusStatement(db,role,details){
  const {manager,accruedAt,paidTable}=bonusColumns(role);
  const projection=details?'bp.*, '+accruedAt+' AS accrued_at':'bp.amount';
  const join=details?' LEFT JOIN manager_points mp ON mp.id = bp.manager_point_id':'';
  return db.prepare(`SELECT ${projection} FROM ${paidTable} bp${join}
    WHERE ${manager ? 'bp.manager_id = ?' : 'bp.role = ? AND bp.recipient_id = ?'} ORDER BY bp.paid_at, bp.id`);
}
function paidBonusArgs(role,id){return role==='manager'?[id]:[role,id];}
function getBonuses(db, role, recipientId) {
  const {pending,held}=pendingBonusDetails(db,role,recipientId);
  const paid=paidBonusStatement(db,role,true).all(...paidBonusArgs(role,recipientId));
  return {
    pending,
    held,
    paid: [...paid.map(b => ({ ...b, payout_id: b.id, already_paid: true })), ...require('./manual-bonuses').paidManualBonuses(db,role,recipientId)],
  };
}

// Lifetime earnings only need amounts, not the historical documents or
// accrued-at dates. Use the same eligibility filter as the detailed report.
function getLifetimeBonusTotal(db,role,recipientId){
  const {pending}=pendingBonusDetails(db,role,recipientId);
  let total=0;
  for(const row of pending)if(row.bonus_type!=='manual_bonus')total+=Number(row.amount||0);
  for(const row of paidBonusStatement(db,role,false).iterate(...paidBonusArgs(role,recipientId))){
    total+=Number(row.amount||0);
  }
  return total+require('./manual-bonuses').manualLifetime(db,role,recipientId);
}

function periodBonuses(db, role, id, start, end) {
  const all = getBonuses(db, role, id);
  const within = value => value && String(value).slice(0,10) >= start && String(value).slice(0,10) <= end;
  return {
    bonuses: [...all.pending, ...all.paid].filter(b => within(b.accrued_at)),
    bonus_payments: all.paid.filter(b => within(b.paid_at)),
    undated_bonuses: all.pending.filter(b => !b.accrued_at),
  };
}

function createReferralBonusPayout(db, role, managerPointId, recipientId, expectedAmount, admin, options = {}) {
  const { roleConfig, snapshotBonusPayout } = require('./payout-reports');
  const c = roleConfig(role);
  if (!['owner','partner'].includes(role)) throw Object.assign(new Error('Некорректная роль'), {statusCode:400});
  const field = role === 'owner' ? 'referred_owner' : 'referred_groomer';
  if(!options.inTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const point = db.prepare('SELECT * FROM manager_points WHERE id = ?').get(managerPointId);
    if (!point || point[field+'_id'] !== recipientId) throw Object.assign(new Error('Бонус получателя не найден'),{statusCode:404});
    const amount = Number(point[field+'_amount']);
    // Referral accrual is independent of the manager's launch bonus. The
    // referral id and amount are written only after the relevant threshold.
    if (!Number.isSafeInteger(amount) || amount <= 0) throw Object.assign(new Error('Бонус ещё не начислен'),{statusCode:409});
    if (point.point_id) {
      const { computeReferralRevenue, REFERRAL_REVENUE_THRESHOLD } = require('./referral-policy');
      if (computeReferralRevenue(db,point.point_id) < REFERRAL_REVENUE_THRESHOLD) {
        throw Object.assign(new Error('После возвратов оплаченная выручка точки ниже 1 000 ₽ — выплата временно недоступна'),{statusCode:409});
      }
    }
    if (amount !== expectedAmount) throw Object.assign(new Error('Сумма изменилась. Обновите данные перед подтверждением'),{statusCode:409});
    if (db.prepare('SELECT id FROM referral_bonus_payouts WHERE role = ? AND manager_point_id = ?').get(role,managerPointId)) throw Object.assign(new Error('Выплата уже зафиксирована'),{statusCode:409});
    const person = db.prepare(`SELECT id, full_name, ${c.code} AS code FROM ${c.table} WHERE id = ?`).get(recipientId);
    if (!person) throw Object.assign(new Error('Получатель не найден'),{statusCode:404});
    const info = db.prepare(`INSERT INTO referral_bonus_payouts
      (role,manager_point_id,recipient_id,recipient_name,recipient_code,point_id,point_name,amount,paid_by_admin_id,paid_by_admin_login,payout_method)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(role,managerPointId,recipientId,person.full_name,person.code,point.point_id,point.point_name,amount,admin.id||null,admin.login||null,require('./payout-methods').parseActualPayoutMethod(options.payout_method));
    const payout = db.prepare('SELECT * FROM referral_bonus_payouts WHERE id = ?').get(Number(info.lastInsertRowid));
    const report = snapshotBonusPayout(db,role,person,payout,admin.id,'referral_bonus',
      point.referral_bonus_accrued_at || point.bonus_accrued_at);
    if(!options.inTransaction) db.exec('COMMIT');
    return { payout, report };
  } catch(error) { try {if(!options.inTransaction) db.exec('ROLLBACK');} catch(_) {} throw error; }
}

module.exports = { initializeBonusLedger, getBonuses, getPendingBonusesBatch, getLifetimeBonusTotal, periodBonuses, createReferralBonusPayout };
