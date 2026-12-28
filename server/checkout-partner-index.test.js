'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-checkout-partner-index-'));
process.env.DATA_DIR=directory;
const db=require('./db');
const { resolveOrderCommission }=require('./routes-payment');
const personalPromo=require('./personal-promo');
const {resolveCheckoutGroomer}=require('./auto-groomer');

let sequence=0;
function point(name) {
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)')
    .run(name,name,'Красноярск','🐾');
  return name;
}
function partner(pointId,phone,rate=0.15,active=1) {
  sequence++;
  const code='CHECKOUT-PART-'+sequence;
  return Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,active,commission_rate)'+
    ' VALUES(?,?,?,?,?,?,?,?,?)'
  ).run(code,code,'hash','Грумер '+sequence,phone,pointId,pointId,active,rate).lastInsertRowid);
}

test('automatic partner discount uses indexed phone lookup, is network-wide and deduplicated',()=>{
  const a=point('checkout-phone-a'),b=point('checkout-phone-b');
  const first=partner(a,'+7 😸 (913)\t555.00/01',0.20);
  partner(b,'8 (913) 555 00 01',0.30);
  partner(a,'8(923)555-00-02',0.15,0);
  assert.equal(personalPromo.validatePersonalPhone(db,'79135550001').valid,true);
  assert.equal(personalPromo.validatePersonalPhone(db,'79235550002').valid,false);
  assert.equal(personalPromo.validatePersonalPhone(db,'79000000000').valid,false);
  assert.equal(personalPromo.listPersonalPromos(db).filter(r=>r.phone==='79135550001').length,1);
  db.prepare('UPDATE partners SET phone=? WHERE id=?').run('8 916 000 11 22',first);
  assert.equal(personalPromo.validatePersonalPhone(db,'79160001122').valid,true);
  assert.equal(personalPromo.validatePersonalPhone(db,'79135550001').valid,true);
  for(const table of ['partners','salon_owners']){
    const plan=db.prepare('EXPLAIN QUERY PLAN SELECT phone FROM '+table+' WHERE phone_last10=? AND active=1')
      .all('9135550001').map(r=>r.detail).join('\n');
    assert.match(plan,new RegExp('idx_'+table+'_phone_last10_active'));
    assert.doesNotMatch(plan,new RegExp('SCAN '+table+'\\b'));
  }
});
test('commission and attribution follow advisor selection independently of buyer phone',()=>{
  const a=point('checkout-commission'),b=point('checkout-commission-none');
  assert.equal(resolveOrderCommission(b,null,null),null);
  const first=partner(a,'8(900)111-00-01',0.12);
  assert.equal(resolveOrderCommission(a,null,null),0.12);
  assert.equal(resolveOrderCommission(a,null,'self'),0);
  const second=partner(a,'8(900)111-00-09',0.18);
  assert.equal(resolveOrderCommission(a,null,null),null);
  assert.equal(resolveOrderCommission(a,first,null),0.12);
  assert.equal(resolveOrderCommission(a,second,null),0.18);
  const base={pointId:a,fulfillmentType:'pickup',selfOrderingPartner:{id:first,full_name:'Legacy hint'}};
  assert.equal(resolveCheckoutGroomer({...base,partnerId:second,advisorSelection:null}).id,second);
  assert.equal(resolveCheckoutGroomer({...base,partnerId:null,advisorSelection:'self'}).id,null);
  const source=fs.readFileSync(path.join(__dirname,'routes-payment.js'),'utf8');
  assert.match(source,/const orderCommissionRate = promoValidation\?\.personal \? 0 : normalCommissionRate/);
  assert.match(source,/const isSelfOrder = false/);
  assert.doesNotMatch(source,/findSelfOrderingPartner|SELF_ORDER_BONES_FORBIDDEN/);
  const plan=db.prepare('EXPLAIN QUERY PLAN SELECT id FROM partners WHERE point_id=? AND active=1 LIMIT 2')
    .all(a).map(x=>x.detail).join('\n');
  assert.match(plan,/idx_partners_point_active/);
  const start=source.indexOf('function resolveOrderCommission('),end=source.indexOf('function tryDecrementStock(',start);
  assert.ok(start>=0&&end>start);
  assert.match(source.slice(start,end),/WHERE point_id = \? AND active = 1 LIMIT 2/);
  assert.doesNotMatch(source,/checkPartnerTierForOrder|checkAndUpgradePartnerTier/);
});
test('historical self-order commissions and notifications remain unchanged',()=>{
  const a=point('checkout-historic-self');
  const phone='+79135550123',id=partner(a,phone,0.20);
  const { getUnpaidSummary, getUnpaidOrders }=require('./partner-payouts');
  const { buildCustomerMessage, buildPartnerMessage }=require('./order-notifications');
  const { buildOrderMessage }=require('./telegram');
  const insert=db.prepare('INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,point_id,partner_id,subtotal,discount,total,promo_code,payment_method,commission_rate,is_partner_self_order,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const orderId=Number(insert.run('SELF-PROMO-ZERO','Грумер',phone,a,a,id,1000,150,850,'HV15','sbp',0,1,'paid').lastInsertRowid);
  const order=db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  assert.equal(getUnpaidOrders(id).find(o=>o.id===orderId).commission_amount,0);
  assert.equal(getUnpaidSummary(id).amount,0);
  assert.match(buildCustomerMessage(order,[]),/комиссия грумеру не начисляется/);
  assert.match(buildPartnerMessage(order,[],{}),/Вознаграждение по этому заказу не начисляется/);
  assert.match(buildOrderMessage(order,[]),/комиссия грумеру 0%/);
  insert.run('SELF-REGULAR','Грумер',phone,a,a,id,1000,0,1000,null,'sbp',0.20,1,'paid');
  insert.run('CLIENT-PROMO','Клиент','+79135550999',a,a,id,1000,150,850,'HV15','sbp',0.20,0,'paid');
  assert.equal(getUnpaidSummary(id).amount,370);
  const orders=fs.readFileSync(path.join(__dirname,'routes-orders.js'),'utf8');
  assert.match(orders,/SELF_ORDER_PROMO_NO_COMMISSION/);
  assert.match(orders,/PERSONAL_PROMO_NO_COMMISSION/);
});
test('cached old checkout gets a constant false from retired self-order API',()=>{
  const a=point('public-retired-self-order');
  partner(a,'79137770001');
  const {Router}=require('./http-utils'),{registerPartnerRoutes}=require('./routes-partners');
  const router=new Router();registerPartnerRoutes(router);
  const route=router.match('GET','/api/points/'+a+'/is-self-order');
  assert.ok(route);
  const res={status:0,body:null,writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
  route.handler({headers:{}},res,{params:{pointId:a},query:{phone:'79137770001'}});
  assert.equal(res.status,200);assert.deepEqual(res.body,{isSelfOrder:false});
});

test.after(()=>{
  try { db.close(); }catch(_){}
  fs.rmSync(directory,{recursive:true,force:true});
});
