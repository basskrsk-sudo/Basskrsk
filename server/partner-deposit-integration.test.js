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
test('one advance covers both explicitly linked roles without duplicate cash payments',()=>{
 const api=require('./max-deposit-api').execute;
 const p='deposit-shared';
 db.prepare('INSERT INTO points(id,name,addr,icon) VALUES(?,?,?,?)').run(p,'Shared','Address','X');
 const g=Number(db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)').run('DEP-SHARED','dep-shared-g','hash','Same Person','79990000006',p,'Shared',.2).lastInsertRowid);
 const o=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)').run('dep-shared-o','hash','Same Person','79990000006',p,.05).lastInsertRowid);
 const other=Number(db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)').run('DEP-OTHER','dep-other','hash','Same Person','79990000007',p,'Shared',.2).lastInsertRowid);
 ledger.setEnabled(p,true);
 const credit={action:'credit',point:p,role:'partner',recipient:g,kopecks:300000,transfer_id:'shared-3000',confirmed:true};
 api(db,credit,admin.id);
 assert.equal(ledger.balance(p,'owner',o),0,'never link by name alone');
 assert.equal(api(db,{action:'link_person',point:p,partner_id:g,owner_id:o,confirmed:true},admin.id).linked,true);
 assert.equal(api(db,{action:'link_person',point:p,partner_id:g,owner_id:o,confirmed:true},admin.id).linked,false);
 assert.throws(()=>api(db,{action:'link_person',point:p,partner_id:other,owner_id:o,confirmed:true},admin.id));
 assert.equal(ledger.balance(p,'owner',o),300000);
 assert.equal(ledger.balance(p,'partner',other),0);
 assert.equal(api(db,credit,admin.id).inserted,false);
 db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('SHARED-SALE','Client','79990000003','Shared',?,?,1000,1000,'sbp','paid',.2)").run(p,g);
 assert.throws(()=>owner.createOwnerPayout(o,admin),{code:'DEPOSIT_SETTLEMENT_REQUIRED'});
 assert.throws(()=>partner.createPartnerPayout(g,admin),{code:'DEPOSIT_SETTLEMENT_REQUIRED'});
 const overview=api(db,{action:'overview',point:p},admin.id);
 assert.equal(overview.people.length,2);
 assert.equal(overview.people.find(x=>x.linked).balance_kopecks,300000);
 const req={point:p,role:'partner',recipient:g};
 const quote=api(db,{action:'person_preview',...req},admin.id);
 assert.equal(quote.amount,250);assert.equal(quote.remaining_kopecks,275000);
 const result=api(db,{action:'person_settle',...req,token:quote.token,confirmed:true},admin.id);
 assert.equal(result.payouts.length,2);
 assert.equal(ledger.balance(p,'owner',o),275000);
 assert.equal(ledger.balance(p,'partner',g),275000);
 assert.throws(()=>api(db,{action:'person_settle',...req,token:quote.token,confirmed:true},admin.id),/изменился/);
 const op=result.payouts.find(x=>x.role==='owner');
 api(db,{action:'reverse',point:p,role:'owner',recipient:o,payout_id:op.id,expected_amount:50,reason:'Test shared reversal',confirmed:true},admin.id);
 assert.equal(ledger.balance(p,'partner',g),280000);
 const auto=require('./automatic-deposit-settlement').onPaid;
 const id=Number(db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES('SHARED-AUTO','Client','79990000003','Shared',?,?,1000,1000,'sbp','paid',.2)").run(p,g).lastInsertRowid);
 const order=db.prepare('SELECT * FROM orders WHERE id=?').get(id);
 assert.equal(auto(db,order).status,'off');
 api(db,{action:'auto_mode',point:p,enabled:true,confirmed:true},admin.id);
 assert.deepEqual(auto(db,order),{status:'settled',amount:250});
 assert.equal(ledger.balance(p,'owner',o),255000);
 assert.equal(auto(db,order).status,'duplicate');
 assert.equal(ledger.balance(p,'partner',g),255000);
 // The earlier manually reversed owner claim is not re-settled automatically.
 assert.equal(owner.getOwnerUnpaidSummary(o).amount,50);
 api(db,{action:'mode',point:p,enabled:false},admin.id);
 assert.equal(auto(db,order).status,'off');
});
test('durable auto-deposit jobs are atomic, idempotent and never replay changed conditions',()=>{
 const q=require('./automatic-deposit-queue'),api=require('./max-deposit-api').execute;
 const {withImmediateTransaction}=require('./reservations');
 q.initialize(db);
 const p='deposit-recovery';
 db.prepare('INSERT INTO points(id,name,addr,icon) VALUES(?,?,?,?)').run(p,'Recovery','Address','X');
 const g=Number(db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES(?,?,?,?,?,?,?,?)').run('DEP-REC','dep-rec-g','hash','Groomer','79990000008',p,'Recovery',.2).lastInsertRowid);
 const o=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES(?,?,?,?,?,?)').run('dep-rec-o','hash','Owner','79990000008',p,.05).lastInsertRowid);
 ledger.setEnabled(p,true);ledger.linkPerson(p,g,o,admin.id);
 ledger.recordAdvance({operationId:'advance:recovery',point:p,role:'partner',recipient:g,kopecks:300000,actor:admin.id});
 api(db,{action:'auto_mode',point:p,enabled:true,confirmed:true},admin.id);
 const insert=code=>{const id=Number(db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,total,payment_method,status,commission_rate) VALUES(?,?,?,?,?,?,?,?,?,'paid',?)").run(code,'Client','79990000009','Recovery',p,g,1000,1000,'sbp',.2).lastInsertRowid);return db.prepare('SELECT * FROM orders WHERE id=?').get(id);};
 assert.throws(()=>withImmediateTransaction(()=>{assert.equal(q.enqueue(db,insert('REC-ROLLBACK')),true);throw Error('rollback');}),/rollback/);
 assert.equal(q.summary(db,p).pending,0);assert.equal(db.prepare("SELECT 1 FROM orders WHERE order_code='REC-ROLLBACK'").get(),undefined);
 const first=withImmediateTransaction(()=>{const row=insert('REC-FIRST');assert.equal(q.enqueue(db,row),true);assert.equal(q.enqueue(db,row),false);return row;});
 assert.equal(q.summary(db,p).pending,1);assert.equal(ledger.balance(p,'partner',g),300000);
 assert.equal(q.acknowledge(db,p,first.id,admin.id),false);
 assert.deepEqual(q.processOne(db),{status:'settled',amount:250});
 assert.equal(ledger.balance(p,'owner',o),275000);assert.equal(q.summary(db,p).pending,0);
 assert.equal(q.processOne(db).status,'idle');
 assert.equal(db.prepare('SELECT amount FROM partner_deposit_auto_orders WHERE order_id=?').get(first.id).amount,250);
 const second=withImmediateTransaction(()=>{const row=insert('REC-CHANGED');assert.equal(q.enqueue(db,row),true);return row;});
 ledger.recordAdvance({operationId:'advance:recovery-new',point:p,role:'partner',recipient:g,kopecks:10000,actor:admin.id});
 assert.deepEqual(q.processOne(db),{status:'review',reason:'context_changed'});
 assert.equal(ledger.balance(p,'owner',o),285000);
 assert.equal(db.prepare('SELECT 1 FROM partner_payout_items WHERE order_id=?').get(second.id),undefined);
 assert.equal(api(db,{action:'overview',point:p},admin.id).auto_recovery.review,1);
 assert.throws(()=>api(db,{action:'auto_review_ack',point:p,order_id:second.id,confirmed:false},admin.id));
 assert.equal(api(db,{action:'auto_review_ack',point:p,order_id:second.id,confirmed:true},admin.id).ok,true);
 assert.equal(q.summary(db,p).review,0);
 assert.equal(db.prepare('SELECT reviewed_by FROM partner_deposit_auto_jobs WHERE order_id=?').get(second.id).reviewed_by,admin.id);
 const third=withImmediateTransaction(()=>{const row=insert('REC-FAILURE');assert.equal(q.enqueue(db,row),true);return row;});
 db.exec("CREATE TEMP TRIGGER fail_auto_owner BEFORE INSERT ON owner_payouts WHEN NEW.owner_id="+o+" BEGIN SELECT RAISE(ABORT,'test second-role failure'); END");
 try{
  assert.deepEqual(q.processOne(db),{status:'review',reason:'settlement_review'});
  assert.equal(ledger.balance(p,'partner',g),285000);
  assert.equal(db.prepare('SELECT 1 FROM partner_payout_items WHERE order_id=?').get(third.id),undefined);
  assert.equal(db.prepare('SELECT 1 FROM owner_payout_items WHERE order_id=?').get(third.id),undefined);
 }finally{db.exec('DROP TRIGGER fail_auto_owner');}
 api(db,{action:'auto_mode',point:p,enabled:false,confirmed:true},admin.id);
 const off=withImmediateTransaction(()=>{const row=insert('REC-OFF');assert.equal(q.enqueue(db,row),false);return row;});
 api(db,{action:'auto_mode',point:p,enabled:true,confirmed:true},admin.id);
 assert.equal(q.processOne(db).status,'idle');
 assert.equal(db.prepare('SELECT 1 FROM partner_deposit_auto_jobs WHERE order_id=?').get(off.id),undefined);
});
test('deposit recovery worker has no idle poll, bounded retries and clean shutdown',()=>{
 const {createWorker}=require('./automatic-deposit-queue');let calls=0,errors=0,mode='idle';
 const timers=new Map();let seq=0;
 const w=createWorker({run:()=>{calls++;if(mode==='error')throw Error('locked');return {status:mode};},
  setTimer:(fn,delay)=>{const id=++seq;timers.set(id,{fn,delay});return id;},clearTimer:id=>timers.delete(id),onError:()=>errors++});
 const tick=()=>{const [id,t]=timers.entries().next().value;timers.delete(id);t.fn();return t.delay;};
 w.start();assert.equal(tick(),0);assert.equal(timers.size,0);
 w.wake();w.wake();assert.equal(timers.size,1);mode='settled';tick();assert.equal(timers.size,1);mode='idle';assert.equal(tick(),100);assert.equal(timers.size,0);
 mode='error';w.wake();assert.equal(tick(),0);for(let i=0;i<4;i++)assert.equal(tick(),30000);
 assert.equal(errors,5);assert.equal(timers.size,0);w.wake();assert.equal(timers.size,1);w.stop();assert.equal(timers.size,0);w.wake();assert.equal(timers.size,0);
});
test.after(()=>{db.close();fs.rmSync(process.env.DATA_DIR,{recursive:true,force:true});});
