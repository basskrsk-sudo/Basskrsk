'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-business-founder-'));
const db=require('./db');
const {verifyToken,verifyPassword,hashPassword,signToken}=require('./auth');
const {
 FOUNDER_SLOTS,activeFounder,getFounder,configureFounder,
}=require('./business-founders');
const {registerBusinessFounderRoutes,collectFounderDashboard,getCachedFounderDashboard,getCachedFounderStrategy,
  summarizeOrders,summarizePreviousPeriod,periodBounds,estimatedEconomics}=require('./routes-business-founders');
const {getCachedOperationsCenter}=require('./routes-operations');
const {getUnitEconomicsSettings,calculateUnitEconomics}=require('./unit-economics');
const {buildPointEquipmentEconomics}=require('./point-equipment');
const {recordVerifiedTelegramContact,availableTelegramAccounts,issueTelegramAccountSession}=require('./miniapp-phone-identity');

function admin(role='super', active=1){
 const row=db.prepare('SELECT id FROM admins WHERE login=?').get('test-owner-super');
 if(row){db.prepare('UPDATE admins SET role=?,active=? WHERE id=?').run(role,active,row.id);return row.id;}
 return Number(db.prepare(
  'INSERT INTO admins(login,password_hash,full_name,role,active) VALUES (?,?,?,?,?)'
 ).run('test-owner-super',hashPassword('my-super-admin-secret'),'Super Admin',role,active).lastInsertRowid);
}
function routes(){
 const map=new Map();
 const router={get(p,fn){map.set('GET '+p,fn);},put(p,fn){map.set('PUT '+p,fn);}};
 registerBusinessFounderRoutes(router);
 return map;
}
function call(method,path,args={}){
 const map=routes(),fn=map.get(method+' '+path);
 if(!fn)throw new Error('Missing route '+path);
 const response={status:null,writeHead(code){this.status=code;},end(body){this.body=JSON.parse(body);}};
 fn({headers:args.token?{authorization:'Bearer '+args.token}:{}},response,{
  body:args.body||{},query:args.query||{},params:args.params||{},
 });
 return response;
}
const founderNames=FOUNDER_SLOTS.map(f=>f.name);
test('three founder slots are seeded disabled and distinct from grooming salon owners',()=>{
 assert.deepEqual(db.prepare('SELECT full_name FROM business_founders ORDER BY id').all().map(r=>r.full_name),founderNames);
 assert.equal(db.prepare('SELECT SUM(share_percent) AS total FROM business_founders').get().total,100);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM business_founders WHERE active=1').get().n,0);
 assert.equal(activeFounder(1),null);
});
test('only active superadmin can provision; normal admin and founder cannot',()=>{
 const superId=admin('super',1);
 const normal=signToken({id:superId,role:'admin',adminRole:'admin'});
 assert.equal(call('GET','/api/business-founders',{token:normal}).status,403);
 const wrong=signToken({id:superId,role:'founder'});
 assert.equal(call('GET','/api/business-founders',{token:wrong}).status,401);
 const adminSession=signToken({id:superId,role:'admin',adminRole:'super'});
 assert.equal(call('GET','/api/business-founders',{token:adminSession}).status,200);
 const testFounders=call('GET','/api/business-founders',{token:adminSession}).body.founders;
 assert.equal(testFounders.length,3);
 assert.equal(JSON.stringify(testFounders).includes('password_hash'),false);
 assert.equal(JSON.stringify(testFounders).includes('telegram_chat_id'),false);
 admin('super',0);
 assert.equal(call('GET','/api/business-founders',{token:adminSession}).status,403);
 admin('super',1);
});
test('explicit founder activation needs phone and strong password; reserves share',()=>{
 const id=getFounder(1).id;
 assert.equal(configureFounder(id,{login:'aleksey-owner',phone:'79135554433',active:true}).status,400);
 const result=configureFounder(id,{login:'aleksey-owner',phone:'+7 913 555-44-33',
   password:'strong-owner-passphrase!',active:true});
 assert.equal(result.ok,true);
 assert.equal(result.founder.active,true);
 assert.equal(result.founder.share_percent,45);
 assert.equal(result.founder.phone_masked,'+7 (***) ***-**-33');
 assert.equal(result.founder.password_hash,undefined);
 assert.equal(result.founder.phone,undefined);
 assert.ok(verifyPassword('strong-owner-passphrase!',getFounder(id).password_hash));
 assert.equal(configureFounder(2,{login:'vit-owner',phone:'79135554433',password:'another-pass-123',
  active:true}).status,409);
});
test('founder Telegram account is matched only after verified own contact',()=>{
 const userId=811122330;
 assert.equal(availableTelegramAccounts(userId).accounts.some(a=>a.role==='founder'),false);
 const attempt=issueTelegramAccountSession(userId,'founder');
 assert.equal(attempt,null);
 const message={from:{id:userId},chat:{id:userId,type:'private'},
  contact:{user_id:userId,phone_number:'8(913)555-44-33'}};
 assert.equal(recordVerifiedTelegramContact(message).verified,true);
 const accounts=availableTelegramAccounts(userId).accounts.filter(a=>a.role==='founder');
 assert.equal(accounts.length,1);
 assert.equal(accounts[0].name,'Лакомых Алексей');
 const session=issueTelegramAccountSession(userId,'founder');
 assert.ok(session);
 const payload=verifyToken(session.token);
 assert.equal(payload.role,'founder');
 assert.equal(payload.id,1);
 assert.equal(payload.adminRole,undefined,'founder must not receive admin grants');
 assert.equal(getFounder(1).telegram_chat_id,String(userId));
});
test('founder cannot access admin data even if founder token is valid',()=>{
 const founderToken=signToken({role:'founder',id:1,login:'aleksey-owner'});
 assert.equal(call('GET','/api/business-founder/me',{token:founderToken}).status,200);
 assert.equal(call('GET','/api/business-founders',{token:founderToken}).status,401);
 assert.equal(call('GET','/api/business-founder/dashboard',{token:'invalid',query:{period:'30d'}}).status,401);
 assert.equal(call('GET','/api/business-founder/dashboard',{token:founderToken,query:{period:'wrong'}}).status,400);
 assert.equal(call('GET','/api/business-founder/strategy',{token:'invalid'}).status,401);
 assert.equal(call('GET','/api/business-founder/strategy',{token:signToken({role:'admin',id:admin('super',1),adminRole:'super'})}).status,401);
});
test('founder revenue, capital and expenses derive from actual records, not fabricated values',()=>{
 db.prepare(
  'INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)'
 ).run('test-bark','БаркЛай','Молокова 40','🐾',1,0);
 db.prepare(
  'INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)'
 ).run('test-silent','Точка без продаж','Молокова 20','🐾',1,0);
 const orderTime='2026-10-31 11:00:00';
 db.prepare(
  'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,'+
  'subtotal,total,payment_method,status,commission_rate,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
 ).run('OWN-TEST-1','Тест','79135554433','БаркЛай','test-bark',1000,1000,'yookassa','paid',0.15,orderTime);
 db.prepare(
  'INSERT INTO expenses(expense_date,category,amount,investor_name) VALUES (?,?,?,?)'
 ).run('2026-10-31','Товар',200,'Лакомых Алексей');
 const user=getFounder(1);
 const dashboard=collectFounderDashboard(user,'30d',new Date('2026-11-01T12:00:00Z'));
 assert.equal(dashboard.sales.revenue,1000);
 assert.equal(dashboard.sales.orders,1);
 assert.equal(dashboard.sales.avg_check,1000);
 assert.equal(dashboard.finance.manual_expenses,200);
 assert.equal(dashboard.finance.tax_est,70,
   'founder-wide tax estimate is also 7% of the same paid order');
 const pointTax=dashboard.point_economics.points.find(p=>p.point_id==='test-bark');
 assert.equal(pointTax.period_tax_est,70);
 assert.equal(pointTax.estimated_period_contribution,
   Math.round((pointTax.estimated_period_contribution_before_tax-70)*100)/100);
 assert.equal(dashboard.capital.my_planned_share,450000);
 assert.equal(dashboard.capital.personal_expenses_recorded,200);
 assert.equal(dashboard.capital.actual_paid_capital,null);
 assert.equal(dashboard.network.active_points,2);
 assert.equal(dashboard.network.top_points[0].name,'БаркЛай');
 assert.equal(dashboard.network.silent_points[0].name,'Точка без продаж');
 assert.equal(dashboard.strategy,null);
 assert.equal(dashboard.bsc,null);
 const strategy=call('GET','/api/business-founder/strategy',{token:signToken({role:'founder',id:1})});
 assert.equal(strategy.status,200);
 assert.ok(strategy.body.strategy.goal_2031>=1000);
 assert.equal(JSON.stringify(strategy.body).includes('79135554433'),false);
 assert.equal(JSON.stringify(dashboard).includes('79135554433'),false,'no customer phone in founder dashboard');
 assert.equal(JSON.stringify(dashboard).includes('password_hash'),false);
});

