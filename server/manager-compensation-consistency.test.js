'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');

process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-manager-compensation-'));
const db=require('./db');
const {signToken}=require('./auth');
const {
  getManagerUnpaidOrders,getManagerPayableOrders,getManagerUnpaidSummary,
  getManagerPeriodAccrual,
}=require('./manager-payouts');
const {registerManagerRoutes}=require('./routes-managers');
const {previewManagerCommissionPayout}=require('./payout-reminders');

function mgr(code) {
  return Number(db.prepare(
    'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES(?,?,?,?,?)'
  ).run(code,code,'hash',code,'79130000000').lastInsertRowid);
}
function salon(id,name,managerId) {
  db.prepare('INSERT INTO points(id,name,addr,icon,manager_id) VALUES(?,?,?,?,?)')
    .run(id,name,'Красноярск','🏪',managerId);
}
function ledger(managerId,pointId,name,rate,bonus=0) {
  return Number(db.prepare(
    'INSERT INTO manager_points(manager_id,point_id,point_name,point_type,commission_rate,bonus_paid,bonus_manager_amount) '+
    'VALUES(?,?,?,?,?,?,?)'
  ).run(managerId,pointId,name,'Груминг',rate,bonus,bonus?500:0).lastInsertRowid);
}
function sale(code,pointId,total,date,status='paid',refund='none',refunded=null) {
  const result=db.prepare(
    'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,'+
    'payment_method,status,refund_status,refunded_amount,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(code,'Покупатель','79131234567','Салон',pointId,total,total,'sbp',status,refund,refunded,date);
  return Number(result.lastInsertRowid);
}
const angelina=mgr('angelina');
const other=mgr('other-manager');
salon('main-point','БаркЛай',angelina);
salon('other-point','Чужая точка',other);
ledger(angelina,null,'Груминг Пушок',0.07);
ledger(angelina,'main-point','Старое имя',0.07);
ledger(angelina,'main-point','БаркЛай',0.07,1);
ledger(other,'other-point','Чужая точка',0.07);
sale('CURRENT-1','main-point',1000,'2026-11-02 13:00:00');
sale('CURRENT-2','main-point',2000,'2026-10-30 13:00:00');
sale('PREV','main-point',1000,'2026-10-24 13:00:00');
sale('FULL-RETURN','main-point',500,'2026-11-02 13:30:00','paid','refunded',500);
sale('PARTIAL-RETURN','main-point',400,'2026-11-02 14:00:00','paid','refunded',100);
const paidOrder=sale('ALREADY-PAID','main-point',600,'2026-11-02 15:00:00');
sale('NOT-PAID','main-point',1200,'2026-11-02 16:00:00','pending');
sale('WRONG-MANAGER','other-point',900,'2026-11-02 17:00:00');
const payout=Number(db.prepare(
  'INSERT INTO manager_commission_payouts(manager_id,manager_name,amount,orders_count) VALUES(?,?,?,?)'
).run(angelina,'Ангелина',42,1).lastInsertRowid);
db.prepare(
  'INSERT INTO manager_commission_payout_items(payout_id,order_id,order_code,point_id,point_name,'+
  'commission_rate,commission_amount) VALUES(?,?,?,?,?,?,?)'
).run(payout,paidOrder,'ALREADY-PAID','main-point','БаркЛай',0.07,42);

test('duplicate and deleted manager_point history does not multiply a single sale',()=>{
  const all=getManagerUnpaidOrders(angelina);
  assert.equal(all.length,5,'paid unsettled orders, including 2 refunds for reconciliation');
  assert.equal(new Set(all.map(x=>x.order_code)).size,all.length);
  assert.equal(all.some(o=>o.point_name==='Груминг Пушок'),false);
  const payable=getManagerPayableOrders(angelina);
  assert.deepEqual(payable.map(x=>x.order_code).sort(),['CURRENT-1','CURRENT-2','PARTIAL-RETURN','PREV']);
  assert.equal(getManagerUnpaidSummary(angelina).amount,301);
  assert.equal(getManagerUnpaidSummary(angelina).orders_count,4);
  const preview=previewManagerCommissionPayout(angelina);
  assert.equal(preview.amount,301,'Telegram payout preview matches ledger');
  assert.equal(preview.orders_count,4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM manager_commission_payouts').get().n,1,
    'read-only dashboard never creates additional payments');
});

test('selected period includes paid accrual even if already transferred, but not fake history',()=>{
 const overview=getManagerPeriodAccrual(angelina,7,new Date('2026-11-03T12:00:00Z'));
 assert.equal(overview.days,7);
 assert.equal(overview.period_residual,273);
 assert.equal(overview.previous_period_residual,70);
 assert.equal(overview.period_orders_count,4);
 assert.equal(overview.period_points.length,1);
 assert.equal(overview.period_points[0].point_name,'БаркЛай');
 assert.equal(overview.period_points[0].revenue,3900);
 assert.equal(overview.earn.reduce((sum,x)=>sum+x,0),overview.period_residual);
 assert.notEqual(overview.period_change_percent,8,'no fabricated +8%');
});

test('authenticated full and mini app manager compensation endpoints share one source',()=>{
 const map=new Map();
 const router={};
 for(const verb of ['get','post','put','delete'])router[verb]=(url,fn)=>map.set(verb.toUpperCase()+' '+url,fn);
 registerManagerRoutes(router);
 function invoke(route,role='manager',id=angelina) {
   const result={status:0,writeHead(code){this.status=code;},end(body){this.body=JSON.parse(body);}};
   const handler=map.get('GET '+route); assert.ok(handler);
   handler({headers:{authorization:'Bearer '+signToken({role,id})}},result,{params:{},query:{days:'7'}});
   return result;
 }
 const result=invoke('/api/managers/me/compensation');
 assert.equal(result.status,200);
 assert.equal(result.body.commission_unpaid,301);
 assert.equal(result.body.launch_bonus_unpaid,500);
 assert.equal(result.body.total_unpaid,801);
 assert.equal(typeof result.body.period_residual,'number',
   'period accrued uses current system time (not a hardcoded screenshot)');
 assert.equal(invoke('/api/managers/me/compensation','partner').status,401);
 const daily=invoke('/api/managers/me/daily-residual');
 assert.equal(daily.status,200);
 assert.deepEqual(daily.body.earn,result.body.earn);
});

test('full manager screen only shows actual pending payouts, period accrual and not a fake +8% gain',()=>{
 const html=fs.readFileSync(path.join(__dirname,'../public/taiga-manager.html'),'utf8');
 const inline=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
   .map(match=>match[1]).filter(body=>body.trim().length);
 for(const source of inline){assert.doesNotThrow(()=>new vm.Script(source));}
 assert.match(html,/api\/managers\/me\/compensation\?days=/);
 assert.doesNotMatch(html,/↑ \+8% к пред\. периоду/);
 assert.doesNotMatch(html,/residual\+bonuses/);
 assert.match(html,/Заявка автоматически не отправлялась/);
});


test('staff order history reads selected item batches and manager roster preserves financial metrics',()=>{
 const {registerPartnerRoutes}=require('./routes-partners');
 const {getUnpaidSummary}=require('./partner-payouts');
 const {readStaffOrderItems}=require('./staff-order-items');
 const managerId=mgr('batch-manager');
 const outsideId=mgr('batch-other-manager');
 salon('batch-mine','Моя точка',managerId);
 salon('batch-empty','Пустая точка',managerId);
 salon('batch-other','Чужая точка',outsideId);
 const addPartner=db.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,commission_rate,active) VALUES(?,?,?,?,?,?,?,?,?)');
 function groomer(code,pointId,rate,active=1){
   return Number(addPartner.run(code,code,'hash',code,'79130000009','Салон',pointId,rate,active).lastInsertRowid);
 }
 const groomerId=groomer('batch-groomer','batch-mine',0.15);
 const emptyId=groomer('batch-empty-groomer','batch-mine',0.20,0);
 const outsideGroomer=groomer('batch-foreign-groomer','batch-other',0.20);
 const addOrder=db.prepare(`INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,
   subtotal,total,payment_method,status,refund_status,refunded_amount,commission_rate,created_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`);
 const addItem=db.prepare('INSERT INTO order_items(order_id,name,weight,price,qty,is_custom) VALUES(?,?,?,?,?,?)');
 const ids=[];
 function add(code,pointId,partnerId,status='paid',refund='none',returned=null,rate=0.15){
   return Number(addOrder.run(code,'Покупатель','79130000100','Салон',pointId,partnerId,
     250,250,'sbp',status,refund,returned,rate).lastInsertRowid);
 }
 db.exec('BEGIN IMMEDIATE');
 try{
   for(let i=0;i<510;i++){
     const id=add('staff-batch-'+i,'batch-mine',groomerId);
     ids.push(id);
     if(i%3===0){addItem.run(id,'Лёгкое','50 г',100,1,0);addItem.run(id,'Сердце','50 г',50,2,0);}
     if(i%4===0)addItem.run(id,'Вне каталога','1 шт.',50,1,1);
   }
   const partial=add('staff-partial','batch-mine',groomerId,'paid','refunded',100,null);
   ids.push(partial);
   addItem.run(partial,'Печень','50 г',250,1,0);
   add('staff-full-return','batch-mine',groomerId,'paid','refunded',250);
   add('staff-pending','batch-mine',groomerId,'pending');
   const foreign=add('staff-foreign','batch-other',outsideGroomer);
   addItem.run(foreign,'Чужой товар','50 г',250,1,0);
   db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error;}
 const routes=new Map(),router={};
 for(const verb of ['get','post','put','delete','patch'])router[verb]=(url,fn)=>routes.set(verb.toUpperCase()+' '+url,fn);
 registerManagerRoutes(router);registerPartnerRoutes(router);
 function call(url,role,id,query={}){
   const response={status:0,writeHead(code){this.status=code;return this;},end(raw){this.body=JSON.parse(raw);}};
   routes.get('GET '+url)({headers:{authorization:'Bearer '+signToken({role,id})}},response,{query,params:{}});
   return response;
 }
 function countReads(fn){
   const original=db.prepare,sql=[];
   db.prepare=function(query){sql.push(String(query));return original.call(this,query);};
   try{return {value:fn(),sql};}finally{db.prepare=original;}
 }
 const noItems=countReads(()=>readStaffOrderItems(db,[]));
 assert.equal(noItems.value.size,0);assert.equal(noItems.sql.length,0);
 const managerHistory=countReads(()=>call('/api/managers/me/orders','manager',managerId,{days:'30',limit:'500'}));
 assert.equal(managerHistory.value.status,200);
 const orders=managerHistory.value.body.orders;
 assert.equal(orders.length,500);
 assert.ok(orders.every(o=>o.point_id==='batch-mine'));
 assert.equal(managerHistory.sql.filter(s=>/FROM order_items\b/i.test(s)).length,1);
 for(const order of orders){
   assert.deepEqual(order.items,db.prepare('SELECT variant_id,name,weight,price,qty,is_custom FROM order_items WHERE order_id=? ORDER BY id').all(order.id).map(row=>({...row})));
 }
 const partnerHistory=countReads(()=>call('/api/partners/me/orders','partner',groomerId,{days:'30'}));
 assert.equal(partnerHistory.value.status,200);
 assert.equal(partnerHistory.value.body.orders.length,511);
 assert.equal(partnerHistory.sql.filter(s=>/FROM order_items\b/i.test(s)).length,2);
 for(const order of partnerHistory.value.body.orders){
   const old=db.prepare('SELECT name,weight,qty,price FROM order_items WHERE order_id=? AND is_custom=0 ORDER BY id').all(order.id);
   assert.deepEqual(order.items,old.map(i=>({name:i.name,qty:i.qty,commission:Math.round(i.price*i.qty*(order.order_code==='staff-partial'?0:0.15))})));
   assert.ok(order.order_code!=='staff-foreign');
 }
 assert.equal(partnerHistory.value.body.orders.find(o=>o.order_code==='staff-partial').sum,150);
 const roster=countReads(()=>call('/api/managers/me/partners','manager',managerId,{days:'30'}));
 assert.equal(roster.value.status,200);
 assert.equal(roster.sql.filter(s=>/COUNT\(o.id\) AS orders_count/.test(s)).length,1);
 assert.equal(roster.sql.filter(s=>/FROM orders o[\s\S]*LEFT JOIN partner_payout_items pi/.test(s)).length,1);
 assert.deepEqual(roster.value.body.points.map(p=>p.point_id).sort(),['batch-empty','batch-mine']);
 assert.deepEqual(roster.value.body.points.find(p=>p.point_id==='batch-empty').partners,[]);
 const partners=roster.value.body.points.find(p=>p.point_id==='batch-mine').partners;
 assert.deepEqual(partners.map(p=>p.id).sort((a,b)=>a-b),[groomerId,emptyId].sort((a,b)=>a-b));
 for(const partner of partners){
   const stats=db.prepare(`SELECT COUNT(*) AS orders_count,COALESCE(SUM(total),0) AS revenue,
     COALESCE(SUM(ROUND(total*COALESCE(commission_rate,?,0))),0) AS commission_earned
     FROM orders WHERE partner_id=? AND status='paid' AND created_at>=datetime('now','-30 days')`).get(partner.commission_rate,partner.id);
   assert.equal(partner.orders_count,stats.orders_count);
   assert.equal(partner.revenue,stats.revenue);
   assert.equal(partner.commission_earned,stats.commission_earned);
   assert.equal(partner.unpaid_earnings,getUnpaidSummary(partner.id).amount);
 }
 assert.equal(partners.find(p=>p.id===emptyId).active,false);
 assert.equal(call('/api/managers/me/partners','partner',groomerId).status,401);
});


