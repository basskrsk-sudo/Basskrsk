'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {handler,createHandler,validateRemoteCatalog,catalogVersion,CATALOG_BUCKET,collectSnapshot}=require('./build-emergency-payment.cjs');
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

test('catalog sync uses only compact endpoints and preserves prices and default groomer selection',async()=>{
 const calls=[];let activeAdvisors=0,maxAdvisors=0;
 const points=Array.from({length:10},(_,i)=>({id:'shop-'+i,name:'Shop '+i,addr:'Address '+i}));
 const products=[{id:1,slug:'treat',name:'Treat',variants:[{id:11,weight:'50g',price:250},{id:12,weight:'100g',price:400}]}];
 const fetchImpl=async(url,opt)=>{
   const u=new URL(url),route=u.pathname+u.search;
   assert.equal(u.origin,new URL('https://хвостмаркет.рф').origin);
   assert.equal(opt.method,'GET');assert.equal(opt.redirect,'error');
   calls.push(route);
   if(route==='/api/points?view=storefront')return Response.json({points});
   if(route==='/api/products/directory')return Response.json({products});
   const m=/^\/api\/points\/shop-(\d+)\/partners$/.exec(route);
   assert.ok(m,'Unexpected heavy or external endpoint: '+route);
   activeAdvisors++;maxAdvisors=Math.max(maxAdvisors,activeAdvisors);
   await new Promise(resolve=>setImmediate(resolve));activeAdvisors--;
   if(m[1]==='0')return Response.json({partners:[{id:7,full_name:'Groomer'}],default_partner_id:7,default_source:'auto_single'});
   if(m[1]==='1')return Response.json({partners:[{id:8,full_name:'First'},{id:9,full_name:'Second'}],default_partner_id:9,default_source:'auto_owner_link'});
   return Response.json({partners:[],default_partner_id:null,default_source:null});
 };
 const now=Date.now();
 const result=await collectSnapshot({fetchImpl,now:()=>now});
 assert.equal(calls.length,12);
 assert.equal(maxAdvisors,1);
 assert.equal(result.createdAt,new Date(now).toISOString());
 assert.equal(result.points.length,10);
 assert.deepEqual(result.variants,[{id:'11',productId:'1',slug:'treat',name:'Treat 50g',price:25000},{id:'12',productId:'1',slug:'treat',name:'Treat 100g',price:40000}]);
 assert.deepEqual(result.points[0],{id:'shop-0',name:'Shop 0',address:'Address 0',partners:[{id:'7',name:'Groomer'}],defaultPartner:'7',defaultSource:'auto_single'});
 assert.equal(result.points[1].defaultPartner,'9');
 assert.equal(result.points[1].defaultSource,'auto_owner_link');
 assert.deepEqual(result.points[2].partners,[]);
 assert.equal(result.points[2].defaultPartner,null);
});
test('failed compact catalog or advisor response stops collection instead of heavy fallback',async()=>{
 const calls=[];
 const fetchImpl=async url=>{
   const u=new URL(url),route=u.pathname+u.search;calls.push(route);
   if(route==='/api/points?view=storefront')return Response.json({points:[{id:'shop',name:'Shop'}]});
   if(route==='/api/products/directory')return new Response('',{status:503});
   throw Error('Must not try heavy endpoint');
 };
 await assert.rejects(collectSnapshot({fetchImpl}),/Site HTTP 503/);
 assert.equal(calls.length,2);
 const choicesMissing=async url=>{
   const route=new URL(url).pathname;
   if(route==='/api/points')return Response.json({points:[{id:'shop',name:'Shop'}]});
   if(route==='/api/products/directory')return Response.json({products:[{id:1,slug:'item',name:'Treat',variants:[{id:11,weight:'50g',price:250}]}]});
   if(route==='/api/points/shop/partners')return Response.json({partners:[]});
   throw Error('Must not try heavy endpoint');
 };
 await assert.rejects(collectSnapshot({fetchImpl:choicesMissing}),/Invalid advisor snapshot/);
});

test('snapshot diagnostic contains only fixed stage and error category, never raw details',async()=>{
 const {snapshotDiagnostic}=require('./build-emergency-payment.cjs');
 const points={points:[{id:'private-point',name:'Private name'}]};
 const products={products:[{id:1,slug:'item',name:'Treat',variants:[{id:11,weight:'50g',price:250}]}]};
 async function check(stage,failure,expected){
   const calls=[];
   const fetchImpl=async url=>{
     const p=new URL(url).pathname;
     const actual=p==='/api/points'?'points':p==='/api/products/directory'?'products':'advisors';
     calls.push(actual);
     if(actual===stage)return failure();
     return Response.json(actual==='points'?points:actual==='products'?products:{partners:[],default_partner_id:null,default_source:null});
   };
   await assert.rejects(collectSnapshot({fetchImpl}),error=>{
     assert.equal(snapshotDiagnostic(error),expected);
     assert.doesNotMatch(snapshotDiagnostic(error),/private|secret|Private/);
     return true;
   });
   assert.ok(calls.length<=3);
 }
 await check('points',()=>new Response('secret',{status:503}),'Catalog diagnostic: points http_503');
 await check('products',()=>new Response('secret'),'Catalog diagnostic: products json');
 await check('advisors',()=>{throw new DOMException('secret','TimeoutError');},'Catalog diagnostic: advisors timeout');
 await check('advisors',()=>Response.json({partners:[]}),'Catalog diagnostic: advisors invalid_shape');
 await check('advisors',()=>Response.json({partners:[{id:'bad',full_name:'secret'}],default_partner_id:null,default_source:null}),'Catalog diagnostic: advisors invalid_values');
 assert.equal(snapshotDiagnostic(new Error('secret')),'Catalog diagnostic: catalog unexpected');
});
