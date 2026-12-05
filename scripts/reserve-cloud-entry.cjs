'use strict';
const {createHandler,currentCatalog,provider,sendReserveNotification}=require('./build-emergency-payment.cjs');
const {createReserveFlow}=require('./reserve-flow.cjs');
const {createStore}=require('./reserve-ydb-store.cjs');
let driverPromise;
async function getDriver(){
 if(!driverPromise)driverPromise=(async()=>{
   const {Driver,TokenAuthService}=require('ydb-sdk');
   const response=await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'},signal:AbortSignal.timeout(2000),redirect:'error'});
   if(!response.ok)throw Error('Metadata authentication unavailable');
   const token=await response.json();
   if(typeof token.access_token!=='string'||!Number.isFinite(token.expires_in))throw Error('Invalid metadata token');
   if(!process.env.RESERVE_YDB_ENDPOINT||!process.env.RESERVE_YDB_DATABASE)throw Error('Missing YDB configuration');
   const driver=new Driver({endpoint:process.env.RESERVE_YDB_ENDPOINT,database:process.env.RESERVE_YDB_DATABASE,authService:new TokenAuthService(token.access_token)});
   if(!await driver.ready(3000)){await driver.destroy();throw Error('YDB unavailable');}
   return {driver,expiresAt:Date.now()+Math.max(0,token.expires_in-120)*1000};
 })().catch(e=>{driverPromise=undefined;throw e;});
 const current=await driverPromise;
 if(current.expiresAt<=Date.now()){driverPromise=undefined;await current.driver.destroy();return getDriver();}
 return current.driver;
}
const checkoutHandler=createHandler(async c=>{
 const {TypedValues}=require('ydb-sdk');
 const driver=await getDriver();
 return createReserveFlow({store:createStore(driver.tableClient,TypedValues),expectedTest:c.test,fetchPayment:id=>provider(c,'/payments/'+encodeURIComponent(id)),notify:sendReserveNotification,reportError:code=>console.warn(code)});
});

function json(statusCode,data){
 return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(data)};
}
// The private staging version has no payment credentials and cannot accept
// payments even if someone invokes the normal payment route. The operator
// console invokes this readiness check using an explicit raw JSON payload.
async function stagingHandler(event){
 if(process.env.EMERGENCY_ENABLED!=='0'||process.env.EMERGENCY_EXPECT_TEST!=='1')return json(503,{ok:false,stage:'disabled_guard'});
 if(process.env.YOOKASSA_SHOP_ID||process.env.YOOKASSA_SECRET_KEY||process.env.EMERGENCY_TELEGRAM_BOT_TOKEN)return json(503,{ok:false,stage:'credentials_guard'});
 const raw=typeof event==='string'?event:event?.body;
 let input=event;
 if(typeof raw==='string'){try{input=JSON.parse(raw);}catch{return json(400,{ok:false});}}
 if(!input||input.action!=='reserve-readiness'||Object.keys(input).length!==1)return json(503,{ok:false,stage:'staging_disabled'});
 let stage='catalog';
 try{
   const cat=currentCatalog();
   stage='ydb';
   const driver=await getDriver();
   const r=await driver.tableClient.withSessionRetry(session=>session.executeQuery('SELECT event_key FROM reserve_events LIMIT 1;'));
   if(!Array.isArray(r?.resultSets?.[0]?.rows))throw Error('Unexpected query result');
   return json(200,{ok:true,paymentsEnabled:false,catalog:true,points:cat.points.length,variants:cat.variants.length,ydb:true});
 }catch(e){
   return json(503,{ok:false,paymentsEnabled:false,stage});
 }
}
exports.handler=event=>{
 if(process.env.RESERVE_STAGE_ONLY==='1')return stagingHandler(event);
 return checkoutHandler(event);
};
