'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-payment-diagnostics-'));
process.env.DATA_DIR=dir;
process.env.TOKEN_SECRET='isolated-diagnostic-token';
process.env.YOOKASSA_SHOP_ID='123456';
process.env.YOOKASSA_SECRET_KEY='synthetic-key-not-real';
const db=require('./db');
const {signToken}=require('./auth');
const {registerOrderPaymentDiagnostics}=require('./admin-payment-diagnostics.cjs');
const originalFetch=global.fetch;
const paymentId='aaaa1111-bbbb-cccc-dddd-eeeeeeeeeeee';
const code='TG-SYNTHETIC-DIAGNOSTIC';
const gatewayPayment={id:paymentId,status:'canceled',paid:false,test:false,amount:{value:'150.00',currency:'RUB'},
 metadata:{order_code:code,private:'DO_NOT_LEAK'},recipient:{account_id:'123456',gateway_id:'54321'},
 created_at:'2026-12-22T10:30:55.123Z',payment_method:{type:'sberbank',id:'DO_NOT_LEAK'},
 cancellation_details:{party:'yoo_money',reason:'expired_on_confirmation'},
 confirmation:{type:'redirect',confirmation_url:'https://bank.invalid/DO_NOT_LEAK',confirmation_token:'DO_NOT_LEAK'},
 description:'DO_NOT_LEAK',customer:{phone:'DO_NOT_LEAK'}};
