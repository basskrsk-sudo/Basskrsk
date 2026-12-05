'use strict';
const {createHandler,provider,sendReserveNotification}=require('./build-emergency-payment.cjs');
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
exports.handler=createHandler(async c=>{
 const {TypedValues}=require('ydb-sdk');
 const driver=await getDriver();
 return createReserveFlow({store:createStore(driver.tableClient,TypedValues),expectedTest:c.test,fetchPayment:id=>provider(c,'/payments/'+encodeURIComponent(id)),notify:sendReserveNotification,reportError:code=>console.warn(code)});
});
