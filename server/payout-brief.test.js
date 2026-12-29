'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');

const temp=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-payout-brief-'));
process.env.DATA_DIR=temp;
const db=require('./db');
const {
  collectPayoutBrief,buildPayoutBriefCsv,formatPayoutBriefMessage,formatRecipientPayoutMessage,
  sameRecipient,normalizePhone,
}=require('./payout-brief');

db.prepare("INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES (?,?,?,?,?)")
  .run('M-1','manager1','hash','Иванов Иван','+7 999 111-22-33');
const managerId=db.prepare("SELECT id FROM managers WHERE mgr_code='M-1'").get().id;
db.prepare("INSERT INTO points(id,name,addr,icon,manager_id) VALUES (?,?,?,?,?)")
  .run('salon-a','БаркЛай','Улица, 1','🐾',managerId);
db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES (?,?,?,?,?,?,?,?)")
  .run('G-1','groomer1','hash','Иван Иванов','8 (999) 111-22-33','salon-a','БаркЛай',0.2);
db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,commission_rate) VALUES (?,?,?,?,?,?,?,?)")
  .run('G-2','groomer2','hash','Иван Иванов','+7 900 000-00-01','salon-a','БаркЛай',0.2);
const groomer1=db.prepare("SELECT id FROM partners WHERE partner_code='G-1'").get().id;
const groomer2=db.prepare("SELECT id FROM partners WHERE partner_code='G-2'").get().id;
db.prepare("INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id,commission_rate) VALUES (?,?,?,?,?,?)")
  .run('owner1','hash','Петрова Анна','+7 911 111-22-33','salon-a',0.05);
db.prepare("INSERT INTO manager_points(manager_id,point_id,point_name,point_type,commission_rate,bonus_paid,bonus_manager_amount,bonus_accrued_at) VALUES (?,?,?,?,?,?,?,?)")
  .run(managerId,'salon-a','БаркЛай','Грумминг',0.07,1,1000,'2026-10-20 10:00:00');