test('read-only founder and admin analytics are revision-aware, identity-scoped, and skip duplicate SQL',()=>{
 const first=getFounder(1);
 const snapshot=getCachedFounderDashboard(first,'30d');
 assert.strictEqual(getCachedFounderDashboard(first,'30d'),snapshot,
   'same founder/period and unchanged SQLite revision reuse full dashboard');
 const operations=getCachedOperationsCenter();
 assert.strictEqual(getCachedOperationsCenter(),operations,
   'admin operations share the same bounded read-only snapshot');
 const second=getFounder(2);
 const secondSnapshot=getCachedFounderDashboard(second,'30d');
 assert.notStrictEqual(secondSnapshot,snapshot,'personal finance cannot cross founder accounts');
 assert.equal(secondSnapshot.founder.id,2);
 assert.equal(snapshot.founder.id,1);
 assert.notEqual(secondSnapshot.capital.my_planned_share,snapshot.capital.my_planned_share);
 const alternate=getCachedFounderDashboard(first,'month');
 assert.notStrictEqual(alternate,snapshot,'periods have independent cache keys');
 // Simulate real purchases/expenses: any DB write must invalidate at once.
 db.prepare('INSERT INTO expenses(expense_date,category,amount,investor_name) VALUES(?,?,?,?)')
   .run('2026-10-31','Тест ревизии',17,first.full_name);
 const changed=getCachedFounderDashboard(first,'30d');
 assert.notStrictEqual(changed,snapshot,'a SQLite write invalidates without waiting for TTL');
 assert.notStrictEqual(getCachedOperationsCenter(),operations);
 assert.ok(changed.capital.personal_expenses_recorded>=snapshot.capital.personal_expenses_recorded+17);
});
test('default founder overview never calculates growth or BSC; explicit strategy shares a revision-aware result',()=>{
 const growth=require('./growth-plan'),weekly=require('./weekly-report');
 const originalGrowth=growth.buildGrowthPlanDashboard,originalBsc=weekly.getCachedWeeklyBsc;
 let growthCalls=0,bscCalls=0;
 growth.buildGrowthPlanDashboard=(...args)=>{growthCalls++;return originalGrowth(...args);};
 weekly.getCachedWeeklyBsc=(...args)=>{bscCalls++;return originalBsc(...args);};
 const now=new Date('2026-10-29T12:00:00Z');
 try{
   const a=collectFounderDashboard(getFounder(1),'30d',now);
   const b=collectFounderDashboard(getFounder(2),'month',now);
   assert.equal(a.strategy,null);assert.equal(b.bsc,null);
   assert.equal(growthCalls,0);assert.equal(bscCalls,0);
   const first=getCachedFounderStrategy(now);
   assert.ok(first.strategy.goal_2031>=1000);
   assert.ok(first.bsc);
   assert.strictEqual(getCachedFounderStrategy(now),first);
   assert.equal(growthCalls,1);assert.equal(bscCalls,1);
 }finally{
   growth.buildGrowthPlanDashboard=originalGrowth;
   weekly.getCachedWeeklyBsc=originalBsc;
 }
});

