// owner-payouts.js — расчёт невыплаченной комиссии и реестр выплат
// владельцам салонов. Механика совпадает с выплатами грумерам: оплаченный
// заказ попадает ровно в одну выплату.
'use strict';

const db = require('./db');
const {netOrder,isPayable,planCommission,verifyPlan,recordOffsets}=require('./commission-refunds');
const { snapshotPayout } = require('./payout-reports');
const {parseActualPayoutMethod}=require('./payout-methods');
const {openLedger,assertNoOutstandingAdvance,consumeAdvance}=require('./partner-deposit-ledger');
const DEPOSIT_SETTLEMENT=Symbol('internal deposit settlement');
const {unpaidOrderQuery,readUnpaidSummary}=require('./payout-read-batches');

function getOwnerUnpaidOrders(ownerId) {
  return db.prepare(unpaidOrderQuery('owner')).all(ownerId).map(netOrder);
}

function getOwnerUnpaidSummary(ownerId) {
  const {amount,orders_count}=readUnpaidSummary(db,'owner',ownerId);
  return {amount,orders_count};
}

function payoutSelect(whereClause) {
  return `
    SELECT
      id, owner_id, owner_name, owner_code, point_id, point_name,
      amount, orders_count, paid_by_admin_id, paid_by_admin_login, paid_at, payout_method
    FROM owner_payouts
    ${whereClause}
    ORDER BY paid_at DESC, id DESC
    LIMIT ?
  `;
}

function listOwnerPayouts(ownerId, limit = 100) {
  return db.prepare(payoutSelect('WHERE owner_id = ?')).all(ownerId, limit);
}

function listAllOwnerPayouts(limit = 100) {
  return db.prepare(payoutSelect('')).all(limit);
}

function createOwnerPayout(ownerId, adminPayload, options = {}) {
  if(!options.inTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const settlement=options[DEPOSIT_SETTLEMENT];
    if(!settlement)assertNoOutstandingAdvance(db,'owner',ownerId);
    const owner = db.prepare(`
      SELECT so.id, so.full_name, so.owner_code, so.point_id, p.name AS point_name
      FROM salon_owners so
      LEFT JOIN points p ON p.id = so.point_id
      WHERE so.id = ?
    `).get(ownerId);
    if (!owner) {
      const error = new Error('Владелец салона не найден');
      error.code = 'OWNER_NOT_FOUND';
      throw error;
    }

    const pending = getOwnerUnpaidOrders(owner.id).filter(isPayable);
    const orders = options.statementOrders ? require('./payout-statement-orders').selectStatementOrders(db,pending,options.statementOrders) : pending;
    const plan=verifyPlan(planCommission(db,'owner',owner.id,orders),options);
    const amount=plan.amount;
    if (!orders.length || amount <= 0) {
      const error = new Error('У владельца сейчас нет невыплаченного вознаграждения');
      error.code = 'NOTHING_TO_PAY';
      throw error;
    }

    if(settlement){
      if(owner.point_id!==settlement.point||amount!==settlement.expectedAmount||plan.review.length)
        throw new Error('Сумма, точка или возвраты изменились. Обновите расчёт.');
      if(!Number.isSafeInteger(amount*100)||openLedger(db).balance(settlement.point,'owner',owner.id)<amount*100)
        throw new Error('Депозита недостаточно для полного зачёта.');
    }
    const payoutInfo = db.prepare(`
      INSERT INTO owner_payouts
        (owner_id, owner_name, owner_code, point_id, point_name,
         amount, orders_count, paid_by_admin_id, paid_by_admin_login,payout_method)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      owner.id,
      owner.full_name,
      owner.owner_code || null,
      owner.point_id || null,
      owner.point_name || null,
      amount,
      orders.length,
      adminPayload.id || null,
      adminPayload.login || null,
      settlement?'deposit':parseActualPayoutMethod(options.payout_method)
    );
    const payoutId = Number(payoutInfo.lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO owner_payout_items
        (payout_id, order_id, order_code, commission_amount)
      VALUES (?, ?, ?, ?)
    `);
    orders.forEach((order) => {
      insertItem.run(payoutId, order.id, order.order_code, order.commission_amount);
    });
    recordOffsets(db,'owner',owner.id,payoutId,plan);
    if(settlement)consumeAdvance(db,{point:settlement.point,role:'owner',recipient:owner.id,kopecks:amount*100,actor:Number(adminPayload.id),payoutId});
    const payout = db.prepare(payoutSelect('WHERE id = ?')).get(payoutId, 1);
    const report = snapshotPayout(db, 'owner', { ...owner, code: owner.owner_code }, orders, payout, adminPayload.id,plan.adjustments);
    if(!options.inTransaction) db.exec('COMMIT');
    return { ...payout, report_id: report.id };
  } catch (error) {
    try { if(!options.inTransaction) db.exec('ROLLBACK'); } catch (_) { /* сохраняем исходную ошибку */ }
    throw error;
  }
}

// Only callable by trusted server code; no transfer is initiated.
function settleOwnerDeposit(ownerId,adminPayload,point,token){
  if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))throw new Error('Invalid settlement token');
  db.exec('BEGIN IMMEDIATE');
  try{
    const admin=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(adminPayload.id);
    if(!admin)throw new Error('Требуется суперадминистратор');
    const plan=require('./deposit-settlement-plan').buildSettlementPlan(db,'owner',ownerId,point);
    if(!plan.token||plan.token!==token)throw new Error('Расчёт изменился. Получите новый расчёт.');
    const payout=applyOwnerDepositPlan(ownerId,admin,point,plan);
    db.exec('COMMIT');
    return payout;
  }catch(error){try{db.exec('ROLLBACK')}catch(_){}throw error;}
}
// Internal only: caller has locked and verified the complete person plan.
function applyOwnerDepositPlan(ownerId,admin,point,plan){
  return createOwnerPayout(ownerId,admin,{inTransaction:true,[DEPOSIT_SETTLEMENT]:{point,expectedAmount:plan.amount},statementOrders:plan.orders,statementAdjustments:plan.adjustments});
}
module.exports = {
  applyOwnerDepositPlan,
  settleOwnerDeposit,
  createOwnerPayout,
  getOwnerUnpaidOrders,
  getOwnerUnpaidSummary,
  listAllOwnerPayouts,
  listOwnerPayouts,
};
