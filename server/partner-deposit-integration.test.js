'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-deposit-'));
const db=require('./db');
const {openLedger}=require('./partner-deposit-ledger');
const partner=require('./partner-payouts'),owner=require('./owner-payouts');
const {cancelPayout}=require('./payout-cancellations');
const {corrections}=require('./commission-refunds');
const {preview}=require('./deposit-settlement-plan');
const {parseActualPayoutMethod,parsePayoutMethod}=require('./payout-methods');
const admin={id:Number(db.prepare('INSERT INTO admins(login,password_hash,role,active) VALUES(?,?,?,1)').run('dep-super','hash','super').lastInsertRowid)};
const point='deposit-salon';
db.prepare('INSERT INTO points(id,name,addr,icon) VALUES(?,?,?,?)').run(point,'Salon','Address','X');
const partnerId=Number(db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)').run('DEP-G','dep-g','hash','Groomer','79990000001',point,'Salon',.2).lastInsertRowid);
const ownerId=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)').run('dep-o','hash','Owner','79990000002',point,.05).lastInsertRowid);
const ledger=openLedger(db);
const sale=(code,total)=>Number(db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES(?,?,?,?,?,?,?,?,?,'paid',?)").run(code,'Client','79990000003','Salon',point,partnerId,total,total,'sbp',.2).lastInsertRowid);
test('deposit is an internal settlement method, not an ordinary payout method',()=>{
 assert.throws(()=>parsePayoutMethod('deposit'));
 assert.throws(()=>parseActualPayoutMethod('deposit'));
});
test('both payout writers atomically consume advances, prevent duplicate payments and account for returns',()=>{
 const first=sale('DEP-FIRST',1000);
 ledger.setEnabled(point,true);
 for(const [role,id,pay,settle,summary,amount] of [
  ['partner',partnerId,partner.createPartnerPayout,partner.settlePartnerDeposit,partner.getUnpaidSummary,200],
  ['owner',ownerId,owner.createOwnerPayout,owner.settleOwnerDeposit,owner.getOwnerUnpaidSummary,50]
 ]){
  ledger.recordAdvance({operationId:'advance:'+role,point,role,recipient:id,kopecks:amount*200,actor:admin.id});
  assert.throws(()=>pay(id,admin),{code:'DEPOSIT_SETTLEMENT_REQUIRED'});
  const quote=preview(db,role,id,point);
  assert.equal(quote.amount,amount);
  assert.throws(()=>settle(id,admin,point,'0'.repeat(64)),/изменился/);
  assert.throws(()=>settle(id,{id:999999},point,quote.token),/суперадминистратор/);
  assert.equal(ledger.balance(point,role,id),amount*200);
  assert.equal(summary(id).amount,amount);
  const p=settle(id,admin,point,quote.token);
  assert.equal(p.payout_method,'deposit');
  assert.equal(ledger.balance(point,role,id),amount*100);
  assert.equal(summary(id).amount,0);
  assert.throws(()=>settle(id,admin,point,quote.token),/изменился/);
  const report=JSON.parse(db.prepare('SELECT snapshot_json FROM payout_reports WHERE id=?').get(p.report_id).snapshot_json);
  assert.equal(report.payout_method,'deposit');
  assert.throws(()=>cancelPayout(db,{role,payout_id:p.id,expected_amount:amount,reason:'Wrong settlement',confirm_not_transferred:true},admin.id),/зачёт депозита/i);
 }
 db.prepare("UPDATE orders SET refund_status='refunded',refunded_amount=400 WHERE id=?").run(first);
 sale('DEP-NEXT',1000);
 for(const [role,id,settle,amount,loss] of [['partner',partnerId,partner.settlePartnerDeposit,120,80],['owner',ownerId,owner.settleOwnerDeposit,30,20]]){
  assert.equal(corrections(db,role,id).due[0].amount,loss);
  const before=ledger.balance(point,role,id);
  const quote=preview(db,role,id,point);assert.equal(quote.amount,amount);
  const payout=settle(id,admin,point,quote.token);
  assert.equal(payout.amount,amount);
  assert.equal(ledger.balance(point,role,id),before-amount*100);
  assert.equal(corrections(db,role,id).due.length,0);
 }
});
test('partial settlement closes only complete orders and old confirmation cannot claim new orders',()=>{
 const first=sale('DEP-PARTIAL-A',100),second=sale('DEP-PARTIAL-B',1000);
 // Prior test leaves 80 ₽ on the groomer's deposit: covers first only.
 const q=preview(db,'partner',partnerId,point);
 assert.equal(q.amount,20);
 assert.equal(q.remaining_due,200);
 const payout=partner.settlePartnerDeposit(partnerId,admin,point,q.token);
 assert.equal(payout.orders_count,1);
 assert.equal(db.prepare('SELECT order_id FROM partner_payout_items WHERE payout_id=?').get(payout.id).order_id,first);
 assert.equal(db.prepare('SELECT 1 FROM partner_payout_items WHERE order_id=?').get(second),undefined);
 assert.throws(()=>partner.settlePartnerDeposit(partnerId,admin,point,q.token),/изменился/);
 const before=ledger.balance(point,'partner',partnerId);
 const body={role:'partner',payout_id:payout.id,expected_amount:payout.amount,reason:'Test reversal',confirm_not_transferred:true};
 cancelPayout(db,body,admin.id,{depositReversal:true});
 assert.equal(ledger.balance(point,'partner',partnerId),before+payout.amount*100);
 assert.equal(db.prepare('SELECT 1 FROM partner_payout_items WHERE order_id=?').get(first),undefined);
 assert.throws(()=>cancelPayout(db,body,admin.id,{depositReversal:true}));
 assert.throws(()=>partner.settlePartnerDeposit(partnerId,admin,point,q.token),/изменился/);
});
test('confirmed return of an unused advance works with mode off and unlocks normal payments',()=>{
 const api=require('./max-deposit-api').execute;
 const before=ledger.balance(point,'partner',partnerId);
 ledger.setEnabled(point,false);
 const body={action:'repayment',point,role:'partner',recipient:partnerId,kopecks:before,transfer_id:'refund-advance-1',confirmed:true};
 assert.throws(()=>api(db,{...body,confirmed:false},admin.id),{statusCode:400});
 assert.throws(()=>api(db,{...body,kopecks:before+1},admin.id),/exceeds/);
 assert.equal(api(db,body,admin.id).inserted,true);
 assert.equal(api(db,body,admin.id).inserted,false);
 assert.equal(ledger.balance(point,'partner',partnerId),0);
 assert.equal(partner.createPartnerPayout(partnerId,admin).amount,220);
});
test.after(()=>{db.close();fs.rmSync(process.env.DATA_DIR,{recursive:true,force:true});});