test('network metrics are shared across founders but capital and tasks stay private',()=>{
 const first=getFounder(1),second=getFounder(2);
 const fixedNow=new Date('2026-11-01T12:00:00Z');
 const a=collectFounderDashboard(first,'30d',fixedNow);
 const b=collectFounderDashboard(second,'30d',fixedNow);
 assert.notEqual(a.founder.id,b.founder.id);
 assert.strictEqual(a.sales,b.sales,'common network revenue is computed only once');
 assert.strictEqual(a.point_economics,b.point_economics);
 assert.equal(a.strategy,null);
 assert.equal(b.strategy,null);
 assert.equal(a.bsc,null);
 assert.equal(b.bsc,null);
 assert.strictEqual(a.operations,b.operations);
 assert.notStrictEqual(a.capital,b.capital,'personal capital must not be cached across accounts');
 assert.notStrictEqual(a.tasks,b.tasks,'task assignments remain account-specific');
 assert.equal(a.capital.my_planned_share,450000);
 assert.equal(b.capital.my_planned_share,350000);
 assert.ok(a.capital.personal_expenses.every(x=>!x.investor_name||x.investor_name===first.full_name));
 assert.ok(b.capital.personal_expenses.every(x=>!x.investor_name||x.investor_name===second.full_name));
 db.exec('SAVEPOINT shared_founder_revision');
 try {
   db.prepare('INSERT INTO expenses(expense_date,category,amount,investor_name) VALUES(?,?,?,?)')
     .run('2026-10-31','Cache version test',11,first.full_name);
   const after=collectFounderDashboard(first,'30d',fixedNow);
   assert.notStrictEqual(after.point_economics,a.point_economics,
     'any SQLite write invalidates shared read-only analytics');
   assert.ok(after.capital.personal_expenses_recorded>=a.capital.personal_expenses_recorded+11);
 }finally{db.exec('ROLLBACK TO shared_founder_revision; RELEASE shared_founder_revision');}
});

