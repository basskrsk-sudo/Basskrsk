'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-gift-retirement-'));
process.env.TOKEN_SECRET='gift-retirement-unit-tests-secret';
const db=require('./db');
const {signToken}=require('./auth');
const {registerGiftRoutes,todayKrasnoyarsk,SLUG}=require('./routes-gifts');
const {Router}=require('./http-utils');
const {registerAuthRoutes}=require('./routes-auth');
const router=new Router();
const publicFile=name=>fs.readFileSync(path.join(__dirname,'..','public',name),'utf8');
const count=table=>db.prepare('SELECT COUNT(*) n FROM '+table).get().n;
const beforeSetup=['products','product_variants','stock'].map(count);
registerGiftRoutes(router);
const afterSetup=['products','product_variants','stock'].map(count);
db.prepare('INSERT INTO cities(id,name) VALUES (?,?)').run('gift-city','Красноярск');
for(const id of ['gift-point-a','gift-point-b'])db.prepare('INSERT INTO points(id,name,addr,icon,city_id) VALUES (?,?,?,?,?)').run(id,'Салон '+id,'Тестовый адрес','🐾','gift-city');
db.prepare('INSERT INTO admins(id,login,password_hash,role,active) VALUES (?,?,?,?,?)').run(101,'gift-admin','unused','admin',1);
db.prepare('INSERT INTO admins(id,login,password_hash,role,active) VALUES (?,?,?,?,?)').run(102,'gift-disabled','unused','admin',0);
const adminToken=signToken({role:'admin',id:101,login:'gift-admin',adminRole:'admin'});
const disabledToken=signToken({role:'admin',id:102,login:'gift-disabled',adminRole:'admin'});
const buyerToken=signToken({role:'customer',id:1,login:'buyer'});
function response(){
 return {status:0,data:null,setHeader(){},writeHead(status){this.status=status;return this;},end(raw){this.data=JSON.parse(raw);}};
}
function call(method,route,{body={},token=null,query={}}={}){
 const match=router.match(method,route);assert.ok(match,'Missing route '+method+' '+route);
 const res=response();
 match.handler({headers:token?{authorization:'Bearer '+token}:{}},res,{params:match.params,query,body});
 return res;
}
const tables=['gift_campaigns','gift_batches','gift_codes','gift_stock_transfers','gift_admin_events','warehouse_receipts','warehouse_stock','stock','orders','order_items'];
const snapshots=()=>tables.map(table=>JSON.stringify(db.prepare('SELECT * FROM '+table).all()));
test('retirement keeps audit tables but never seeds a new gift product, variant, campaign or stock',()=>{
 assert.deepEqual(afterSetup,beforeSetup);
 assert.equal(count('gift_campaigns'),0);
 assert.equal(count('gift_codes'),0);
 assert.equal(db.prepare('SELECT id FROM products WHERE slug=?').get(SLUG),undefined);
 assert.equal(call('GET','/api/gifts/admin',{token:adminToken}).status,410);
 registerGiftRoutes(new Router());
 assert.equal(count('gift_campaigns'),0);
});
test('all old administrative mutation endpoints reject before writing or issuing cards',()=>{
 const before=snapshots();
 const routes=[
  ['PUT','/api/gifts/admin/active',{active:true}],
  ['POST','/api/gifts/admin/intake',{city_id:'gift-city',qty:5,supplier_note:'Тестовая накладная',physical_received:true}],
  ['POST','/api/gifts/admin/transfer',{point_id:'gift-point-a',qty:2,note:'Тестовая передача',physical_delivered:true}],
  ['POST','/api/gifts/admin/batches',{point_id:'gift-point-a',count:2,starts_on:todayKrasnoyarsk(),ends_on:todayKrasnoyarsk()}],
  ['POST','/api/gifts/admin/batches/legacy/revoke',{}]
 ];
 for(const [method,url,body] of routes){
  for(const token of [null,buyerToken,disabledToken])assert.equal(call(method,url,{token,body}).status,401);
  const result=call(method,url,{token:adminToken,body});
  assert.equal(result.status,410);
  assert.equal(result.data.code,'GIFT_CAMPAIGN_RETIRED');
 }
 assert.deepEqual(snapshots(),before);
});
function legacyFixture(){
 const product=Number(db.prepare("INSERT INTO products(slug,name,category,icon,desc,comp,active) VALUES (?,?,?,?,?,?,0)").run(SLUG,'Historical gift','treats','🎁','Historical gift fixture','[]').lastInsertRowid);
 const variant=Number(db.prepare("INSERT INTO product_variants(product_id,weight,price,active) VALUES (?,'30 г',0,0)").run(product).lastInsertRowid);
 db.prepare('INSERT INTO gift_campaigns(id,slug,title,variant_id,active) VALUES (1,?,?,?,1)').run('strizhka-so-vkusom','Стрижка со вкусом',variant);
 db.prepare('INSERT INTO stock(point_id,variant_id,qty) VALUES (?,?,?)').run('gift-point-a',variant,2);
 db.prepare('INSERT INTO stock(point_id,variant_id,qty) VALUES (?,?,?)').run('gift-point-b',variant,7);
 const day=todayKrasnoyarsk();
 db.prepare('INSERT INTO gift_batches(id,campaign_id,point_id,starts_on,ends_on,created_by) VALUES (?,1,?,?,?,101)').run('legacy','gift-point-a',day,day);
 const tokens=Array.from({length:3},()=>crypto.randomBytes(18).toString('base64url'));
 for(const token of tokens)db.prepare('INSERT INTO gift_codes(code_hash,batch_id) VALUES (?,?)').run(crypto.createHash('sha256').update(token).digest('hex'),'legacy');
 return {variant,tokens};
}
test('legacy issued valid cards can be used once; no paid orders, other point stock or campaigns are changed',()=>{
 const {variant,tokens}=legacyFixture(),url=t=>'/api/gifts/'+t;
 const claim=(t,body={})=>call('POST',url(t)+'/redeem',{body:{phone:'79990001122',guide_seen:true,privacy_acknowledged:true,...body}});
 const qty=point=>db.prepare('SELECT qty FROM stock WHERE point_id=? AND variant_id=?').get(point,variant).qty;
 const oldOrders=count('orders'),oldItems=count('order_items');
 const before=snapshots();
 registerGiftRoutes(new Router());
 assert.deepEqual(snapshots(),before);
 assert.equal(call('GET',url(tokens[0])).status,200);
 assert.equal(claim(tokens[0],{guide_seen:false}).status,400);
 assert.equal(qty('gift-point-a'),2);
 assert.equal(claim(tokens[0]).status,200);
 assert.equal(claim(tokens[0]).status,410);
 assert.equal(call('GET',url(tokens[0])).status,410);
 assert.equal(claim(tokens[1]).status,200);
 assert.equal(qty('gift-point-a'),0);
 assert.equal(claim(tokens[2]).status,409);
 assert.equal(qty('gift-point-b'),7);
 assert.equal(count('orders'),oldOrders);assert.equal(count('order_items'),oldItems);
 assert.equal(call('GET','/api/gifts/admin',{token:adminToken}).data.batches[0].redeemed,2);
 assert.equal(call('GET',url('z'.repeat(24))).status,404);
 assert.equal(count('gift_codes'),3);
});
test('retired warehouse login does not authenticate, while normal authentication and stock receipts remain registered',async()=>{
 const authRouter=new Router();registerAuthRoutes(authRouter);
 const login=authRouter.match('POST','/api/auth/login');assert.ok(login);
 const res=response();await login.handler({headers:{}},res,{body:{role:'warehouse',login:'former-keeper',password:'test'},query:{},params:{}});
 assert.equal(res.status,410);assert.equal(res.data.code,'WAREHOUSE_CABINET_RETIRED');
 const normal=response();await login.handler({headers:{}},normal,{body:{role:'manager',login:'unknown',password:'test'},query:{},params:{}});
 assert.equal(normal.status,401);
 const receiptRouter=new Router();require('./routes-point-receipts').registerPointReceiptRoutes(receiptRouter);
 assert.ok(receiptRouter.match('POST','/api/point-receipts'));
 assert.ok(receiptRouter.match('GET','/api/point-receipts'));
});
test('old cabinet and gift-admin URLs are lightweight notices, not live registration or stock forms',()=>{
 const gift=publicFile('gift-admin.html'),warehouse=publicFile('taiga-warehouse.html');
 assert.match(gift,/Подарочная акция завершена/);
 assert.match(warehouse,/Кабинет кладовщика закрыт/);
 for(const page of [gift,warehouse])assert.doesNotMatch(page,/<script\b|<form\b|\/api\/|serviceWorker/);
 assert.doesNotMatch(publicFile('taiga-admin.html'),/href="\/gift-admin\.html"/);
 assert.match(publicFile('gift.html'),/\/redeem/);
 assert.match(publicFile('gift.html'),/Выпуск новых карточек завершён/);
});