function insertOrder(code,partnerId,amount,status,refundAmount=0){
  const info=db.prepare(
    "INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,"+
    "subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount)"+
    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(code,'Покупатель','79990000000','БаркЛай','salon-a',partnerId,
      amount,amount,'sbp',status,0.2,refundAmount?'partial':'none',refundAmount);
  return Number(info.lastInsertRowid);
}
const order1=insertOrder('ORDER-A',groomer1,1000,'paid');
const order2=insertOrder('ORDER-PARTIAL',groomer1,500,'paid',100);
const order3=insertOrder('ORDER-OTHER',groomer2,500,'paid');
insertOrder('ORDER-PENDING',groomer1,250,'pending');
// Historical line items and dates must be reproduced from orders, not current catalog.
db.prepare('UPDATE orders SET created_at=? WHERE id=?').run('2026-10-23 07:20:00',order1);
db.prepare('UPDATE orders SET created_at=? WHERE id=?').run('2026-10-24 08:15:00',order2);
db.prepare('UPDATE orders SET created_at=? WHERE id=?').run('2026-10-24 09:30:00',order3);
const addItem=db.prepare('INSERT INTO order_items(order_id,name,weight,price,qty) VALUES (?,?,?,?,?)');
addItem.run(order1,'Бычий корень','50 г',500,2);
addItem.run(order2,'Кроличья лапка','1 шт.',500,1);
addItem.run(order3,'Лёгкое говяжье','50 г',250,2);
const snapshotBefore=db.prepare("SELECT COUNT(*) AS n FROM partner_payouts").get().n;
const report=collectPayoutBrief(new Date('2026-10-25T13:00:00Z'));

test('read-only MAX worker returns the exact existing point report for both periods',async()=>{
  const {readMaxPayoutPage}=require('./max-payout-reader.cjs');
  const {formatPage}=require('./max-payout-report');
  const now=new Date('2026-10-25T13:00:00Z');
  const ledgerBefore=db.prepare('SELECT COUNT(*) AS n FROM partner_payouts').get().n;
  for(const monthly of [true,false]){
    const expected=formatPage(collectPayoutBrief(now,{monthly}),monthly?'payouts':'debts',1);
    const actual=await readMaxPayoutPage(db.DB_PATH,now,{monthly,page:1});
    assert.deepEqual(actual,{status:'ok',text:expected});
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM partner_payouts').get().n,ledgerBefore);
});

test('same person groomer+manager receives one statement and other same-name groomer stays separate',()=>{
  assert.equal(report.people.length,3);
  const dual=report.people.find(p=>p.roles.includes('partner')&&p.roles.includes('manager'));
  assert.ok(dual);
  assert.deepEqual(new Set(dual.roles),new Set(['partner','manager']));
  assert.equal(dual.statements.length,2);
  assert.equal(dual.commission,413);
  assert.equal(dual.bonus,1000);
  assert.equal(dual.total,1413);
  assert.equal(report.people.filter(p=>p.name.includes('Иван')).length,2);
  assert.ok(report.identities_to_verify.includes('Иван Иванов'));
});
test('outstanding bonuses, refunds and other recipient roles use existing ledgers',()=>{
  assert.equal(report.total,1608);
  assert.equal(report.commission,608);
  assert.equal(report.bonus,1000);
  assert.equal(report.role_totals.partner,380);
  assert.equal(report.role_totals.manager,1133);
  assert.equal(report.role_totals.owner,95);
  assert.equal(report.held_orders,0,'partial refund is automatically recalculated');
  const owner=report.people.find(p=>p.roles.includes('owner'));
  assert.equal(owner.total,95);
  assert.equal(report.people.find(p=>p.statements.some(s=>s.account_id===groomer2&&s.role==='partner')).total,100);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM partner_payouts").get().n,snapshotBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM manager_commission_payouts").get().n,0);
});
test('CSV and text both include one combined personal section and explicit role breakdown',()=>{
  const csv=buildPayoutBriefCsv(report);
  const text=formatPayoutBriefMessage(report);
  assert.ok(csv.startsWith('\uFEFF'));
  assert.match(csv,/ИТОГО/);
  assert.match(csv,/Менеджер/);
  assert.match(csv,/Грумер/);
  assert.match(text,/Получатели по способам:/);
  assert.match(text,/• Иван Иванов — .*Грумер \+ Менеджер/);
  const dual=report.people.find(p=>p.roles.includes('partner')&&p.roles.includes('manager'));
  assert.ok(dual);
  const combined=formatRecipientPayoutMessage(dual,report.generated_at);
  assert.match(combined,/Грумер \+ Менеджер/);
  assert.match(combined,/Бонусы/);
  assert.match(combined,/ИТОГО к выплате/);
});
test('each recipient gets a standalone itemized sales report with a precise period',()=>{
  const dual=report.people.find(p=>p.roles.includes('partner')&&p.roles.includes('manager'));
  assert.ok(dual);
  // The statement includes both orders and the bonus accrued on 20 October.
  assert.equal(dual.period.label,'20.10.2026 — 24.10.2026');
  const message=formatRecipientPayoutMessage(dual,report.generated_at).replace(/\u00a0|\u202f/g,' ');
  assert.match(message,/Период расчётов: 20\.10\.2026 — 24\.10\.2026/);
  assert.match(message,/Бычий корень/);
  assert.match(message,/Стоимость продажи|Продажа: 1 000 ₽/);
  assert.match(message,/20% \(Грумер\)/);
  assert.match(message,/7% \(Менеджер\)/);
  assert.match(message,/Вознаграждение: 200 ₽/);
  const csv=buildPayoutBriefCsv(report);
  assert.match(csv,/Дата заказа\/продажи \(Красноярск\)/);
  assert.match(csv,/Наименования товаров/);
  assert.match(csv,/ORDER-A/);
  assert.match(csv,/23\.10\.2026/);
  assert.match(csv,/Бычий корень/);
  assert.match(csv,/ORDER-PARTIAL/,'partial refund included with reduced commission');
  assert.match(message,/Иван Иванов/);
  const cutoff='2026-11-24T18:30:00.000Z'; // Nov 25 in Krasnoyarsk, still Nov 24 UTC.
  const cutoffText=formatRecipientPayoutMessage(dual,cutoff);
  assert.match(cutoffText,/Срез начислений: 25\.11\.2026,?\s+01:30 \(Красноярск\)/);
  assert.match(cutoffText,/Период расчётов: 20\.10\.2026 — 24\.10\.2026/);
  assert.doesNotMatch(message,/Петрова Анна/,'must not include other recipient');
});