test('previous-period aggregation uses SQL without streaming full order history',()=>{
 const from='2026-10-01 00:00:00',to='2026-11-01 00:00:00';
 const expected=summarizeOrders(db.prepare(
   'SELECT total,refund_status,refunded_amount FROM orders WHERE status=? AND created_at>=? AND created_at<?'
 ).all('paid',from,to));
 assert.deepEqual(summarizePreviousPeriod(from,to),expected);
 // Verify partial and full refunds but roll test fixtures back so later
 // six-month history assertions see only the intended original paid order.
 db.exec('SAVEPOINT founder_previous_period_refunds');
 try {
 const insert=db.prepare(
   'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status,refund_status,refunded_amount,created_at) '+
   'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
 );
 insert.run('FOUNDER-PREV-REFUNDED','Тест','79999990111','БаркЛай','test-bark',230,230,'sbp','paid','refunded',230,'2026-10-30 08:00:00');
 insert.run('FOUNDER-PREV-PARTIAL','Тест','79999990111','БаркЛай','test-bark',360,360,'sbp','paid','partial',70,'2026-10-30 09:00:00');
 const revised=summarizeOrders(db.prepare(
   'SELECT total,refund_status,refunded_amount FROM orders WHERE status=? AND created_at>=? AND created_at<?'
 ).all('paid',from,to));
 assert.deepEqual(summarizePreviousPeriod(from,to),revised);
 } finally {
   db.exec('ROLLBACK TO founder_previous_period_refunds; RELEASE founder_previous_period_refunds');
 }
});
test('actual partial refunds keep positive revenue across founder and point reports',()=>{
 db.exec('SAVEPOINT founder_partial_refund_check');
 try {
  db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)')
    .run('founder-partial-salon','Салон с возвратом','Красноярск','🐾',1,0);
  const add=db.prepare(
   'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,'+
   'subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount,created_at) '+
   'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  add.run('FOUNDER-REF-PARTIAL','Тест','79990000000','Салон с возвратом','founder-partial-salon',
   500,500,'sbp','paid',0.15,'refunded',100,'2026-10-31 11:00:00');
  add.run('FOUNDER-REF-FULL','Тест','79990000000','Салон с возвратом','founder-partial-salon',
   500,500,'sbp','paid',0.15,'refunded',500,'2026-10-31 12:00:00');
  const d=collectFounderDashboard(getFounder(1),'30d',new Date('2026-11-01T12:00:00Z'));
  const point=d.point_economics.points.find(p=>p.point_id==='founder-partial-salon');
  assert.ok(point);
  assert.equal(point.period_revenue,400);
  assert.equal(point.period_orders,1);
  assert.equal(point.period_tax_est,28);
  assert.equal(d.network.top_points.find(p=>p.id==='founder-partial-salon').revenue,400);
  assert.equal(d.sales.revenue,1400,'the existing 1000 RUB order plus net 400 RUB');
  assert.equal(d.finance.revenue,d.sales.revenue);
  assert.equal(d.sales.last_six_months.find(row=>row.month==='2026-10').revenue,1400);
  assert.equal(summarizePreviousPeriod('2026-10-01 00:00:00','2026-11-01 00:00:00').revenue,1400);
 }finally{
  db.exec('ROLLBACK TO founder_partial_refund_check; RELEASE founder_partial_refund_check');
 }
});

