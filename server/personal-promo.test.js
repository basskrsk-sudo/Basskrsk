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
  assert.equal(promo.listPersonalPromos(db).find(r=>r.phone===first.phone).full_name,null);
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
  assert.equal(invoke('GET',url,null).status,401);
  assert.equal(invoke('PUT',url,{action:'activate',phone}).status,401);
  const issued=invoke('PUT',url,{action:'activate',phone,full_name:'Ручное Имя'},superToken);
  assert.equal(issued.status,200);assert.equal(Object.hasOwn(issued.body,'code'),false);
  db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone,active) VALUES(?,?,?,?,1)').run('named-private-owner','hash','Тестовое ФИО',phone);
  const named=invoke('GET',url,null,superToken).body.promos.find(row=>row.phone===phone);
  assert.equal(named.full_name,'Тестовое ФИО');
  assert.equal(named.automatic,true);assert.equal(named.manual_active,true);
  assert.equal(named.manual_full_name,'Ручное Имя');
  const checked=invoke('POST','/api/personal-promo/validate',{phone});
  assert.equal(checked.body.valid,true);assert.equal(checked.body.personal,true);assert.equal(checked.body.promo_code,null);
  assert.equal(JSON.stringify(checked.body).includes(phone),false);
  assert.equal(checked.body.partner_name,null);
  assert.equal(Object.hasOwn(checked.body,'full_name'),false);
  assert.equal(JSON.stringify(checked.body).includes('Тестовое ФИО'),false);
  assert.equal(JSON.stringify(checked.body).includes('Ручное Имя'),false);
  assert.equal(Object.hasOwn(checked.body,'manual_full_name'),false);
  assert.match(checked.body.notice,/Для своих.*15%/);
  const unlisted=invoke('POST','/api/personal-promo/validate',{phone:'79997001129'});
  assert.deepEqual(unlisted.body,{valid:false,discount_percent:0});
  const obsolete=invoke('POST','/api/personal-promo/validate',{phone:'79997001129',code:'SVOI15'});
  assert.equal(obsolete.body.valid,false);
  assert.equal(obsolete.body.error,'Промокод не подходит для этой покупки.');
  assert.doesNotMatch(JSON.stringify(obsolete.body),/для своих|SVOI15/i);
  assert.equal(JSON.stringify(invoke('GET',url,null,superToken).body).includes('secret_hash'),false);
  const manualPhone='79997001208';
  const getManual=()=>invoke('GET',url,null,superToken).body.promos.find(row=>row.phone===manualPhone);
  assert.equal(invoke('PUT',url,{action:'save_name',phone:manualPhone,full_name:'Новый'},ordinary).status,403);
  assert.equal(invoke('PUT',url,{action:'save_name',phone:manualPhone,full_name:'Новый'},superToken).status,404);
  assert.equal(invoke('PUT',url,{action:'activate',phone:manualPhone,full_name:42},superToken).status,400);
  assert.equal(invoke('PUT',url,{action:'activate',phone:manualPhone,full_name:'а'.repeat(121)},superToken).status,400);
  assert.equal(invoke('PUT',url,{action:'activate',phone:manualPhone,full_name:'  Иван   Иванов  '},superToken).status,200);
  assert.equal(getManual().full_name,'Иван Иванов');
  assert.equal(getManual().manual_full_name,'Иван Иванов');
  assert.equal(invoke('PUT',url,{action:'activate',phone:manualPhone},superToken).status,200);
  assert.equal(getManual().full_name,'Иван Иванов','old client must not erase saved name');
  assert.equal(invoke('PUT',url,{action:'revoke',phone:manualPhone},superToken).status,200);
  assert.equal(invoke('PUT',url,{action:'save_name',phone:manualPhone,full_name:'Пётр Иванов'},superToken).status,200);
  assert.equal(getManual().full_name,'Пётр Иванов');
  assert.equal(getManual().active,0,'renaming never activates a disabled grant');
  assert.equal(promo.validatePersonalPhone(db,manualPhone).valid,false);
  assert.equal(invoke('PUT',url,{action:'save_name',phone:manualPhone},superToken).status,400);
  assert.equal(invoke('PUT',url,{action:'save_name',phone:manualPhone,full_name:''},superToken).status,200);
  assert.equal(getManual().full_name,null);
  assert.equal(getManual().active,0);
  assert.equal(db.prepare('SELECT count(*) n FROM personal_promo_events WHERE phone=?').get(manualPhone).n,2,'name edits do not create issue/revoke events');
  db.prepare('UPDATE admins SET active=0 WHERE id=?').run(superId);
  assert.equal(invoke('PUT',url,{action:'revoke',phone},superToken).status,403);
});
test('registration and profile changes supply one live automatic discount for active groomers, owners and referrers',()=>{
  const number='79997001201',next='79997001202',referrer='79997001203';
  const insert=db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,active,partner_type) VALUES(?,?,?,?,?,?,?,?)");
  const groomer=Number(insert.run('AUTO-G','auto-g','hash','Groomer','8 (999) 700-12-01','Test',1,'groomer').lastInsertRowid);
  const owner=Number(db.prepare("INSERT INTO salon_owners(login,password_hash,full_name,phone,active) VALUES(?,?,?,?,1)")
    .run('auto-owner','hash','Owner','+79997001201').lastInsertRowid);
  insert.run('AUTO-R','auto-r','hash','Referrer',referrer,'Referral',1,'referrer');
  assert.equal(promo.validatePersonalPhone(db,number).discountPercent,15);
  assert.equal(promo.validatePersonalPhone(db,referrer).valid,true);
  assert.equal(promo.selectCheckoutPromo(db,'HV15',number,'personal-promo-point',validateFirstPurchasePromo).personal,true);
  assert.equal(promo.listPersonalPromos(db).filter(row=>row.phone===number).length,1);
  assert.equal(promo.listPersonalPromos(db).find(row=>row.phone===number).automatic,true);
  assert.equal(promo.listPersonalPromos(db).find(row=>row.phone===number).manual_active,false);
  assert.equal(promo.listPersonalPromos(db).find(row=>row.phone===number).full_name,'Groomer / Owner');
  assert.equal(promo.listPersonalPromos(db).find(row=>row.phone===referrer).full_name,'Referrer');
  db.prepare('UPDATE salon_owners SET full_name=? WHERE id=?').run('  groomer  ',owner);
  assert.equal(promo.listPersonalPromos(db).find(row=>row.phone===number).full_name,'Groomer');
  assert.equal(promo.revokePersonalPromo(db,number,1).active,1);
  db.prepare('UPDATE partners SET phone=? WHERE id=?').run(next,groomer);
  assert.equal(promo.validatePersonalPhone(db,number).valid,true,'owner still active on old phone');
  assert.equal(promo.validatePersonalPhone(db,next).valid,true);
  db.prepare('UPDATE salon_owners SET active=0 WHERE id=?').run(owner);
  assert.equal(promo.validatePersonalPhone(db,number).valid,false);
  promo.activatePersonalPhone(db,next,1);
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(groomer);
  assert.equal(promo.validatePersonalPhone(db,next).valid,true,'independent manual grant survives deactivation');
  assert.equal(promo.revokePersonalPromo(db,next,1).active,0);
  assert.equal(promo.validatePersonalPhone(db,next).valid,false);
  db.prepare('UPDATE partners SET active=1 WHERE id=?').run(groomer);
  assert.equal(promo.validatePersonalPhone(db,next).valid,true,'reactivation restores automatic membership');
});
test('MAX and web admin use the same guarded registry and do not display a code',()=>{
  const web=fs.readFileSync(path.join(__dirname,'../public/personal-promo-admin.html'),'utf8');
  const max=fs.readFileSync(path.join(__dirname,'../public/miniapp-work.js'),'utf8');
  const panel=fs.readFileSync(path.join(__dirname,'../public/personal-promo-admin.js'),'utf8');
  assert.match(web,/\/api\/admin\/personal-promos/);assert.match(max,/action==='personal-discounts'&&isMaxMiniApp&&adminRegisterAuthorized\(\)&&currentUser.role==='super'/);
  assert.match(max,/\/api\/admin\/personal-promos/);assert.match(panel,/change\('activate'\)/);
  assert.doesNotMatch(panel,/randomBytes|Скопировать код|Выдать код/);
});