test('identity matching uses confirmed contact, not name alone',()=>{
  assert.equal(normalizePhone('8 (999) 111-22-33'),'9991112233');
  assert.equal(normalizePhone('+7 999 111-22-33'),'9991112233');
  assert.equal(sameRecipient({full_name:'Иван Иванов',phone:'79991112233'},
    {full_name:'Иван Иванов',phone:'79000000001'}),false);
  assert.equal(sameRecipient({full_name:'Иван Иванов',phone:'79991112233'},
    {full_name:'Петрова Анна',phone:'79000000001',telegram_chat_id:'1234567890'}),false);
});
test.after(()=>{
  try{db.close();}catch(_){}
  fs.rmSync(temp,{recursive:true,force:true});
});

test('personal collection preserves amounts and merged roles without including other payees',()=>{
 for(const person of report.people){
  const selected=collectPayoutBrief(new Date(report.generated_at),{recipientKey:person.selection_key});
  assert.equal(selected.people.length,1);
  assert.deepEqual({...selected.people[0],index:person.index},person);
 }
 assert.deepEqual(collectPayoutBrief(new Date(report.generated_at),{recipientKey:'0000000000000000'}).people,[]);
});

test('full returns are absent from groomer and owner remuneration reports; partial returns and actual corrections remain',()=>{
 const code='ORDER-FULL-REFUND-HIDDEN',legacy='ORDER-LEGACY-REFUND-HIDDEN';
 const id=insertOrder(code,groomer2,777,'paid',777);
 const legacyId=insertOrder(legacy,groomer2,888,'paid');
 db.prepare("UPDATE orders SET refund_status='refunded',created_at='2026-10-24 10:00:00' WHERE id IN (?,?)").run(id,legacyId);
 db.prepare('INSERT INTO order_items(order_id,name,weight,price,qty) VALUES (?,?,?,?,?)').run(id,'ПОЛНОСТЬЮВОЗВРАЩЕННЫЙТОВАР','',777,1);
 const fresh=collectPayoutBrief(new Date(report.generated_at));
 assert.equal(fresh.total,report.total);
 const owner=fresh.people.find(p=>p.roles.includes('owner'));
 const groomer=fresh.people.find(p=>p.statements.some(s=>s.account_id===groomer2&&s.role==='partner'));
 const manager=fresh.people.find(p=>p.roles.includes('manager'));
 assert.ok(manager.statements.find(s=>s.role==='manager').refund_orders.some(o=>o.order_code===code));
 for(const person of [owner,groomer]){
   const r={...fresh,people:[person]};
   const text=formatRecipientPayoutMessage(person,fresh.generated_at);
   const csv=buildPayoutBriefCsv(r);
   for(const out of [text,csv]){assert.doesNotMatch(out,/ORDER-(FULL|LEGACY)-REFUND-HIDDEN|Полный возврат|ПОЛНОСТЬЮВОЗВРАЩЕННЫЙТОВАР/);}
   assert.ok(person.statements.every(s=>s.refund_orders.every(o=>o.net>0)));
 }
 const {generatePeriodReport,printableReport}=require('./payout-reports');
 for(const [role,recipient] of [['owner',owner.statements[0].account_id],['partner',groomer2]]){
   const period=generatePeriodReport(db,role,recipient,'2026-10-23','2026-10-24');
   assert.ok(period.items.every(i=>i.order_code!==code&&i.order_code!==legacy));
   assert.equal(period.accrued,role==='owner'?95:100);
   if(role==='owner')assert.equal(period.items.find(i=>i.order_code==='ORDER-PARTIAL').refunded_amount,100);
   // Simulate an older saved period report and a real deduction. Filtering
   // the rendered rows must leave the underlying stored values unchanged.
   const oldRow={order_code:code,base:0,amount:0,rate:.2,original_total:777,refunded_amount:777,products:[{name:'ПОЛНОСТЬЮВОЗВРАЩЕННЫЙТОВАР',qty:1}]};
   const archived={...period,items:[...period.items,oldRow],refund_adjustments:[{order_code:'PAID-CORRECTION',amount:15,refunded_amount:777}],refund_adjustment_total:15};
   const before=JSON.stringify(archived);
   const html=printableReport(archived);
   for(const out of [html]){
    assert.doesNotMatch(out,/ПОЛНОСТЬЮВОЗВРАЩЕННЫЙТОВАР|Корректировка возврата/);
    assert.match(out,/Корректировка ранее выплаченной комиссии/);
    assert.match(out,/PAID-CORRECTION/);
   }
   assert.equal(JSON.stringify(archived),before);
 }
});