test('founder counts ALL silent active salons, even past the previous 50-point ranking cutoff', () => {
 const founder=getFounder(1);
 for(let i=0;i<60;i++){
   db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)')
     .run('founder-silent-'+i,'Новая точка '+i,'Красноярск','🐾',1,0);
 }
 db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)')
   .run('founder-inactive','Удалённая тестовая точка','Красноярск','🐾',0,0);
 const dashboard=collectFounderDashboard(founder,'30d',new Date('2026-11-01T12:00:00Z'));
 const currentPoints=Number(db.prepare('SELECT COUNT(*) AS c FROM points WHERE active=1 AND COALESCE(is_hub,0)=0').get().c);
 assert.equal(dashboard.network.active_points,currentPoints);
 assert.equal(dashboard.network.silent_points_count,currentPoints-dashboard.network.sold_points_period);
 assert.ok(dashboard.network.silent_points_count>=60);
 assert.equal(dashboard.network.silent_points.length,7,'only list preview is capped');
 assert.equal(dashboard.network.silent_points.some(p=>p.name==='Удалённая тестовая точка'),false);
 assert.equal(dashboard.network.support_coverage.points.length,currentPoints,'support report is not capped at seven or fifty');
 assert.ok(dashboard.network.support_coverage.points.some(p=>p.id==='founder-silent-59'&&p.revenue===0&&p.missing_rub===2000&&!p.covered));
 assert.ok(!dashboard.network.support_coverage.points.some(p=>p.id==='founder-inactive'));
});