test('hourly transition stops new sales commissions while preserving old debt and paid history',()=>{
  const {MANAGER_HOURLY_FROM_UTC,managerCommissionRateAt}=require('./manager-compensation-policy');
  const before=getManagerUnpaidSummary(angelina);
  sale('HOURLY-BOUNDARY','main-point',2000,MANAGER_HOURLY_FROM_UTC);
  sale('HOURLY-AFTER','main-point',2500,'2026-12-19 12:00:00');
  assert.deepEqual(getManagerUnpaidSummary(angelina),before);
  assert.ok(!getManagerUnpaidOrders(angelina).some(o=>o.order_code.startsWith('HOURLY-')));
  assert.equal(managerCommissionRateAt('2026-12-18 22:13:22',0.07),0.07);
  assert.equal(managerCommissionRateAt(MANAGER_HOURLY_FROM_UTC,0.07),0);
  assert.equal(require('./routes-managers').computeManagerCommissionRate(),0);
  const recent=getManagerPeriodAccrual(angelina,1,new Date('2026-12-19T13:00:00Z'));
  assert.equal(recent.period_residual,0);
  assert.equal(db.prepare('SELECT commission_amount FROM manager_commission_payout_items WHERE order_id=?').get(paidOrder).commission_amount,42);
});


test('retired income calculators, demo funnel and obsolete contract cannot be opened; current and historical amounts remain visible',()=>{
 const read=name=>fs.readFileSync(path.join(__dirname,'../public',name),'utf8');
 const groomer=read('taiga-groomer.html'),manager=read('taiga-manager.html'),admin=read('taiga-admin.html');
 for(const html of [groomer,manager,admin]){
  for(const [,body] of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)){
   if(body.trim())assert.doesNotThrow(()=>new vm.Script(body));
  }
 }
 for(const html of [groomer,manager]){
  assert.doesNotMatch(html,/id="sec-calculator"|function renderCalculator\(|calc-revenue|Калькулятор дохода/);
  assert.match(html,/if\(id==='calculator'\)id='earnings'/);
  assert.match(html,/id="sec-earnings"/);
 }
 assert.doesNotMatch(groomer,/7% — с любой курируемой точки|Менеджеру начисляется 1 000 ₽ после 2 000 ₽/);
 assert.match(groomer,/Бонус 1 000 ₽/);
 assert.doesNotMatch(manager,/funnel-(?:contact|meet|reg|active)|17%<\/strong>|Цель на месяц: \+3/);
 assert.match(manager,/10 новых точек в месяц; это общая цель сети/);
 assert.match(manager,/overview\.hourly_unpaid/);
 assert.match(manager,/overview\.commission_unpaid/);
 assert.match(manager,/overview\.launch_bonus_unpaid/);
 assert.match(manager,/data:\[hourlyUnpaid, commissionUnpaid, launchUnpaid\]/);
 assert.match(manager,/revenueByPoint/);
 assert.doesNotMatch(admin,/manager-contract-modal|buildManagerContractHtml|openManagerContractModal|получает вознаграждение в размере 7%/);
 assert.match(admin,/Погасить прежнюю комиссию/);
 assert.match(admin,/openPayoutApproval\('manager_commission',a.id\)/);
 assert.match(admin,/manager_launch_bonus:/);
});
