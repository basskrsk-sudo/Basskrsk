'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'hm-partner-phone-key-'));
process.env.DATA_DIR=temporary;
const db=require('./db');
const { registerCustomerRoutes,recordCustomerOrder }=require('./routes-customers');
const { getDiscountSettings,saveDiscountSettings }=require('./settings');
const {signToken}=require('./auth');

const routes=new Map();
registerCustomerRoutes(new Proxy({},{
  get:(_,verb)=>(url,handler)=>routes.set(verb+' '+url,handler)
}));
let next=0;
function addPartner(phone,active=1) {
  const code='PART-PHONE-'+(++next);
  return Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,active)'+
    ' VALUES(?,?,?,?,?,?,?)'
  ).run(code,code,'hash','Партнёр',phone,'Салон',active).lastInsertRowid);
}
function lookup(phone) {
  const res={
    status:null,result:null,
    writeHead(status){this.status=status;return this;},
    end(raw){this.result=JSON.parse(raw);},
  };
  routes.get('get /api/customers/check')(
    {headers:{}},res,{query:{phone}});
  assert.equal(res.status,200);
  return res.result;
}

test('partner loyalty query is indexed and no longer loads every partner phone',()=>{
  const sql='SELECT 1 FROM partners WHERE phone_last10=? AND active=1 LIMIT 1';
  const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all('9135550001');
  assert.match(plan.map(row=>row.detail).join('\n'),/idx_partners_phone_last10_active/);
  const code=fs.readFileSync(path.join(__dirname,'routes-customers.js'),'utf8');
  assert.match(code,/const activePartnerByPhoneKey = db\.prepare\(/);
  assert.doesNotMatch(code,/SELECT phone FROM partners WHERE active = 1/);
});

test('active groomer receives Gold for legacy formatting and Unicode separators',()=>{
  const id=addPartner('+7 😸 (913)\t555.00/01',1);
  assert.equal(db.prepare('SELECT phone_last10 FROM partners WHERE id=?').get(id).phone_last10,'9135550001');
  assert.equal(lookup('8 (913) 555-00-01').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
  assert.equal(lookup('+7 913 555 00 01').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
  assert.equal(lookup('8-913-555-00-02').loyalty_percent,0);
});

test('inactive groomer does not grant Gold until reactivated',()=>{
  const id=addPartner('8-905-123-45-67',0);
  assert.equal(lookup('79051234567').loyalty_percent,0);
  db.prepare('UPDATE partners SET active=1 WHERE id=?').run(id);
  assert.equal(lookup('89051234567').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(id);
  assert.equal(lookup('79051234567').loyalty_percent,0);
});

test('partner phone changes immediately invalidate old Gold entitlement',()=>{
  const id=addPartner('8 (916) 333-44-55');
  assert.equal(lookup('79163334455').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
  db.prepare('UPDATE partners SET phone=? WHERE id=?').run('+7(917)222-33-44',id);
  assert.equal(lookup('79163334455').loyalty_percent,0);
  assert.equal(lookup('89172223344').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
});

test('duplicate normalized phones preserve any-active-partner matching',()=>{
  const one=addPartner('8-928-111-22-33',0);
  const two=addPartner('+7 (928) 111 22 33',1);
  assert.notEqual(one,two);
  assert.equal(lookup('79281112233').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(two);
  assert.equal(lookup('89281112233').loyalty_percent,0);
});

test('old partner rows with a missing index key are recovered at the next restart',()=>{
  const id=addPartner('8 (904) 123-45-67');
  db.prepare('UPDATE partners SET phone_last10=NULL WHERE id=?').run(id);
  assert.equal(lookup('79041234567').loyalty_percent,0);
  const script=[
    "const db=require('./server/db');",
    "const row=db.prepare('SELECT phone_last10 FROM partners WHERE id=?').get("+id+");",
    "if(row.phone_last10!=='9041234567')process.exitCode=2;",
    "db.close();",
  ].join('\n');
  const child=spawnSync(process.execPath,['-e',script],{
    cwd:path.join(__dirname,'..'),
    env:{...process.env,DATA_DIR:temporary},
    encoding:'utf8',
    timeout:30000,
  });
  assert.equal(child.status,0,child.stderr||child.stdout);
  assert.equal(lookup('89041234567').loyalty_percent,getDiscountSettings().loyalty_gold_percent);
});


function measured(fn){
  const original=db.prepare;
  let settingsReads=0;
  db.prepare=function(sql){
    if(sql==="SELECT value FROM site_settings WHERE key = 'discounts'")settingsReads++;
    return Reflect.apply(original,this,[sql]);
  };
  try{return {value:fn(),settingsReads};}
  finally{db.prepare=original;}
}
function profile(id){
  const res={status:null,result:null,writeHead(status){this.status=status;return this;},end(raw){this.result=JSON.parse(raw);}};
  const token=signToken({role:'customer',id});
  routes.get('get /api/customer/me')({headers:{authorization:'Bearer '+token}},res,{});
  assert.equal(res.status,200);
  return res.result.customer;
}
test('profile uses one fresh settings read for current and next tier, including partner entitlement',()=>{
  const original=getDiscountSettings();
  const phone='79081110411';
  const id=Number(db.prepare('INSERT INTO customers(phone,orders_count) VALUES(?,?)').run(phone,1).lastInsertRowid);
  try{
    saveDiscountSettings({loyalty_bronze_min_orders:1,loyalty_bronze_percent:4,loyalty_silver_min_orders:3,loyalty_silver_percent:7,loyalty_gold_min_orders:6,loyalty_gold_percent:11});
    let result=measured(()=>profile(id));
    assert.equal(result.settingsReads,1);
    assert.equal(result.value.tier.key,'bronze');
    assert.equal(result.value.tier.percent,4);
    assert.equal(result.value.tier.next_tier_percent,7);
    assert.equal(result.value.tier.orders_to_next_tier,2);
    saveDiscountSettings({loyalty_bronze_percent:6});
    assert.equal(measured(()=>profile(id)).value.tier.percent,6);
    const groomer=addPartner(phone);
    result=measured(()=>profile(id));
    assert.equal(result.settingsReads,1);
    assert.equal(result.value.tier.key,'gold');
    assert.equal(result.value.tier.percent,11);
    assert.equal(result.value.tier.next_tier_percent,null);
    db.prepare('UPDATE partners SET active=0 WHERE id=?').run(groomer);
    assert.equal(profile(id).tier.key,'bronze');
  }finally{saveDiscountSettings(original);}
});
test('birthday preview and cashback share live settings; suppressed cashback does not read them',()=>{
  const original=getDiscountSettings();
  const phone='79081110412';
  const birthday=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Krasnoyarsk'});
  const id=Number(db.prepare('INSERT INTO customers(phone,orders_count,pet_birthday) VALUES(?,?,?)').run(phone,6,birthday).lastInsertRowid);
  const balance=()=>db.prepare('SELECT bones_balance FROM customers WHERE id=?').get(id).bones_balance;
  try{
    saveDiscountSettings({loyalty_gold_min_orders:6,loyalty_gold_percent:10,pet_birthday_percent:17});
    const preview=measured(()=>lookup(phone));
    assert.equal(preview.settingsReads,1);
    assert.equal(preview.value.is_pet_birthday,true);
    assert.equal(preview.value.loyalty_percent,17);
    const before=balance();
    const reward=measured(()=>recordCustomerOrder(phone,'Customer',null,1000,null,null,0,false));
    assert.equal(reward.settingsReads,1);
    assert.equal(balance(),before+170);
    saveDiscountSettings({pet_birthday_percent:3});
    assert.equal(lookup(phone).loyalty_percent,10);
    measured(()=>recordCustomerOrder(phone,'Customer',null,1000,null,null,0,false));
    assert.equal(balance(),before+270);
    assert.equal(measured(()=>recordCustomerOrder(phone,'Customer',null,1000,null,null,1,false)).settingsReads,0);
    assert.equal(measured(()=>recordCustomerOrder(phone,'Customer',null,1000,null,null,0,true)).settingsReads,0);
    assert.equal(balance(),before+270);
    assert.equal(db.prepare('SELECT orders_count FROM customers WHERE id=?').get(id).orders_count,10);
  }finally{saveDiscountSettings(original);}
});
test('tier calculation calls indexed partner entitlement only once',()=>{
  const code=fs.readFileSync(path.join(__dirname,'routes-customers.js'),'utf8');
  const tier=code.split('function getTierInfo(')[1].split("router.get('/api/customer/me'")[0];
  const calculation=code.split('function getLoyaltyPercent(')[1].split('function isPetBirthdayToday(')[0];
  assert.equal((tier.match(/isActivePartnerPhone\(/g)||[]).length,1);
  assert.equal((tier.match(/getDiscountSettings\(/g)||[]).length,1);
  assert.doesNotMatch(calculation,/db\.prepare|getDiscountSettings\(|isActivePartnerPhone\(/);
});
test.after(()=>{
  try { db.close(); } catch (_) {}
  fs.rmSync(temporary,{recursive:true,force:true});
});