test('shared admin panel renders names above the phone and keeps manual-only rows selectable',async()=>{
  const vm=require('node:vm');
  function node(){
    return {style:{},children:[],textContent:'',value:'',append(child){this.children.push(child);},replaceChildren(){this.children=[];}};
  }
  const fields=Object.fromEntries(['friendsBack','friendsStatus','friendsControls','friendsPhone','friendsName','friendsAdd','friendsSaveName','friendsRemove','friendsRefresh','friendsRows'].map(id=>[id,node()]));
  const section={querySelector:s=>fields[s.slice(1)]};
  const root={firstElementChild:section},window={};
  const source=fs.readFileSync(path.join(__dirname,'../public/personal-promo-admin.js'),'utf8');
  vm.runInNewContext(source,{window,document:{createElement:()=>node()}});
  const calls=[];
  await window.HvostPersonalDiscountAdmin.open({root,isValid:()=>true,onBack(){},request:async(method,body)=>{
    calls.push({method,body});
    if(method==='PUT')return {active:0};
    return {promos:[
      {phone:'79997001201',active:1,automatic:true,manual_active:true,full_name:'Иван Иванов',manual_full_name:'Ручная подпись'},
      {phone:'79997001202',active:0,automatic:false,manual_active:false,manual_registered:true,full_name:'Анна Петрова',manual_full_name:'Анна Петрова'},
      {phone:'79997001203',active:1,automatic:false,manual_active:true,full_name:null,manual_full_name:null},
    ]};
  }});
  const [partner,manual,unnamed]=fields.friendsRows.children;
  assert.equal(partner.children[0].textContent,'Иван Иванов');
  assert.equal(partner.children[1].textContent,'+79997001201 · Активна · Партнёр (авто) · Вручную');
  assert.equal(partner.children[2].textContent,'Ручное ФИО: Ручная подпись');
  assert.equal(manual.children[0].textContent,'Анна Петрова');
  assert.equal(manual.children[1].textContent,'+79997001202 · Отключена');
  assert.equal(unnamed.children[0].textContent,'+79997001203');
  assert.equal(unnamed.children[1].textContent,'Активна · Вручную');
  partner.onclick();assert.equal(fields.friendsPhone.value,'+79997001201');
  assert.equal(fields.friendsName.value,'Ручная подпись');
  manual.onclick();assert.equal(fields.friendsPhone.value,'+79997001202');
  assert.equal(fields.friendsName.value,'Анна Петрова');
  fields.friendsName.value='Анна Сидорова';fields.friendsName.oninput();
  await fields.friendsSaveName.onclick();
  assert.equal(JSON.stringify(calls.find(c=>c.method==='PUT').body),JSON.stringify({phone:'+79997001202',action:'save_name',full_name:'Анна Сидорова'}));
  fields.friendsPhone.value='+79997001209';fields.friendsPhone.oninput();
  assert.equal(fields.friendsName.value,'');
  await fields.friendsAdd.onclick();
  assert.equal(JSON.stringify(calls.filter(c=>c.method==='PUT').at(-1).body),JSON.stringify({phone:'+79997001209',action:'activate'}));
});

