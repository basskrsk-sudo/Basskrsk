'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const test=require('node:test');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-personal-promo-'));
process.env.DATA_DIR=dir;
const db=require('./db');
const promo=require('./personal-promo');
const {validateFirstPurchasePromo}=require('./first-purchase-promo');
const {registerPersonalPromoRoutes}=require('./routes-personal-promo');
const {Router}=require('./http-utils');
const {signToken}=require('./auth');
test('automatic 15% eligibility uses only the normalized phone, is reusable and revocable',()=>{
  const number='+7 (999) 700-11-22',first=promo.activatePersonalPhone(db,number,1);
  assert.deepEqual(first,{phone:'79997001122',active:1,discount_percent:15});
  assert.equal(promo.validatePersonalPhone(db,'89997001122').discountPercent,15);
  assert.equal(promo.validatePersonalPhone(db,'9997001123').valid,false);
  const validated=promo.selectCheckoutPromo(db,null,number,null,validateFirstPurchasePromo);
  assert.equal(validated.personal,true);
  db.prepare("INSERT INTO orders(order_code,customer_name,customer_phone,pickup_point,subtotal,total,payment_method,status,promo_code,commission_rate) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('PERSONAL-TEST','Тест',number,'Тест',1000,850,'sbp','paid',promo.MARKER,0);
  assert.equal(promo.validatePersonalPhone(db,number).valid,true);
  db.prepare('INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,1)').run('personal-promo-point','Тестовая точка','Тест','🐾');
  assert.equal(validateFirstPurchasePromo('HV15',number,'personal-promo-point').valid,false);
  assert.equal(promo.selectCheckoutPromo(db,'HV15',number,'personal-promo-point',validateFirstPurchasePromo).personal,true);
  assert.equal(promo.selectCheckoutPromo(db,'HV15','+79997001129','personal-promo-point',validateFirstPurchasePromo).personal,undefined);
  assert.equal(promo.selectCheckoutPromo(db,'SVOI15','+79997001129',null,validateFirstPurchasePromo).valid,false);
  assert.equal(db.prepare('SELECT count(*) n FROM first_purchase_promo_claims').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM first_purchase_point_promo_claims').get().n,0);
  assert.equal(Object.hasOwn(promo.listPersonalPromos(db)[0],'secret_hash'),false);
  promo.activatePersonalPhone(db,number,1);
  assert.equal(db.prepare('SELECT count(*) n FROM personal_promo_events WHERE phone=?').get(first.phone).n,1);
  promo.revokePersonalPromo(db,number,1);
  assert.equal(promo.validatePersonalPhone(db,number).valid,false);
  assert.throws(()=>promo.assertPersonalPromoSelection(db,validated,number),{code:'PERSONAL_PROMO_CHANGED'});
  promo.activatePersonalPhone(db,number,1);
  assert.throws(()=>promo.assertPersonalPromoSelection(db,null,number),{code:'PERSONAL_PROMO_CHANGED'});
  assert.equal(db.prepare('SELECT count(*) n FROM personal_promo_events WHERE phone=?').get(first.phone).n,3);
  assert.equal(promo.phoneKey('1239997001122'),'');
});
test('existing enabled numbers retain eligibility without a code or data migration',()=>{
  db.prepare("INSERT INTO personal_promos(phone,secret_hash,active,updated_by) VALUES(?,?,1,1)").run('79997001125','a'.repeat(64));
  assert.equal(promo.validatePersonalPhone(db,'79997001125').valid,true);
  promo.revokePersonalPromo(db,'79997001125',1);
  assert.equal(promo.validatePersonalPhone(db,'79997001125').valid,false);
});
test('management API requires an active super-admin; checkout lookup returns only discount data',()=>{
  const router=new Router();registerPersonalPromoRoutes(router);
  const superId=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('personal-super','test','super',1)").run().lastInsertRowid);
  const adminId=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('personal-admin','test','admin',1)").run().lastInsertRowid);
  function invoke(method,url,body,token){
    let result;const res={setHeader(){},writeHead(status){this.status=status;},end(raw){result={status:this.status,body:JSON.parse(raw)};}};
    const route=router.match(method,url);route.handler({headers:token?{authorization:'Bearer '+token}:{}},res,{body,query:{},params:route.params});return result;
  }
  const ordinary=signToken({role:'admin',adminRole:'admin',id:adminId,login:'personal-admin'});
  const superToken=signToken({role:'admin',adminRole:'super',id:superId,login:'personal-super'});
  const url='/api/admin/personal-promos',phone='79997001124';
  assert.equal(invoke('PUT',url,{action:'activate',phone},ordinary).status,403);
  assert.equal(invoke('GET',url,null,ordinary).status,403);
  assert.equal(invoke('PUT',url,{action:'activate',phone}).status,401);
  const issued=invoke('PUT',url,{action:'activate',phone},superToken);
  assert.equal(issued.status,200);assert.equal(Object.hasOwn(issued.body,'code'),false);
  const checked=invoke('POST','/api/personal-promo/validate',{phone});
  assert.equal(checked.body.valid,true);assert.equal(checked.body.personal,true);assert.equal(checked.body.promo_code,null);
  assert.equal(JSON.stringify(checked.body).includes(phone),false);
  assert.equal(JSON.stringify(invoke('GET',url,null,superToken).body).includes('secret_hash'),false);
  db.prepare('UPDATE admins SET active=0 WHERE id=?').run(superId);
  assert.equal(invoke('PUT',url,{action:'revoke',phone},superToken).status,403);
});
test('MAX and web admin use the same guarded registry and do not display a code',()=>{
  const web=fs.readFileSync(path.join(__dirname,'../public/personal-promo-admin.html'),'utf8');
  const max=fs.readFileSync(path.join(__dirname,'../public/miniapp-work.js'),'utf8');
  const panel=fs.readFileSync(path.join(__dirname,'../public/personal-promo-admin.js'),'utf8');
  assert.match(web,/\/api\/admin\/personal-promos/);assert.match(max,/action==='personal-discounts'&&isMaxMiniApp&&adminRegisterAuthorized\(\)&&currentUser.role==='super'/);
  assert.match(max,/\/api\/admin\/personal-promos/);assert.match(panel,/change\('activate'\)/);
  assert.doesNotMatch(panel,/randomBytes|Скопировать код|Выдать код/);
});
