'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-point-economics-'));
process.env.DATA_DIR=dir;
const db=require('./db');
const {signToken}=require('./auth');
const {registerPointEquipmentRoutes}=require('./routes-point-equipment');
const {registerEconomicsRoutes}=require('./routes-economics');
const {registerBusinessFounderRoutes}=require('./routes-business-founders');
const {registerOwnerRoutes}=require('./routes-owners');
const {getUnitEconomicsSettings,calculateUnitEconomics}=require('./unit-economics');
const {
  normalizePointEquipment,getPointEquipment,savePointEquipment,
  buildPointEquipmentEconomics,
}=require('./point-equipment');

const router={},routes=new Map();
for(const method of ['get','put','post','delete']){
  router[method]=(url,handler)=>routes.set(method.toUpperCase()+' '+url,handler);
}
registerPointEquipmentRoutes(router);
registerEconomicsRoutes(router);
registerBusinessFounderRoutes(router);
registerOwnerRoutes(router);
async function request(method,route,actor=null,body={},params={},query={}){
  const handler=routes.get(method+' '+route);
  assert.ok(handler,'Route exists: '+method+' '+route);
  const res={status:null,headers:{},body:null,
    setHeader(k,v){this.headers[k]=v;},
    writeHead(status){this.status=status;return this;},
    end(body){this.body=JSON.parse(body);},
  };
  const token=actor?signToken(actor):'';
  await handler({headers:{authorization:token?'Bearer '+token:''}},res,
    {body,params,query});
  return res;
}
const superId=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,full_name,role,active) VALUES(?,?,?,?,1)'
).run('point-econ-super','hash','Test Super','super').lastInsertRowid);
const normalId=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,full_name,role,active) VALUES(?,?,?,?,1)'
).run('point-econ-admin','hash','Test Admin','admin').lastInsertRowid);
const superActor={id:superId,role:'admin',adminRole:'super',login:'point-econ-super'};
const normalActor={id:normalId,role:'admin',adminRole:'admin',login:'point-econ-admin'};
function newPoint(id){
  db.prepare(
    'INSERT INTO points(id,name,addr,icon,city_id,active,is_hub) VALUES(?,?,?,?,?,1,0)'
  ).run(id,'Точка '+id,'Красноярск, тестовый адрес 1','🐾','krsk');
}
for(const id of ['econ-none','econ-large','econ-small','econ-shelf','econ-unknown'])newPoint(id);
function paidOrder(code,pointId,total,{refund=null,status='paid'}={}){
  db.prepare(`INSERT INTO orders(
    order_code,customer_name,customer_phone,pickup_point,point_id,
    subtotal,total,payment_method,status,refund_status,refunded_amount
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(code,'Покупатель','79139000001',
    'Тестовая точка',pointId,total,total,'sbp',status,
    refund===null?'none':refund===total?'refunded':'partially_refunded',
    refund);
}

test('legacy reserves of 1.5% each are ignored in all unit-economics calculations',()=>{
  const assumptions={...getUnitEconomicsSettings().assumptions,
    average_order_value:1310,writeoffs_percent:1.5,bonuses_it_percent:1.5,
    manager_commission_percent:7,manager_launch_bonus:2000};
  const unit=calculateUnitEconomics(assumptions);
  assert.equal(unit.costs_per_order.writeoffs,0);
  assert.equal(unit.costs_per_order.bonuses_it,0);
  assert.equal(unit.costs_per_order.manager_commission,0);
  assert.equal(unit.launch_investment,assumptions.launch_cost);
  const point=buildPointEquipmentEconomics(db,assumptions,unit);
  assert.equal(point.model_contribution_margin_percent,
    Math.round((unit.contribution_margin_percent+
      assumptions.tax_percent-7)*100)/100);
  assert.equal(point.profit_disclaimer.includes('временно отключены (0%)'),true);
  assert.equal(unit.total_variable_costs_per_order,
    Math.round((unit.product_cost_per_order+
      Object.values(unit.costs_per_order).reduce((sum,c)=>sum+c,0))*100)/100);
});

test('launch equipment validator keeps fixed stand prices, zero cost and custom shelf cost',()=>{
  assert.deepEqual(normalizePointEquipment({type:'none'}).cost,0);
  assert.equal(normalizePointEquipment({type:'large_stand'}).cost,5000);
  assert.equal(normalizePointEquipment({type:'small_stand'}).cost,2500);
  assert.equal(normalizePointEquipment({type:'shelf',shelf_cost:700}).cost,700);
  assert.equal(normalizePointEquipment({type:'shelf',shelf_cost:0}).cost,0);
  for(const input of [{type:'large_stand',shelf_cost:10},{type:'shelf'},
    {type:'shelf',shelf_cost:-1},{type:'shelf',shelf_cost:3.5},
    {type:'unknown'},{type:''},{type:'none',shelf_cost:100}])
    assert.throws(()=>normalizePointEquipment(input),/стоимост|оснащен|полки|вид/i);
});

test('historical points stay unknown, saving change logs and skips duplicate no-op',()=>{
  assert.equal(getPointEquipment(db,'econ-unknown').type,null);
  const actor={id:superId,login:'point-econ-super'};
  for(const [point,type,shelf_cost] of [
    ['econ-none','none',undefined],
    ['econ-large','large_stand',undefined],
    ['econ-small','small_stand',undefined],
    ['econ-shelf','shelf',700],
  ]){
    const changed=savePointEquipment(db,point,{type,shelf_cost},actor);
    assert.equal(changed.changed,true);
  }
  assert.equal(savePointEquipment(db,'econ-small',{type:'small_stand'},actor).changed,false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM point_launch_equipment_log").get().n,4);
  const changed=savePointEquipment(db,'econ-small',{type:'none'},actor);
  assert.equal(changed.cost,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM point_launch_equipment_log").get().n,5);
  assert.equal(db.prepare("SELECT previous_type,new_type FROM point_launch_equipment_log ORDER BY id DESC LIMIT 1").get().previous_type,'small_stand');
  assert.throws(()=>savePointEquipment(db,'nonexistent',{type:'none'},actor),/Точка не найдена/);
});

test('admin may set equipment; salon owner and manager cannot access internal investment data',async()=>{
  const base='/api/points/:id/launch-equipment',p={id:'econ-unknown'};
  assert.equal((await request('GET',base,null,{},p)).status,401);
  assert.equal((await request('GET',base,{role:'owner',id:77}, {},p)).status,401);
  assert.equal((await request('GET','/api/points/launch-equipment',{role:'manager',id:99})).status,401);
  assert.equal((await request('PUT',base,normalActor,{equipment:{type:'large_stand',shelf_cost:19}},p)).status,400);
  assert.equal((await request('PUT',base,normalActor,{equipment:{type:'none'}},p)).status,200);
  const info=await request('GET',base,normalActor,{},p);
  assert.equal(info.status,200);
  assert.equal(info.body.equipment.cost,0);
  // Even a superadmin must not have a point-economics endpoint. Only the
  // authenticated business-founder dashboard is allowed to return the model.
  assert.equal(routes.has('GET /api/economics/point-launch'),false);
});

test('per-point economics matches equipment cost and avoids double-booking actual expenses',()=>{
  const a=getUnitEconomicsSettings().assumptions;
  const unit=calculateUnitEconomics(a);
  paidOrder('ECO-SALE-A','econ-none',1000);
  paidOrder('ECO-SALE-B','econ-none',250,{refund:50});
  paidOrder('ECO-SALE-C','econ-small',750);
  paidOrder('ECO-SALE-FULL','econ-small',500,{refund:500});
  const orders=db.prepare(
    "SELECT point_id,total,refund_status,refunded_amount FROM orders WHERE status='paid'"
  ).all();
  const data=buildPointEquipmentEconomics(db,a,unit,orders);
  const byId=Object.fromEntries(data.points.map(x=>[x.point_id,x]));
  assert.equal(byId['econ-none'].estimated_launch_cost,null,
    'a salon without equipment or tracked starting stock must not inherit fictional overhead');
  assert.equal(byId['econ-large'].estimated_launch_cost,5000,
    'the existing large stand costs only 5,000 RUB; no fictitious 15,000 overhead');
  assert.equal(byId['econ-small'].estimated_launch_cost,null,
    'previous test changed this point to none; no initial fill was recorded');
  assert.equal(byId['econ-shelf'].estimated_launch_cost,700,
    'a 700 RUB shelf must not inherit an extra 15,000 RUB');
  assert.equal(byId['econ-none'].estimated_investment,null);
  assert.equal(byId['econ-large'].estimated_investment,5000,
    'a test point with no manager and no shipments has only the known equipment cost');
  assert.equal(byId['econ-unknown'].estimated_investment,null,
    'a point configured to none with no start deliveries has an unknown budget');
  assert.equal(byId['econ-none'].period_revenue,1200);
  assert.equal(byId['econ-none'].period_tax_est,84,
    '7% of 1,000 RUB paid + 200 RUB after partial refund');
  assert.equal(byId['econ-none'].estimated_period_contribution,
    Math.round((byId['econ-none'].estimated_period_contribution_before_tax-84)*100)/100,
    '7% is deducted once from contribution, not added to existing 6%');
  assert.equal(byId['econ-small'].period_revenue,750);
  assert.equal(byId['econ-small'].period_tax_est,52.5,
    'a fully refunded 500 RUB order contributes no modeled tax');
  assert.equal(data.summary.period_tax_est,136.5,
    'network tax is the sum of individual point tax liabilities');
  assert.equal(data.model_tax_rate_percent,7);
  assert.equal(byId['econ-none'].partner_paid,0);
  assert.equal(byId['econ-none'].owner_paid,0);
  assert.ok(Number.isFinite(byId['econ-none'].founder_profit_est),
    'founders see estimated earnings after commission liabilities and tax');
  assert.ok(Number.isFinite(data.summary.founder_profit_est));
  assert.equal(data.summary.founder_profit_est,
    Math.round(data.points.reduce((sum,row)=>sum+row.founder_profit_est,0)*100)/100);
  assert.equal(byId['econ-small'].period_orders,1);
  assert.ok(data.profit_disclaimer.includes('НЕ фактическая прибыль'));
  const expensesBefore=db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n;
  savePointEquipment(db,'econ-large',{type:'none'},{id:superId,login:'point-econ-super'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n,expensesBefore);
  assert.equal(db.prepare('SELECT SUM(cost) AS total FROM point_launch_equipment').get().total,700);
});

test('7% modeled tax is rounded per net paid order and replaces the old model rate',()=>{
  const orders=[
    {point_id:'econ-none',total:1.03,refund_status:'none',refunded_amount:0},
    {point_id:'econ-none',total:1.03,refund_status:'none',refunded_amount:0},
    {point_id:'econ-none',total:1.03,refund_status:'none',refunded_amount:0},
    {point_id:'econ-none',total:10,refund_status:'partially_refunded',refunded_amount:5},
    {point_id:'econ-none',total:30,refund_status:'refunded',refunded_amount:30},
  ];
  const assumptions=getUnitEconomicsSettings().assumptions;
  const point=(raw)=>{
    const model=buildPointEquipmentEconomics(db,raw,calculateUnitEconomics(raw),orders);
    return model.points.find(row=>row.point_id==='econ-none');
  };
  const normal=point(assumptions);
  assert.equal(normal.period_revenue,8.09);
  assert.equal(normal.period_orders,4);
  assert.equal(normal.period_tax_est,0.56,
    'three 1.03 RUB orders round to 0.07 each, and the partial refund has 0.35 tax');
  assert.equal(normal.estimated_period_contribution,
    Math.round((normal.estimated_period_contribution_before_tax-0.56)*100)/100);
  const otherTaxAssumptions={...assumptions,tax_percent:17};
  const differentOriginalRate=point(otherTaxAssumptions);
  assert.equal(differentOriginalRate.period_tax_est,0.56);
  assert.equal(differentOriginalRate.estimated_period_contribution,
    normal.estimated_period_contribution,
    'existing modeled tax is replaced, never supplemented by an extra 7%');
});

test('partially refunded status from live refund API preserves net point revenue',()=>{
  const assumptions=getUnitEconomicsSettings().assumptions;
  const orders=[
    {point_id:'econ-none',total:500,refund_status:'refunded',refunded_amount:100},
    {point_id:'econ-none',total:100,refund_status:'refunded',refunded_amount:100},
    {point_id:'econ-none',total:200,refund_status:'refunded',refunded_amount:null},
  ];
  const model=buildPointEquipmentEconomics(db,assumptions,calculateUnitEconomics(assumptions),orders);
  const point=model.points.find(p=>p.point_id==='econ-none');
  assert.equal(point.period_revenue,400);
  assert.equal(point.period_orders,1);
  assert.equal(point.period_tax_est,28);
});

test('no-stand launch counts only approved initial goods and bonus, excluding future restocks',()=>{
  const id=Number(db.prepare(
    "INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active) VALUES(?,?,?,?,?,1)"
  ).run('MGR-ECON-START','manager-econ-start','hash','Менеджер','79130000031').lastInsertRowid);
  db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES(?,?,?,?)')
    .run(id,'econ-none','Точка econ-none','Груминг');
  const productId=Number(db.prepare(
    'INSERT INTO products(slug,name,category,icon,desc,comp) VALUES(?,?,?,?,?,?)'
  ).run('point-launch-initial-items','Первый товар','treats','🐾','Тест','[]').lastInsertRowid);
  const insertVariant=db.prepare(
    'INSERT INTO product_variants(product_id,weight,price,cost_price) VALUES(?,?,?,?)'
  );
  const known=Number(insertVariant.run(productId,'50 г',300,120).lastInsertRowid);
  const other=Number(insertVariant.run(productId,'100 г',360,170).lastInsertRowid);
  const missing=Number(insertVariant.run(productId,'1 шт',200,null).lastInsertRowid);
  const shipment=(when,items,status='approved')=>{
    const movementId=Number(db.prepare(
      'INSERT INTO stock_movements(manager_id,point_id,city_id,status,reported_at) VALUES(?,?,?,?,?)'
    ).run(id,'econ-none','krsk',status,when).lastInsertRowid);
    for(const [variant,qty] of items) db.prepare(
      'INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(?,?,?)'
    ).run(movementId,variant,qty);
  };
  shipment('2026-09-01 09:00:00',[[known,4],[missing,2]]);
  shipment('2026-09-15 09:00:00',[[other,2]]);
  shipment('2099-01-01 09:00:00',[[known,100]]);
  shipment('2026-08-01 09:00:00',[[known,100]],'rejected');

  const assumptions=getUnitEconomicsSettings().assumptions;
  const unit=calculateUnitEconomics(assumptions);
  const data=buildPointEquipmentEconomics(db,assumptions,unit);
  const point=data.points.find(row=>row.point_id==='econ-none');
  assert.equal(point.initial_goods_known_value,820);
  assert.equal(point.initial_goods_missing_cost_qty,2);
  assert.equal(point.initial_goods_missing_cost_variants,1);
  assert.equal(point.initial_goods_estimated_value,200,'two items at 200 RUB retail / 2');
  assert.equal(point.initial_goods_total_estimate,1020);
  assert.equal(point.estimated_launch_cost,1020);
  assert.equal(point.estimated_investment,1020,
    'must include initial goods without a manager launch bonus');
  assert.equal(point.launch_manager_bonus,0);
  assert.equal(point.estimated_investment_uses_fallback,true);
  assert.equal(point.estimated_investment_incomplete,false,
    'retail-priced inventory can be valued without a recorded purchase price');
  assert.ok(data.assumption.includes('15 000 ₽'));
});

test('launch math counts actual stands and first fill and splits referral bonuses by role',()=>{
  const managerId=Number(db.prepare(
    "INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active) VALUES(?,?,?,?,?,1)"
  ).run('MGR-REFERRAL-LAUNCH','manager-referral-launch','hash','Менеджер бонусов','79130000441').lastInsertRowid);
  const groomerId=Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id) VALUES(?,?,?,?,?,?,?)'
  ).run('GR-ECON-REF','groomer-econ-ref','hash','Пригласивший грумер','79130000442','Точка econ-none','econ-none').lastInsertRowid);
  const ownerId=Number(db.prepare(
    'INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id) VALUES(?,?,?,?,?)'
  ).run('owner-econ-ref','hash','Пригласивший владелец','79130000443','econ-none').lastInsertRowid);

  const groomerPoint='econ-ref-groomer',ownerPoint='econ-ref-owner';
  newPoint(groomerPoint);newPoint(ownerPoint);
  savePointEquipment(db,groomerPoint,{type:'large_stand'},{id:superId,login:'point-econ-super'});
  savePointEquipment(db,ownerPoint,{type:'small_stand'},{id:superId,login:'point-econ-super'});
  for(const pointId of [groomerPoint,ownerPoint]){
    db.prepare('INSERT INTO manager_points(manager_id,point_id,point_name,point_type) VALUES(?,?,?,?)')
      .run(managerId,pointId,'Точка '+pointId,'Груминг');
  }
  db.prepare('INSERT INTO point_referrals(point_id,point_name,role,recipient_id,recipient_code,amount,source) VALUES(?,?,?,?,?,?,?)')
    .run(groomerPoint,'Точка '+groomerPoint,'partner',groomerId,'GR-ECON-REF',1000,'test');
  db.prepare('INSERT INTO point_referrals(point_id,point_name,role,recipient_id,recipient_code,amount,source) VALUES(?,?,?,?,?,?,?)')
    .run(ownerPoint,'Точка '+ownerPoint,'owner',ownerId,'OWN-ECON-REF',1000,'test');

  const productId=Number(db.prepare('INSERT INTO products(slug,name,category,icon,desc,comp) VALUES(?,?,?,?,?,?)')
    .run('point-referral-stock','Себестоимость старта','treats','🐾','Тест','[]').lastInsertRowid);
  const variantId=Number(db.prepare('INSERT INTO product_variants(product_id,weight,price,cost_price) VALUES(?,?,?,?)')
    .run(productId,'100 г',300,100).lastInsertRowid);
  for(const [pointId,qty] of [[groomerPoint,3],[ownerPoint,4]]){
    const id=Number(db.prepare(
      'INSERT INTO stock_movements(manager_id,point_id,city_id,status,reported_at) VALUES(?,?,?,?,?)'
    ).run(managerId,pointId,'krsk','approved','2026-09-01 08:00:00').lastInsertRowid);
    db.prepare('INSERT INTO stock_movement_items(movement_id,variant_id,qty) VALUES(?,?,?)')
      .run(id,variantId,qty);
  }
  paidOrder('ECO-REF-GROOMER-PAID',groomerPoint,250);
  paidOrder('ECO-REF-OWNER-PAID',ownerPoint,250);
  const a=getUnitEconomicsSettings().assumptions;
  const model=buildPointEquipmentEconomics(db,a,calculateUnitEconomics(a));
  const g=model.points.find(p=>p.point_id===groomerPoint);
  const o=model.points.find(p=>p.point_id===ownerPoint);
  assert.equal(g.estimated_launch_cost,5300);
  assert.equal(g.launch_manager_bonus,0);
  assert.equal(g.launch_groomer_bonus,1000);
  assert.equal(g.launch_owner_bonus,0);
  assert.equal(g.estimated_investment,6300);
  assert.equal(g.estimated_investment_incomplete,false);
  const modeledNetPerOrder=Math.round(calculateUnitEconomics(a).revenue_per_order*
    model.model_contribution_margin_percent)/100;
  assert.equal(g.estimated_orders_to_payback,Math.ceil(g.estimated_investment/modeledNetPerOrder),
    'forecast payback must use the adjusted 7% tax, not the old default 6%');
  assert.equal(o.estimated_launch_cost,2900);
  assert.equal(o.launch_manager_bonus,0);
  assert.equal(o.launch_groomer_bonus,0);
  assert.equal(o.launch_owner_bonus,1000);
  assert.equal(o.estimated_investment,3900);
  assert.equal(o.estimated_investment_incomplete,false);
  assert.equal(g.launch_bonus_total,1000);
  assert.equal(o.launch_bonus_total,1000);
  assert.ok(model.summary.launch_groomer_bonus>=1000);
  assert.ok(model.summary.launch_owner_bonus>=1000);
  assert.ok(model.summary.incomplete_launch_points>=1,
    'points lacking initial movements are marked incomplete rather than filled from current stock');
});

test('point stock value uses positive physical qty and current variant purchase cost',()=>{
  const id=Number(db.prepare('INSERT INTO products(slug,name,category,icon,desc,comp) VALUES(?,?,?,?,?,?)')
    .run('point-economics-stock','Товар для теста','treats','🐾','Тест','[]').lastInsertRowid);
  function variant(weight,cost){
    return Number(db.prepare('INSERT INTO product_variants(product_id,weight,price,cost_price) VALUES(?,?,?,?)')
      .run(id,weight,500,cost).lastInsertRowid);
  }
  const priced=variant('50 г',120.5),free=variant('1 шт',0),
    missing=variant('100 г',null),extra=variant('2 шт',80);
  function setStock(pointId,variantId,qty){
    db.prepare('INSERT INTO stock(point_id,variant_id,qty) VALUES(?,?,?)')
      .run(pointId,variantId,qty);
  }
  setStock('econ-none',priced,3);
  setStock('econ-none',free,4);
  setStock('econ-none',missing,2);
  setStock('econ-large',extra,1);
  setStock('econ-shelf',extra,-5); // Invalid historical corrections must not count.
  const assumptions=getUnitEconomicsSettings().assumptions;
  const unit=calculateUnitEconomics(assumptions);
  const result=buildPointEquipmentEconomics(db,assumptions,unit);
  const rows=Object.fromEntries(result.points.map(p=>[p.point_id,p]));
  assert.equal(rows['econ-none'].inventory_qty,9);
  assert.equal(rows['econ-none'].inventory_known_value,361.5);
  assert.equal(rows['econ-none'].inventory_estimated_value,500,
    'missing cost defaults to 50% of the 500 RUB retail price per unit');
  assert.equal(rows['econ-none'].inventory_valuation,861.5);
  assert.equal(rows['econ-none'].inventory_missing_cost_qty,2);
  assert.equal(rows['econ-none'].inventory_missing_cost_variants,1);
  assert.equal(rows['econ-large'].inventory_valuation,80);
  assert.equal(rows['econ-shelf'].inventory_qty,0);
  assert.equal(rows['econ-shelf'].inventory_valuation,0);
  assert.ok(result.summary.inventory_qty>=10);
  assert.ok(result.summary.inventory_known_value>=441.5);
  assert.equal(result.summary.inventory_estimated_value,500);
  assert.ok(result.summary.inventory_valuation>=941.5);
  assert.match(result.inventory_disclaimer,/консигнации/);
  const expenses=db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n;
  buildPointEquipmentEconomics(db,assumptions,unit);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n,expenses);
});
test('founder-only boardroom receives all point economics, owners see no cost basis',async()=>{
  const id=Number(db.prepare('SELECT id FROM business_founders ORDER BY id LIMIT 1').get().id);
  db.prepare(
    "UPDATE business_founders SET login='econ-founder',phone='79131000001',password_hash='hash',active=1 WHERE id=?"
  ).run(id);
  const actor={id,role:'founder',login:'econ-founder'};
  const privateResult=await request('GET','/api/business-founder/dashboard',actor,{}, {}, {period:'30d'});
  assert.equal(privateResult.status,200,JSON.stringify(privateResult.body).slice(0,200));
  const info=privateResult.body.point_economics;
  assert.ok(info?.points?.length>=5);
  assert.ok(info.points.some(p=>p.point_id==='econ-none'));
  assert.ok(Number.isFinite(info.summary.estimated_period_contribution));
  assert.ok(Number.isFinite(info.summary.founder_profit_est));
  for(const field of ['partner_paid','partner_pending','owner_paid','owner_pending','founder_profit_est'])
    assert.ok(Object.hasOwn(info.points[0],field),'founder per-point finance field present: '+field);
   assert.equal(info.points.find(p=>p.point_id==='econ-none').inventory_known_value,361.5);
   assert.equal(info.points.find(p=>p.point_id==='econ-none').inventory_valuation,861.5);
   assert.ok(info.summary.inventory_valuation>=941.5);
  assert.equal((await request('GET','/api/business-founder/dashboard',normalActor)).status,401);
  const ownerId=Number(db.prepare(
    'INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id) VALUES(?,?,?,?,?)'
  ).run('salon-owner-econ','hash','Владелец','79131000002','econ-none').lastInsertRowid);
  const ownerActor={id:ownerId,role:'owner',login:'salon-owner-econ'};
  const ownerRes=await request('GET','/api/owner/dashboard',ownerActor);
  assert.equal(ownerRes.status,200,ownerRes.body?.error);
  assert.equal(ownerRes.body.point.id,'econ-none');
  assert.equal(ownerRes.body.totals.revenue,1200);
  const json=JSON.stringify(ownerRes.body);
  for(const field of ['estimated_investment','estimated_period_contribution',
    'equipment_prices','point_launch_equipment','model_contribution_margin_percent',
     'inventory_valuation','inventory_known_value','inventory_missing_cost_qty',
     'founder_profit_est','partner_paid','owner_pending','profit_cogs_est'])
    assert.equal(json.includes(field),false,'owner cannot see internal cost: '+field);
});
test('point economics UI exists only in the company founder dashboard',()=>{
  const founder=fs.readFileSync(path.join(__dirname,'../public/miniapp-founder.js'),'utf8');
  const admin=fs.readFileSync(path.join(__dirname,'../public/taiga-admin.html'),'utf8');
  const salon=fs.readFileSync(path.join(__dirname,'../public/taiga-owner.html'),'utf8');
  const editor=fs.readFileSync(path.join(__dirname,'../public/admin-point-equipment.js'),'utf8');
  assert.match(founder,/Экономика каждой точки/);
  assert.match(founder,/Товар на точках по закупке/);
  assert.match(founder,/estimated_investment_incomplete/);
  assert.match(founder,/initial_goods_total_estimate/);
  assert.match(founder,/inventory_estimated_value/);
  assert.match(founder,/Без закупочной цены/);
  assert.match(founder,/Налог 7%/);
  for(const label of ['Грумеру выплачено','Грумеру к выплате',
    'Владельцу выплачено','Владельцу к выплате','Прибыль собственников',
    'founderProfit','refundReview'])
    assert.ok(founder.includes(label),'founder view must show '+label);
  assert.match(founder,/Вклад после налога/);
  assert.match(founder,/period_tax_est/);
  for(const part of ['launch_groomer_bonus','launch_owner_bonus',
    'Бонус грумеру','Бонус владельцу','founder-point-econ-mobile','Итого запуск'])
    assert.ok(founder.includes(part),'founder UI should separate partner referral components: '+part);
  assert.doesNotMatch(founder,/Бонус менеджеру|Разовые бонусы менеджерам/);
  assert.match(founder,/250 ₽\/ч/);
  assert.doesNotMatch(admin,/point-economics-card|point-economics-body|\/api\/economics\/point-launch/);
  assert.doesNotMatch(editor,/renderEconomics|\/api\/economics\/point-launch/);
  assert.doesNotMatch(salon,/point_economics|estimated_investment/);
});
test('initial delivery valuation uses indexed first-sale seeks and keeps historical amounts',()=>{
  const statements=[],original=db.prepare;
  db.prepare=function(sql){statements.push(String(sql));return Reflect.apply(original,this,[sql]);};
  try{
    const assumptions=getUnitEconomicsSettings().assumptions;
    buildPointEquipmentEconomics(db,assumptions,calculateUnitEconomics(assumptions));
    const queries=statements.filter(q=>q.includes('WITH first_sale AS MATERIALIZED'));
    assert.equal(queries.length,1);
    const sql=queries[0];
    const plan=original.call(db,'EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail).join('\n');
    assert.match(plan,/SEARCH o USING (?:COVERING )?INDEX idx_orders_point_status_created/);
    const legacy=sql.replace(/WITH first_sale AS MATERIALIZED \([\s\S]*?\n    \)\s+SELECT sm.point_id,/,'SELECT sm.point_id,')
      .replace('LEFT JOIN first_sale ON first_sale.point_id=sm.point_id',
        "LEFT JOIN (SELECT point_id,MIN(created_at) AS first_paid_at FROM orders WHERE status='paid' GROUP BY point_id) first_sale ON first_sale.point_id=sm.point_id");
    assert.notEqual(legacy,sql);
    assert.doesNotMatch(legacy,/MATERIALIZED/);
    const read=q=>original.call(db,q).all().sort((a,b)=>a.point_id.localeCompare(b.point_id));
    assert.deepEqual(read(sql),read(legacy));
  }finally{db.prepare=original;}
});
test.after(()=>{try{db.close();}catch(_){}fs.rmSync(dir,{recursive:true,force:true});});