test('closed monthly payout cycle is fixed on local 25th through 24th, independently of orders',()=>{
 const {monthlyPayoutPeriod}=require('./payout-brief');
 assert.equal(monthlyPayoutPeriod(new Date('2026-11-24T16:59:59Z')).label,'25.09.2026 — 24.10.2026');
 const now=new Date('2026-11-24T17:00:00Z');
 assert.equal(monthlyPayoutPeriod(now).label,'25.10.2026 — 24.11.2026');
 assert.equal(monthlyPayoutPeriod(new Date('2027-01-25T05:00:00Z')).label,'25.12.2026 — 24.01.2027');
 assert.equal(monthlyPayoutPeriod(new Date('2028-03-25T05:00:00Z')).label,'25.02.2028 — 24.03.2028');
 const previous=insertOrder('MONTHLY-PRIOR',groomer2,500,'paid');
 const end=insertOrder('MONTHLY-LAST',groomer2,1000,'paid');
 const next=insertOrder('MONTHLY-NEXT',groomer2,2000,'paid');
 const set=db.prepare('UPDATE orders SET created_at=? WHERE id=?');
 set.run('2026-10-24 16:59:59',previous);
 set.run('2026-11-24 16:59:59',end);
 set.run('2026-11-24 17:00:00',next);
 const monthly=collectPayoutBrief(now,{monthly:true});
 const person=monthly.people.find(p=>p.statements.some(s=>s.role==='partner'&&s.account_id===groomer2));
 assert.equal(person.period.label,'25.10.2026 — 24.11.2026');
 assert.equal(person.period_accrued,200);
 assert.equal(person.prior_accrued,200);
 assert.equal(person.total,400);
 assert.ok(!person.statements[0].sales.some(s=>s.order_id===next));
 assert.equal(person.statements[0].sales.find(s=>s.order_id===end).period_part,'current');
 assert.equal(person.statements[0].sales.find(s=>s.order_id===previous).period_part,'prior');
 const selected=collectPayoutBrief(now,{monthly:true,recipientKey:person.selection_key});
 assert.equal(selected.people[0].total,400);
 const summary=collectPayoutBrief(now,{monthly:true,summaryOnly:true});
 assert.equal(summary.people.find(p=>p.selection_key===person.selection_key).total,400);
 const noSales=monthly.people.find(p=>p.statements.some(s=>s.role==='partner'&&s.account_id===groomer1));
 // This recipient combines a groomer and the salon's manager. The groomer
 // has no new sales; the manager earns 7% on the other groomer's 1,000 RUB.
 assert.equal(noSales.statements.find(s=>s.role==='partner').period_accrued,0);
 assert.equal(noSales.statements.find(s=>s.role==='manager').period_accrued,70);
 assert.equal(noSales.period_accrued,70);
 assert.equal(noSales.period.label,person.period.label);
 const msg=formatRecipientPayoutMessage(person,monthly.generated_at).replace(/\u00a0|\u202f/g,' ');
 assert.match(msg,/Период расчётов: 25\.10\.2026 — 24\.11\.2026/);
 assert.match(msg,/Долг прошлых периодов: 200 ₽/);
 const csv=buildPayoutBriefCsv(monthly);
 assert.match(csv,/MONTHLY-LAST/);assert.doesNotMatch(csv,/MONTHLY-NEXT/);
 const all=collectPayoutBrief(now,{monthly:false});
 assert.equal(all.period,undefined);
 const allPerson=all.people.find(p=>p.selection_key===person.selection_key);
 assert.equal(allPerson.total,800);
 assert.ok(allPerson.statements[0].sales.some(s=>s.order_id===next));
 assert.match(buildPayoutBriefCsv(all),/MONTHLY-NEXT/);
 const allMessage=formatPayoutBriefMessage(all,{includePersonalPdf:false});
 assert.match(allMessage,/Невыплаченные начисления за всё время/);
 assert.doesNotMatch(allMessage,/Персональные (?:PDF|текстовые справки)/);
 const nextReport=collectPayoutBrief(new Date('2026-12-25T08:00:00Z'),{monthly:true,recipientKey:person.selection_key});
 assert.equal(nextReport.people[0].period_accrued,400);
});