test('large founder period uses bounded batches and matches legacy revenue and profit',()=>{
  db.exec('SAVEPOINT founder_batched_sales_equivalence');
  try{
    const add=db.prepare(
      'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,'+
      'subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount,created_at) '+
      'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const total=587;
    for(let i=0;i<total;i++){
      const price=100+(i%17)*13;
      const returned=i%13===0?price:i%7===0?Math.round(price/5):null;
      add.run('FOUNDER-BATCH-'+i,'Test','70000000000','БаркЛай',
        i%5===0?'test-silent':'test-bark',
        price,price,'sbp','paid',i%11===0?null:0.15,
        returned===null?'none':'refunded',returned,
        '2026-10-31 '+String(Math.floor(i/60)%24).padStart(2,'0')+':'+
        String(i%5).padStart(2,'0')+':00');
    }
    const now=new Date('2026-11-01T12:00:00Z');
    const bounds=periodBounds('30d',now);
    const orders=db.prepare(
      'SELECT id,point_id,partner_id,total,commission_rate,refund_status,refunded_amount,created_at '+
      'FROM orders WHERE status=? AND created_at>=? AND created_at<?'
    ).all('paid',bounds.from,bounds.to);
    const legacySales=summarizeOrders(orders);
    const legacyFinance=estimatedEconomics(orders,bounds.date_from,bounds.date_to);
    const assumptions=getUnitEconomicsSettings().assumptions;
    const legacyPoints=buildPointEquipmentEconomics(db,assumptions,
      calculateUnitEconomics(assumptions),orders,bounds);
    const batched=collectFounderDashboard(getFounder(1),'30d',now);
    assert.deepEqual(
      {revenue:batched.sales.revenue,orders:batched.sales.orders,avg_check:batched.sales.avg_check},
      legacySales);
    assert.deepEqual(batched.finance,legacyFinance);
    assert.deepEqual(batched.point_economics,legacyPoints,
      'payout ledgers, missing COGS estimates, refunds and per-order tax must match');
    assert.ok(batched.point_economics.summary.total_points>=2);
    assert.equal(batched.point_economics.summary.profit_missing_item_orders>500,true);
    assert.ok(batched.sales.orders>400);
  }finally{
    db.exec('ROLLBACK TO founder_batched_sales_equivalence; RELEASE founder_batched_sales_equivalence');
  }
});

test('deactivating owner denies previously signed sessions and prevents Telegram login',()=>{
 const ownerSession=signToken({role:'founder',id:1});
 const adminSession=signToken({role:'admin',id:admin('super',1),adminRole:'super'});
 const result=call('PUT','/api/business-founders/:id',{
  token:adminSession,params:{id:'1'},
  body:{login:'aleksey-owner',active:false},
 });
 assert.equal(result.status,200);
 assert.equal(call('GET','/api/business-founder/me',{token:ownerSession}).status,401);
 assert.equal(call('GET','/api/business-founder/strategy',{token:ownerSession}).status,401);
 assert.equal(issueTelegramAccountSession(811122330,'founder'),null);
});
test('changing registered phone forces Telegram re-link',()=>{
 configureFounder(1,{login:'aleksey-owner',phone:'79135554433',active:true});
 db.prepare('UPDATE business_founders SET telegram_chat_id=? WHERE id=1').run('999888777');
 const r=configureFounder(1,{login:'aleksey-owner',phone:'79134443322',active:true});
 assert.equal(r.telegram_reconnect_required,true);
 assert.equal(getFounder(1).telegram_chat_id,null);
});
test('Krasnoyarsk month period starts at first local day with UTC offset',()=>{
 const t=periodBounds('month',new Date('2026-11-01T00:00:00Z'));
 assert.equal(t.date_from,'2026-11-01');
 assert.equal(t.from,'2026-10-31 17:00:00');
});


test('six-month founder sales keep the same net figures with one grouped SQL query', () => {
  const d = collectFounderDashboard(getFounder(1),'30d',new Date('2026-11-01T12:00:00Z'));
  assert.equal(d.sales.last_six_months.length,6);
  const october=d.sales.last_six_months.find(row => row.month==='2026-10');
  assert.deepEqual(october,{month:'2026-10',revenue:1000,orders:1,avg_check:1000});
  const november=d.sales.last_six_months.find(row => row.month==='2026-11');
  assert.deepEqual(november,{month:'2026-11',revenue:0,orders:0,avg_check:0});
});

test('founder-only receipt drilldown paginates sales and excludes customer personal data',()=>{
  const founderToken=signToken({role:'founder',id:1});
  const adminToken=signToken({role:'admin',id:admin('super',1),adminRole:'super'});
  const endpoint='/api/business-founder/point-orders';
  const query={point_id:'test-bark',period:'year',page:'0'};
  assert.equal(call('GET',endpoint,{query}).status,401);
  assert.equal(call('GET',endpoint,{token:adminToken,query}).status,401);
  assert.equal(call('GET',endpoint,{token:founderToken,query:{...query,period:'all'}}).status,400);
  assert.equal(call('GET',endpoint,{token:founderToken,query:{...query,page:'-1'}}).status,400);
  assert.equal(call('GET',endpoint,{token:founderToken,query:{...query,point_id:'missing'}}).status,404);
  const insert=db.prepare(
    'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,'+
    'subtotal,total,payment_method,status,commission_rate,created_at) '+
    'VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  );
  for(let i=0;i<22;i++)insert.run('FOUNDER-DETAIL-'+i,'Личный покупатель',
    '79998887777','БаркЛай','test-bark',250,250,'sbp','paid',0.15,
    '2026-11-01 13:'+String(i).padStart(2,'0')+':00');
  const first=call('GET',endpoint,{token:founderToken,query});
  assert.equal(first.status,200);
  assert.equal(first.body.point.name,'БаркЛай');
  assert.equal(first.body.orders.length,20);
  assert.equal(first.body.has_more,true);
  assert.equal(first.body.page,0);
  assert.equal(first.body.orders[0].number,'FOUNDER-DETAIL-21');
  const next=call('GET',endpoint,{token:founderToken,
    query:{...query,page:'1'}});
  assert.equal(next.status,200);
  assert.equal(next.body.orders.length,3);
  assert.equal(next.body.has_more,false);
  assert.equal(next.body.page,1);
  const raw=JSON.stringify({first:first.body,next:next.body});
  assert.doesNotMatch(raw,/79998887777|79135554433|Личный покупатель/);
  assert.doesNotMatch(raw,/password_hash|customer_phone|customer_name|yookassa_payment_id/);
  assert.ok(first.body.orders.every(order=>Number.isFinite(order.founder_profit_est)));
  assert.ok(first.body.orders.every(order=>order.items_missing));
});


test('founder ranking reuses bounded paid sales and one live owner-rate snapshot',()=>{
  const now=new Date('2026-12-23T12:00:00Z'),bounds=periodBounds('30d',now);
  db.exec('SAVEPOINT founder_rank_reuse');
  const original=db.prepare,sql=[];
  try{
    const addPoint=original.call(db,'INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)');
    for(const [id,name,active,hub] of [
      ['rank-reuse-a','Rank A',1,0],['rank-reuse-b','Rank B',1,0],
      ['rank-reuse-silent','Rank Silent',1,0],['rank-reuse-hub','Rank Hub',1,1],
      ['rank-reuse-inactive','Rank Inactive',0,0],
    ])addPoint.run(id,name,'Test','P',active,hub);
    const add=original.call(db,
      'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    function sale(code,point,total,status,refund,returned,created){
      add.run('RANK-REUSE-'+code,'Test','70000000000',point||'Other',point,total,total,'sbp',status,0.15,refund,returned,created);
    }
    const last='2026-12-22 09:00:00';
    sale('a-start','rank-reuse-a',400,'paid','none',0,bounds.from);
    sale('a-partial','rank-reuse-a',700,'paid','refunded',100,last);
    sale('a-full','rank-reuse-a',500,'paid','refunded',500,'2026-12-22 10:00:00');
    sale('a-end','rank-reuse-a',4000,'paid','none',0,bounds.to);
    sale('a-future','rank-reuse-a',5000,'paid','none',0,'2026-12-24 09:00:00');
    sale('a-pending','rank-reuse-a',3000,'pending','none',0,'2026-12-22 11:00:00');
    sale('b','rank-reuse-b',1000,'paid','none',0,'2026-12-01 09:00:00');
    sale('hub','rank-reuse-hub',7000,'paid','none',0,last);
    sale('inactive','rank-reuse-inactive',6000,'paid','none',0,last);
    sale('unassigned',null,5000,'paid','none',0,last);
    db.prepare=function(q){sql.push(String(q));return Reflect.apply(original,this,[q]);};
    const d=collectFounderDashboard(getFounder(1),'30d',now);
    const top=d.network.top_points.filter(p=>p.id.startsWith('rank-reuse-'));
    assert.deepEqual(top.map(p=>({id:p.id,revenue:p.revenue,orders:p.orders,last_sale:p.last_sale})),[
      {id:'rank-reuse-a',revenue:1000,orders:2,last_sale:last},
      {id:'rank-reuse-b',revenue:1000,orders:1,last_sale:'2026-12-01 09:00:00'},
    ]);
    const active=original.call(db,'SELECT COUNT(*) AS n FROM points WHERE active=1 AND COALESCE(is_hub,0)=0').get().n;
    assert.equal(d.network.active_points,active);
    assert.equal(d.network.silent_points_count,active-d.network.sold_points_period);
    const p=d.point_economics.points.find(p=>p.point_id==='rank-reuse-a');
    assert.equal(p.period_revenue,1000);
    assert.equal(p.period_orders,2);
    assert.ok(!sql.some(q=>/SELECT point_id,MAX\(CASE WHEN/.test(q)),'ranking must not rescan order history');
    assert.equal(sql.filter(q=>/SELECT point_id,\s*commission_rate FROM salon_owners WHERE/.test(q)).length,1,
      'economics and finance reuse the same owner-rate snapshot');
  }finally{
    db.prepare=original;
    db.exec('ROLLBACK TO founder_rank_reuse; RELEASE founder_rank_reuse');
  }
});


test('monthly support coverage includes every active retail point, exact boundary and net paid refunds',()=>{
  const now=new Date('2026-12-19T12:00:00Z');
  const bounds=periodBounds('month',now);
  db.exec('SAVEPOINT founder_support_coverage');
  const original=db.prepare,sql=[];
  try{
    const addPoint=original.call(db,'INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)');
    for(const [id,active,hub] of [['zero',1,0],['under',1,0],['exact',1,0],['above',1,0],['inactive',0,0],['hub',1,1]]){
      addPoint.run('support-'+id,'Support '+id,'Test','P',active,hub);
    }
    const add=original.call(db,
      'INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,subtotal,total,payment_method,status,commission_rate,refund_status,refunded_amount,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    function sale(code,point,total,status='paid',refund='none',returned=0,created='2026-12-18 10:00:00'){
      add.run('SUPPORT-COVERAGE-'+code,'Test','70000000000',point,'support-'+point,total,total,'sbp',status,0.15,refund,returned,created);
    }
    sale('under','under',1999.99);
    sale('exact','exact',2500,'paid','refunded',500);
    sale('above','above',2600.5);
    sale('pending','zero',5000,'pending');
    sale('full-refund','zero',3000,'paid','refunded',3000);
    sale('old','zero',1000,'paid','none',0,'2026-11-25 10:00:00');
    sale('future','zero',4000,'paid','none',0,bounds.to);
    sale('inactive','inactive',6000);
    sale('hub','hub',7000);
    db.prepare=function(q){sql.push(String(q));return Reflect.apply(original,this,[q]);};
    const founder=getFounder(1);
    const d=collectFounderDashboard(founder,'month',now);
    const coverage=d.network.support_coverage;
    assert.equal(coverage.threshold_rub,2000);
    assert.equal(coverage.period,'month');
    assert.equal(coverage.date_from,'2026-12-01');
    assert.equal(coverage.total_points,d.network.active_points);
    assert.equal(coverage.covered_points+coverage.below_target_points,coverage.total_points);
    assert.deepEqual(coverage.points.filter(p=>p.id.startsWith('support-')).map(p=>[p.id,p.revenue,p.covered,p.missing_rub]),[
      ['support-zero',0,false,2000],['support-under',1999.99,false,0.01],
      ['support-exact',2000,true,0],['support-above',2600.5,true,0],
    ]);
    assert.ok(!sql.some(q=>/support_coverage/i.test(q)));
    const rolling=collectFounderDashboard(founder,'30d',now).network.support_coverage;
    assert.equal(rolling.period,'30d');
    assert.equal(rolling.points.find(p=>p.id==='support-zero').revenue,1000);
    assert.equal(collectFounderDashboard(founder,'year',now).network.support_coverage,null,
      'do not compare annual sales to a monthly target');
  }finally{
    db.prepare=original;
    db.exec('ROLLBACK TO founder_support_coverage; RELEASE founder_support_coverage');
  }
});