const admin=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('diag-super','unused','super',1)").run().lastInsertRowid);
const ordinary=Number(db.prepare("INSERT INTO admins(login,password_hash,role,active) VALUES('diag-admin','unused','admin',1)").run().lastInsertRowid);
const token=signToken({role:'admin',adminRole:'super',id:admin});
const ordinaryToken=signToken({role:'admin',adminRole:'admin',id:ordinary});
const staleToken=signToken({role:'admin',adminRole:'super',id:ordinary});
const id=Number(db.prepare("INSERT INTO orders(order_code,display_number,customer_name,customer_phone,pickup_point,subtotal,total,payment_method,status,yookassa_payment_id,commission_rate,reservation_status) VALUES(?, 'ХМ-99999','DO_NOT_LEAK','DO_NOT_LEAK','Test',150,150,'yookassa','failed',?,0,'released')").run(code,paymentId).lastInsertRowid);
db.prepare("INSERT INTO unpaid_order_alert_log(order_id,alert_type,reason,status) VALUES(?,'failed','ЮKassa подтвердила отмену платежа (expired_on_confirmation)','sent')").run(id);
let handler;
registerOrderPaymentDiagnostics({get:(route,fn)=>{
 assert.equal(route,'/api/orders/:id/payment-diagnostics');handler=fn;
}});
async function read(auth=token,raw=String(id)){
 const res={headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(s){this.status=s;},end(v){this.body=JSON.parse(v);}};
 await handler({headers:auth?{authorization:'Bearer '+auth}:{}},res,{params:{id:raw}});
 return res;
}
function reply(body,status=200){return new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});}
function snapshot(){
 return ['orders','order_items','stock','customers','unpaid_order_alert_log','bone_transactions'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
}
test('only active superadmins can read a stored payment; no arbitrary provider IDs',async()=>{
 global.fetch=async()=>assert.fail('provider must not be called');
 for(const [auth,status] of [[null,401],[ordinaryToken,403],[staleToken,403]])
  assert.equal((await read(auth)).status,status);
 for(const raw of ['../x','0','1.5','001','99999999999999999999'])
  assert.equal((await read(token,raw)).status,400);
 assert.equal((await read(token,'99999999')).status,404);
});
test('read-only provider GET verifies identity, exposes only safe fields and leaves all order data unchanged',async()=>{
 const before=snapshot();let calls=0;
 global.fetch=async(url,opt)=>{
  calls++;assert.equal(url,'https://api.yookassa.ru/v3/payments/'+paymentId);
  assert.equal(opt.method,'GET');assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
  assert.equal(opt.headers.Authorization,'Basic '+Buffer.from('123456:synthetic-key-not-real').toString('base64'));
  assert.equal(opt.body,undefined);
  return reply(gatewayPayment);
 };
 const r=await read();
 assert.equal(r.status,200);assert.equal(r.headers['Cache-Control'],'private, no-store');assert.equal(calls,1);
 const x=r.body;
 assert.equal(x.state,'verified');assert.equal(x.configured_shop_id,'123456');
 assert.equal(x.local.payment_id,paymentId);assert.equal(x.local.advisor_choice,'self');assert.equal(x.local.commission_percent,0);
 assert.equal(x.provider.account_id,'123456');assert.equal(x.provider.test,false);
 assert.equal(x.provider.status,'canceled');assert.equal(x.provider.cancellation_reason,'expired_on_confirmation');
 assert.equal(x.provider.confirmation_url_present,true);assert.equal(x.provider.created_at,gatewayPayment.created_at);
 assert.equal(x.historical_alert.cancellation_reason,'expired_on_confirmation');
 assert.doesNotMatch(JSON.stringify(x),/DO_NOT_LEAK|synthetic-key|bank\.invalid|confirmation_token|customer_phone/);
 assert.deepEqual(snapshot(),before);
});
test('missing ID, malformed ID, provider denial, missing payment and mismatch stay distinct',async()=>{
 const setId=v=>db.prepare('UPDATE orders SET yookassa_payment_id=? WHERE id=?').run(v,id);
 try{
  global.fetch=async()=>assert.fail('no stored valid ID');
  setId(null);assert.equal((await read()).body.state,'no_payment_id');
  setId('../other');const invalid=(await read()).body;
  assert.equal(invalid.state,'invalid_payment_id');assert.equal(invalid.local.payment_id,null);
 }finally{setId(paymentId);}
 const before=snapshot();
 for(const [status,state] of [[404,'not_found'],[401,'denied'],[403,'denied'],[429,'unavailable'],[502,'unavailable']]){
  global.fetch=async()=>reply({description:'DO_NOT_LEAK'},status);
  const r=await read();
  assert.equal(r.status,200,'provider 401 must not log the administrator out');
  assert.equal(r.body.state,state);assert.equal(r.body.provider_http_status,status);
  assert.doesNotMatch(JSON.stringify(r.body),/DO_NOT_LEAK/);
 }
 for(const change of [{id:'wrong'},{metadata:{order_code:'other'}},{amount:{value:'149.00',currency:'RUB'}}]){
  global.fetch=async()=>reply({...gatewayPayment,...change});
  const x=(await read()).body;
  assert.equal(x.state,'mismatch');assert.equal(x.provider,undefined);
  assert.equal(Object.values(x.checks).filter(v=>v===false).length,1);
 }
 global.fetch=async()=>{throw Error('DO_NOT_LEAK');};
 assert.equal((await read()).body.state,'unavailable');
 global.fetch=async()=>new Response('x'.repeat(131073));
 assert.equal((await read()).body.state,'unavailable');
 assert.deepEqual(snapshot(),before);
});
test('a concurrent diagnostic is refused without a second provider call; test flag and paid discrepancy remain read only',async()=>{
 const before=snapshot();let release,entered,calls=0;
 const began=new Promise(resolve=>{entered=resolve;});
 global.fetch=async()=>{calls++;entered();await new Promise(resolve=>{release=resolve;});
  return reply({...gatewayPayment,status:'succeeded',paid:true,test:true});};
 const first=read();await began;
 try{assert.equal((await read()).status,429);assert.equal(calls,1);}
 finally{release();}
 const r=await first;assert.equal(r.body.provider.status,'succeeded');assert.equal(r.body.provider.test,true);
 assert.equal(r.body.local.status,'failed');assert.deepEqual(snapshot(),before);
});
test('order table uses an explicit superadmin action and formats provider data as text only',()=>{
 const html=fs.readFileSync(path.join(__dirname,'..','public','taiga-admin.html'),'utf8');
 const start=html.indexOf('function formatOrderPaymentDiagnostics('),end=html.indexOf('async function openOrderPaymentDiagnostics(',start);
 assert.ok(start>=0&&end>start);
 const context={};vm.createContext(context);vm.runInContext(html.slice(start,end),context);
 const text=context.formatOrderPaymentDiagnostics({state:'verified',configured_shop_id:'123456',
  local:{advisor_choice:'self',status:'failed',total:150},provider:{status:'succeeded',paid:true,test:true}});
 assert.match(text,/Выбрал сам/);assert.match(text,/123456/);assert.match(text,/платёж тестовый/);assert.match(text,/состояние оплаты расходится/);
 assert.match(html,/const diagnosticButton=currentAdminRole==='super'/);
 assert.match(html,/view\.textContent=formatOrderPaymentDiagnostics\(body\)/);
 assert.match(fs.readFileSync(path.join(__dirname,'routes-orders.js'),'utf8'),/registerOrderPaymentDiagnostics\(router\)/);
});
test.after(()=>{global.fetch=originalFetch;try{db.close();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