test('payout preferences are grouped by role and reconcile to the net payable amount',()=>{
 db.prepare("UPDATE partners SET payout_method='sbp' WHERE id=?").run(groomer1);
 db.prepare("UPDATE partners SET payout_method='card' WHERE id=?").run(groomer2);
 db.prepare("UPDATE salon_owners SET payout_method='bank_account' WHERE login='owner1'").run();
 const fresh=collectPayoutBrief(new Date('2026-11-25T07:00:00Z'),{monthly:true});
 const groups=fresh.payout_method_groups;
 assert.equal(groups.reduce((s,g)=>s+g.amount,0),fresh.total);
 assert.deepEqual(groups.map(g=>g.method),['sbp','card','bank_account',null]);
 const dual=fresh.people.find(p=>p.roles.includes('partner')&&p.roles.includes('manager'));
 assert.equal(dual.payout_method_groups.length,2);
 assert.equal(dual.payout_method_groups.reduce((s,g)=>s+g.amount,0),dual.total);
 const message=formatRecipientPayoutMessage(dual,fresh.generated_at);
 assert.match(message,/Способ выплаты: СБП на номер телефона/);
 assert.match(message,/Не указан/);
 const csv=buildPayoutBriefCsv(fresh);
 assert.match(csv,/"Способ выплаты"/);assert.match(csv,/"ИТОГО ПО СПОСОБУ"/);
 assert.match(csv,/Безналичный расчёт по договору/);
 const summary=formatPayoutBriefMessage(fresh);
 assert.match(summary,/По способам выплаты/);
 assert.match(summary,/Безналичный расчёт по договору/);
});


test('batch payout projections agree with individual ledgers for every role and preserve refund corrections',()=>{
  const {readUnpaidOrderBatch,readCorrectionBatch}=require('./payout-read-batches');
  const {corrections,planCommission,planCommissionFromCorrections,isPayable}=require('./commission-refunds');
  const {getBonuses,getPendingBonusesBatch}=require('./report-bonuses');
  const roles=[
    ['partner','partners',require('./partner-payouts').getUnpaidOrders],
    ['owner','salon_owners',require('./owner-payouts').getOwnerUnpaidOrders],
    ['manager','managers',require('./manager-payouts').getManagerUnpaidOrders],
  ];
  for(const [role,table,individual] of roles){
    const ids=db.prepare('SELECT id FROM '+table+' ORDER BY id LIMIT 64').all().map(x=>x.id);
    const orders=readUnpaidOrderBatch(db,role,ids),offsets=readCorrectionBatch(db,role,ids);
    const bonuses=getPendingBonusesBatch(db,role,ids);
    for(const id of ids){
      assert.deepEqual(orders.get(id),individual(id));
      assert.deepEqual(offsets.get(id),corrections(db,role,id));
      assert.deepEqual(bonuses.get(id),getBonuses(db,role,id).pending.map(row=>({...row})));
      assert.deepEqual(planCommissionFromCorrections(orders.get(id).filter(isPayable),offsets.get(id)),
        planCommission(db,role,id,individual(id).filter(isPayable)));
    }
  }
});
test('summary query count grows by batches, not by individual inactive or empty recipients',()=>{
  const now=new Date('2026-11-26T19:00:00Z');
  function measure(){
    const prepare=db.prepare;let queries=0;
    db.prepare=function(sql){queries++;return prepare.call(this,sql);};
    try{return {report:collectPayoutBrief(now,{summaryOnly:true}),queries:()=>queries};}
    finally{db.prepare=prepare;}
  }
  const before=measure(),count=before.queries();
  const insert=db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,active) VALUES(?,?,?,?,?,?,0)');
  for(let i=0;i<70;i++)insert.run('BATCH-EMPTY-'+i,'batch-empty-'+i,'hash','Пустой аккаунт '+i,String(79009000000+i),'Пустая точка');
  try{
    const after=measure();
    assert.deepEqual(after.report,before.report);
    assert.ok(after.queries()-count<=8,'70 more accounts should require at most two additional four-query batches including manual bonuses: '+(after.queries()-count));
  }finally{db.prepare("DELETE FROM partners WHERE partner_code LIKE 'BATCH-EMPTY-%'").run();}
});