test('active groomer can choose reward only for own phone, selected groomer and point; no stacked promo',()=>{
 const point='personal-promo-point',phone='79997001501';
 const id=Number(db.prepare("INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_id,point_name,active,partner_type,commission_rate) VALUES(?,?,?,?,?,?,?,1,'groomer',0.2)").run('BENEFIT-G','benefit-g','hash','Benefit Groomer',phone,point,'Test').lastInsertRowid);
 const opts={benefit:'reward',partnerId:id};
 const choose=(number=phone,p=point,o=opts)=>promo.selectCheckoutPromo(db,'HV15',number,p,validateFirstPurchasePromo,o);
 const reward=choose();assert.equal(reward.reward,true);assert.equal(reward.discountPercent,0);assert.equal(reward.promoCode,null);
 assert.equal(choose(phone,point,{partnerId:id}).promoCode,'SVOI15');
 assert.equal(choose('79997001502').valid,false);assert.equal(choose(phone,'other').valid,false);assert.equal(choose(phone,point,{benefit:'reward',partnerId:null}).valid,false);
 assert.doesNotThrow(()=>promo.assertPersonalPromoSelection(db,reward,phone,{pointId:point,partnerId:id}));
 assert.throws(()=>promo.assertPersonalPromoSelection(db,reward,phone,{pointId:point,partnerId:id+1}),{code:'PERSONAL_PROMO_CHANGED'});
 const router=new Router();registerPersonalPromoRoutes(router);
 function quote(body){let result;const res={setHeader(){},writeHead(status){this.status=status;},end(raw){result=JSON.parse(raw);}};const route=router.match('POST','/api/personal-promo/validate');route.handler({headers:{}},res,{body,query:{},params:route.params});return result;}
 assert.equal(quote({phone,point_id:point,partner_id:id}).reward_available,true);
 const q=quote({phone,point_id:point,partner_id:id,benefit:'reward',code:'HV15'});assert.equal(q.reward,true);assert.equal(q.discount_percent,0);assert.equal(q.promo_code,null);assert.equal(q.partner_name,null);assert.equal(JSON.stringify(q).includes(phone),false);
 assert.equal(quote({phone:'79997001502',point_id:point,partner_id:id,benefit:'reward'}).valid,false);
 db.prepare('UPDATE partners SET active=0 WHERE id=?').run(id);
 assert.throws(()=>promo.assertPersonalPromoSelection(db,reward,phone,{pointId:point,partnerId:id}),{code:'PERSONAL_PROMO_CHANGED'});
 assert.equal(choose().valid,false);
});
