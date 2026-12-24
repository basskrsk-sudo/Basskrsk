// partner-payouts.js — расчёт невыплаченной комиссии и реестр выплат грумерам.
'use strict';

const db = require('./db');
const {netOrder,isPayable,planCommission,verifyPlan,recordOffsets}=require('./commission-refunds');
const { snapshotPayout } = require('./payout-reports');
const {parseActualPayoutMethod}=require('./payout-methods');
const {openLedger,assertNoOutstandingAdvance,consumeAdvance}=require('./partner-deposit-ledger');
const DEPOSIT_SETTLEMENT=Symbol('internal deposit settlement');
const {unpaidOrderQuery,readUnpaidSummary}=require('./payout-read-batches');

function getUnpaidOrders(partnerId) {
  return db.prepare(unpaidOrderQuery('partner')).all(partnerId).map(netOrder);
}

function getUnpaidSummary(partnerId) {
  const {amount,orders_count}=readUnpaidSummary(db,'partner',partnerId);
  return {amount,orders_count};
}

function payoutSelect(whereClause) {
  return `
    SELECT
      id, partner_id, partner_name, partner_code,
      manager_id, manager_name, amount, orders_count,
      paid_by_admin_id, paid_by_admin_login, paid_at, payout_method
    FROM partner_payouts
    ${whereClause}
    ORDER BY paid_at DESC, id DESC
    LIMIT ?
  `;
}

function listPartnerPayouts(partnerId, limit = 100) {
  return db.prepare(payoutSelect('WHERE partner_id = ?')).all(partnerId, limit);
}

function listManagerPartnerPayouts(managerId, limit = 100) {
  return db.prepare(payoutSelect('WHERE manager_id = ?')).all(managerId, limit);
}

function listAllPartnerPayouts(limit = 100) {
  return db.prepare(payoutSelect('')).all(limit);
}

function createPartnerPayout(partnerId, adminPayload, options = {}) {
  if(!options.inTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const settlement=options[DEPOSIT_SETTLEMENT];
    if(!settlement)assertNoOutstandingAdvance(db,'partner',partnerId);
    const partner = db.prepare(`
      SELECT
        p.id, p.point_id, p.full_name, p.partner_code, p.inn, pt.name AS point_name,
        pt.manager_id,
        m.full_name AS manager_name
      FROM partners p
      LEFT JOIN points pt ON pt.id = p.point_id
      LEFT JOIN managers m ON m.id = pt.manager_id
      WHERE p.id = ?
    `).get(partnerId);
    if (!partner) {
      const error = new Error('Партнёр не найден');
      error.code = 'PARTNER_NOT_FOUND';
      throw error;
    }

    const pending = getUnpaidOrders(partner.id).filter(isPayable);
    const orders = options.statementOrders ? require('./payout-statement-orders').selectStatementOrders(db,pending,options.statementOrders) : pending;
    const plan=verifyPlan(planCommission(db,'partner',partner.id,orders),options);
    const amount=plan.amount;
    if (!orders.length || amount <= 0) {
      const error = new Error('У партнёра нет невыплаченного вознаграждения');
      error.code = 'NOTHING_TO_PAY';
      throw error;
    }

    if(settlement){
      if(partner.point_id!==settlement.point||amount!==settlement.expectedAmount||plan.review.length)
        throw new Error('Сумма, точка или возвраты изменились. Обновите расчёт.');
      if(!Number.isSafeInteger(amount*100)||openLedger(db).balance(settlement.point,'partner',partner.id)<amount*100)
        throw new Error('Депозита недостаточно для полного зачёта.');
    }
    const payoutInfo = db.prepare(`
      INSERT INTO partner_payouts
        (partner_id, partner_name, partner_code, manager_id, manager_name,
         amount, orders_count, paid_by_admin_id, paid_by_admin_login,payout_method)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      partner.id,
      partner.full_name,
      partner.partner_code || null,
      partner.manager_id || null,
      partner.manager_name || null,
      amount,
      orders.length,
      adminPayload.id || null,
      adminPayload.login || null,
      settlement?'deposit':parseActualPayoutMethod(options.payout_method)
    );
    const payoutId = Number(payoutInfo.lastInsertRowid);
    const insertItem = db.prepare(`
      INSERT INTO partner_payout_items
        (payout_id, order_id, order_code, commission_amount)
      VALUES (?, ?, ?, ?)
    `);
    orders.forEach((order) => {
      insertItem.run(payoutId, order.id, order.order_code, order.commission_amount);
    });
    recordOffsets(db,'partner',partner.id,payoutId,plan);
    if(settlement)consumeAdvance(db,{point:settlement.point,role:'partner',recipient:partner.id,kopecks:amount*100,actor:Number(adminPayload.id),payoutId});
    const payout = db.prepare(payoutSelect('WHERE id = ?')).get(payoutId, 1);
    const report = snapshotPayout(db, 'partner', { ...partner, code: partner.partner_code }, orders, payout, adminPayload.id,plan.adjustments);
    if(!options.inTransaction) db.exec('COMMIT');
    return { ...payout, report_id: report.id };
  } catch (error) {
    try { if(!options.inTransaction) db.exec('ROLLBACK'); } catch (_) { /* сохраняем исходную ошибку */ }
    throw error;
  }
}

// Only callable by trusted server code; no transfer is initiated.
function settlePartnerDeposit(partnerId,adminPayload,point,token){
  if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))throw new Error('Invalid settlement token');
  db.exec('BEGIN IMMEDIATE');
  try{
    const admin=db.prepare("SELECT id,login FROM admins WHERE id=? AND active=1 AND role='super'").get(adminPayload.id);
    if(!admin)throw new Error('Требуется суперадминистратор');
    const plan=require('./deposit-settlement-plan').buildSettlementPlan(db,'partner',partnerId,point);
    if(!plan.token||plan.token!==token)throw new Error('Расчёт изменился. Получите новый расчёт.');
    const payout=applyPartnerDepositPlan(partnerId,admin,point,plan);
    db.exec('COMMIT');
    return payout;
  }catch(error){try{db.exec('ROLLBACK')}catch(_){}throw error;}
}
// Internal only: caller has locked and verified the complete person plan.
function applyPartnerDepositPlan(partnerId,admin,point,plan){
  return createPartnerPayout(partnerId,admin,{inTransaction:true,[DEPOSIT_SETTLEMENT]:{point,expectedAmount:plan.amount},statementOrders:plan.orders,statementAdjustments:plan.adjustments});
}
module.exports = {
  applyPartnerDepositPlan,
  settlePartnerDeposit,
  createPartnerPayout,
  getUnpaidOrders,
  getUnpaidSummary,
  listAllPartnerPayouts,
  listManagerPartnerPayouts,
  listPartnerPayouts,
};