test('order items are read once in bounded batches, not once per order or recipient role',()=>{
  const now=new Date('2026-11-26T19:00:00Z');
  db.exec('BEGIN IMMEDIATE');
  try{
    const expected=new Map(),ids=[];
    const date=db.prepare('UPDATE orders SET created_at=? WHERE id=?');
    for(let i=0;i<260;i++){
      const id=insertOrder('BATCH-ITEMS-'+i,groomer1,500,'paid');
      ids.push(id);
      date.run('2026-11-20 07:00:00',id);
      const items=i===0?[]:[
        {name:'Товар '+i,weight:'50 г',price:100,qty:2},
        {name:'Другой товар '+i,weight:'100 г',price:300,qty:1}
      ];
      for(const item of items)addItem.run(id,item.name,item.weight,item.price,item.qty);
      expected.set(id,items);
    }
    // Future orders and full refunds cannot cause monthly product reads.
    const future=insertOrder('BATCH-ITEMS-FUTURE',groomer1,500,'paid');
    date.run('2026-11-26 07:00:00',future);addItem.run(future,'Будущий заказ','50 г',500,1);
    const refunded=insertOrder('BATCH-ITEMS-REFUNDED',groomer1,500,'paid',500);
    date.run('2026-11-20 07:00:00',refunded);addItem.run(refunded,'Полный возврат','50 г',500,1);
    const prepare=db.prepare;
    function measure(options){
      const itemQueries=[];
      db.prepare=function(sql){
        const stmt=prepare.call(this,sql);
        if(!/FROM order_items\b/i.test(sql))return stmt;
        const all=stmt.all.bind(stmt);
        stmt.all=(...params)=>{
          itemQueries.push(params);
          return all(...params);
        };
        return stmt;
      };
      try{return {report:options.pointSummary?require('./payout-brief').collectPayoutPointSummary(db,now,options):collectPayoutBrief(now,options),itemQueries};}
      finally{db.prepare=prepare;}
    }
    const brief=measure({monthly:true,summaryOnly:true});
    assert.equal(brief.itemQueries.length,0);
    const detailed=measure({monthly:true});
    const {format}=require('./max-payout-report');
    for(const monthly of [true,false]){
      const projected=measure({monthly,pointSummary:true}),full=measure({monthly});
      assert.equal(projected.itemQueries.length,0);
      assert.deepEqual(format(projected.report),format(full.report));
      assert.deepEqual(projected.report.people.map(p=>p.period),full.report.people.map(p=>p.period));
      assert.deepEqual(projected.report.role_totals,full.report.role_totals);
      assert.equal(projected.report.held_orders,full.report.held_orders);
    }
    const seen=detailed.itemQueries.flat();
    assert.ok(detailed.itemQueries.length<=5,'260 orders plus the small fixture need at most five reads');
    assert.ok(detailed.itemQueries.every(batch=>batch.length<=128&&batch.length>0));
    assert.equal(new Set(seen).size,seen.length,'an order must not be fetched again for another role');
    assert.ok(ids.every(id=>seen.includes(id)));
    assert.ok(!seen.includes(future));
    assert.ok(!seen.includes(refunded));
    assert.equal(detailed.report.total,brief.report.total);
    const payee=detailed.report.people.find(person=>person.statements.some(s=>s.role==='partner'&&s.account_id===groomer1));
    assert.ok(payee);
    const sales=payee.statements.flatMap(s=>s.sales);
    for(const id of ids){
      const copies=sales.filter(sale=>sale.order_id===id);
      assert.ok(copies.length>=1);
      for(const sale of copies)assert.deepEqual(sale.items,expected.get(id));
    }
    const chosen=measure({monthly:true,recipientKey:payee.selection_key});
    assert.equal(chosen.report.people.length,1);
    assert.equal(chosen.report.people[0].total,payee.total);
    assert.deepEqual(chosen.report.people[0].statements,payee.statements);
    assert.ok(chosen.itemQueries.every(batch=>batch.length<=128));
    assert.equal(new Set(chosen.itemQueries.flat()).size,chosen.itemQueries.flat().length);
    assert.match(buildPayoutBriefCsv(detailed.report),/Товар 259/);
  }finally{db.exec('ROLLBACK');}
});


