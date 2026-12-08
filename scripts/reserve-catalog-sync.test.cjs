'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {handler,createHandler,validateRemoteCatalog,catalogVersion,CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const origin='https://example.com';
function snapshot(overrides={}){
 return {createdAt:new Date().toISOString(),points:[{id:'sir-barsik',name:'Salon',address:'',partners:[{id:'7',name:'Groomer'}],defaultPartner:'7',defaultSource:'auto_single'}],variants:[{id:'10',productId:'1',slug:'legkoe-melkoe',name:'Treat 50g',price:25000}],...overrides};
}
test('validate complete private snapshot and reject invalid prices, ambiguous identifiers, expired or unexpected fields',()=>{
 const c=snapshot();
 assert.equal(validateRemoteCatalog(c),c);
 for(const bad of [
   {...c,createdAt:'2000-01-01'}, {...c,points:[]}, {...c,variants:[{...c.variants[0],price:0}]},
   {...c,variants:[...c.variants,{...c.variants[0],id:'11',productId:'2'}]},
   {...c,points:[{...c.points[0],defaultPartner:'9'}]}, {...c,points:[{...c.points[0],phone:'secret'}]},
   {...c,points:[{...c.points[0],partners:undefined}]}, {...c,variants:[{...c.variants[0],slug:'../x'}]}
 ])assert.throws(()=>validateRemoteCatalog(bad));
});
test('remote QR selection, unchanged heartbeat, fresh POST price guard, and fail-closed storage',async()=>{
 const saved={...process.env},realFetch=global.fetch;
 let cat=snapshot(),storageCalls=0,providerCalls=0,offline=false;
 const context={token:{access_token:'temporary-test-token'}};
 Object.assign(process.env,{RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,EMERGENCY_BASE_URL:origin,EMERGENCY_ENABLED:'1',EMERGENCY_EXPECT_TEST:'1',EMERGENCY_SIGNING_KEY:'a'.repeat(64),YOOKASSA_SHOP_ID:'fake',YOOKASSA_SECRET_KEY:'fake'});
 global.fetch=async (url,opt)=>{
   if(url==='https://storage.yandexcloud.net/'+CATALOG_BUCKET+'/catalog.json'){
     assert.equal(opt.headers.Authorization,'Bearer temporary-test-token');
     assert.equal(opt.redirect,'error');
     storageCalls++;
     if(offline)throw Error('offline');
     return new Response(JSON.stringify(cat),{status:200});
   }
   providerCalls++;
   const payload=JSON.parse(opt.body);
   return {ok:true,json:async()=>({id:'payment-id-12345',status:'pending',paid:false,amount:payload.amount,metadata:payload.metadata,test:true,confirmation:{confirmation_url:'https://yoomoney.ru/checkout/pay'}})};
 };
 const get=ctx=>handler({httpMethod:'GET',path:'/p/sir-barsik/legkoe-melkoe'},ctx);
 const post=(p,ctx=context)=>handler({httpMethod:'POST',path:'/pay',headers:{origin,'content-type':'application/x-www-form-urlencoded'},body:p.toString()},ctx);
 try{
   assert.equal((await get()).statusCode,503);
   const page=await get(context);
   assert.equal(page.statusCode,200);
   assert.match(page.body,/value="sir-barsik" selected/);
   assert.match(page.body,/value="7" selected/);
   assert.match(page.body,/value="10" selected/);
   assert.equal((await get(context)).statusCode,200);
   assert.equal(storageCalls,1);
   const a=page.body.match(/name="a" value="([^"]+)"/)[1];
   const params=new URLSearchParams({a,point:'sir-barsik',item:'10',qty:'1',amount:'',advisor:'7',email:'buyer@example.com'});
   const previous=catalogVersion(cat);
   cat={...cat,createdAt:new Date(Date.parse(cat.createdAt)+1).toISOString()};
   assert.equal(catalogVersion(cat),previous);
   assert.equal((await post(params)).statusCode,303);
   assert.equal(providerCalls,1);
   assert.equal(storageCalls,2);
   cat={...cat,variants:[{...cat.variants[0],price:26000}]};
   assert.equal((await post(params)).statusCode,400);
   assert.equal(providerCalls,1);
   offline=true;
   assert.equal((await post(params)).statusCode,503);
   assert.equal(providerCalls,1);
   const before=storageCalls;
   assert.equal((await handler({httpMethod:'GET',path:'/return',queryStringParameters:{}},context)).statusCode,503);
   assert.equal(storageCalls,before);
   assert.equal((await createHandler(async()=>null)({httpMethod:'GET',path:'/p/sir-barsik/legkoe-melkoe'},{})).statusCode,503);
 }finally{
   global.fetch=realFetch;
   for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];
   Object.assign(process.env,saved);
 }
});