test('registry balances stream in batches and exactly match individual summaries across roles',()=>{
  const {readUnpaidSummaries}=require('./payout-read-batches');
  const {getUnpaidSummary,getUnpaidOrders}=require('./partner-payouts');
  const {getManagerUnpaidSummary,getManagerPayableOrders}=require('./manager-payouts');
  const {isPayable,planCommission}=require('./commission-refunds');
  const {getOwnerUnpaidOrders,getOwnerUnpaidSummary}=require('./owner-payouts');
  const roles=[
    ['partner','partners',id=>{
      const orders=getUnpaidOrders(id).filter(isPayable);
      const expected={amount:planCommission(db,'partner',id,orders).amount,orders_count:orders.length};
      assert.deepEqual(getUnpaidSummary(String(id)),expected);
      return {...expected,revenue:orders.reduce((sum,row)=>sum+Number(row.total||0),0)};
    }],
    ['manager','managers',id=>{
      const orders=getManagerPayableOrders(id);
      const expected={amount:planCommission(db,'manager',id,orders).amount,revenue:orders.reduce((sum,row)=>sum+Number(row.total||0),0),orders_count:orders.length};
      assert.deepEqual(getManagerUnpaidSummary(String(id)),expected);
      return expected;
    }],
    ['owner','salon_owners',id=>{
      const orders=getOwnerUnpaidOrders(id).filter(isPayable);
      const expected={amount:planCommission(db,'owner',id,orders).amount,orders_count:orders.length};
      assert.deepEqual(getOwnerUnpaidSummary(String(id)),expected);
      return {...expected,revenue:orders.reduce((sum,row)=>sum+Number(row.total||0),0)};
    }],
  ];
  for(const [role,table,individual] of roles){
    const ids=db.prepare('SELECT id FROM '+table+' ORDER BY id').all().map(row=>row.id);
    const all=[...ids,...Array.from({length:135},(_,i)=>100000+i),ids[0]];
    const stats={queries:0,iterators:0,params:0};
    const counted={prepare(sql){
      stats.queries++;
      const stmt=db.prepare(sql);
      if(!/AS recipient_id,\s*o.total/.test(sql))return stmt;
      assert.doesNotMatch(sql.split(/\bFROM (?:orders|salon_owners)\b/)[0],/\bo\.order_code\b|\bo\.created_at\b|\bo\.point_id\b|\bp\.name AS point_name\b/);
      return {all(){assert.fail('Unpaid order history must stream');},
        *iterate(...args){
          stats.iterators++;
          stats.params=Math.max(stats.params,args.length);
          yield*stmt.iterate(...args);
        }};
    }};
    const result=readUnpaidSummaries(counted,role,all);
    assert.equal(result.size,all.length-1);
    assert.equal(stats.iterators,Math.ceil(result.size/64));
    assert.ok(stats.params<=64);
    assert.ok(stats.queries<=stats.iterators*3);
    for(const id of ids)assert.deepEqual(result.get(id),individual(id));
    assert.deepEqual(result.get(100000),{amount:0,revenue:0,orders_count:0});
    assert.equal(readUnpaidSummaries(counted,role,[]).size,0);
  }
  db.exec('BEGIN IMMEDIATE');
  try{
    db.prepare("UPDATE orders SET refunded_amount=500 WHERE id=?").run(order2);
    assert.equal(readUnpaidSummaries(db,'partner',[groomer1]).get(groomer1).amount,getUnpaidSummary(groomer1).amount);
  }finally{db.exec('ROLLBACK');}
});
test('manager assignment directory avoids financial queries and does not expose private profile data',()=>{
  const {signToken}=require('./auth');
  const {registerManagerRoutes}=require('./routes-managers');
  const routes=new Map();
  registerManagerRoutes({get(path,handler){routes.set(path,handler);},post(){},put(){},delete(){}});
  function list(query,token){
    const res={statusCode:0,payload:null,writeHead(code){this.statusCode=code;return this;},
      end(raw){this.payload=JSON.parse(raw);}};
    routes.get('/api/managers')({headers:token?{authorization:'Bearer '+token}:{}},res,{query});
    return res;
  }
  const token=signToken({role:'admin',id:1,login:'registry-test',adminRole:'super'});
  const prepare=db.prepare,sqls=[];
  db.prepare=function(sql){sqls.push(sql);return prepare.call(this,sql);};
  try{
    const res=list({view:'options'},token);
    assert.equal(res.statusCode,200);
    assert.ok(res.payload.managers.some(row=>row.id===managerId));
    assert.equal(sqls.length,1);
    assert.match(sqls[0],/SELECT id,full_name,mgr_code FROM managers/);
    for(const row of res.payload.managers)assert.deepEqual(Object.keys(row).sort(),['full_name','id','mgr_code']);
    assert.equal(list({view:'options',city:'does-not-exist'},token).payload.managers.length,0);
    assert.equal(list({view:'options'},null).statusCode,401);
  }finally{db.prepare=prepare;}
  const full=list({},token);
  assert.equal(full.statusCode,200);
  assert.ok(full.payload.managers.some(row=>row.id===managerId&&Array.isArray(row.points)));
});
test('closed network payout histories make no request; reopening reads fresh data and ignores stale responses',async()=>{
  const vm=require('node:vm');
  const source=fs.readFileSync(path.join(__dirname,'../public/taiga-admin.html'),'utf8');
  const code=source.slice(source.indexOf('const networkPayoutHistorySeq='),source.indexOf('function renderManagerPayoutHistory(payouts)'));
  const elements={},calls=[],renders=[];
  for(const role of ['partner','manager']){
    elements[role+'-payout-history']={open:false};
    elements[role+'-payouts-count']={textContent:''};
    elements[role+'-payouts-tbody']={innerHTML:''};
  }
  const ctx=vm.createContext({document:{getElementById:id=>elements[id]},
    authFetch(url){return new Promise(resolve=>calls.push({url,resolve}));},
    renderPartnerPayoutHistory(rows){renders.push(['partner',rows]);},
    renderManagerPayoutHistory(rows){renders.push(['manager',rows]);}});
  vm.runInContext(code+';globalThis.load=loadNetworkPayoutHistory;',ctx);
  await ctx.load('partner');await ctx.load('manager');
  assert.equal(calls.length,0);
  elements['partner-payout-history'].open=true;
  const stale=ctx.load('partner');
  assert.equal(calls[0].url,'/api/partner-payouts?limit=100');
  elements['partner-payout-history'].open=false;await ctx.load('partner');
  elements['partner-payout-history'].open=true;
  const fresh=ctx.load('partner');
  calls[1].resolve({ok:true,json:async()=>({payouts:[{id:2}]})});await fresh;
  calls[0].resolve({ok:true,json:async()=>({payouts:[{id:1}]})});await stale;
  assert.deepEqual(JSON.parse(JSON.stringify(renders)),[['partner',[{id:2}]]]);
  elements['manager-payout-history'].open=true;
  const failed=ctx.load('manager');
  calls[2].resolve({ok:false,json:async()=>({error:'offline'})});await failed;
  assert.match(elements['manager-payouts-tbody'].innerHTML,/Повторить/);
  const retry=ctx.load('manager');
  calls[3].resolve({ok:true,json:async()=>({payouts:[]})});await retry;
  assert.equal(renders.length,2);
});
