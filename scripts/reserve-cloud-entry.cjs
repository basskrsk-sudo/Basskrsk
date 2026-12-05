'use strict';
const {createHandler,provider,sendReserveNotification}=require('./build-emergency-payment.cjs');
const {createReserveFlow}=require('./reserve-flow.cjs');
const {createStore}=require('./reserve-ydb-store.cjs');
let driverPromise;
async function getDriver(){
 if(!driverPromise)driverPromise=(async()=>{
   const {Driver,MetadataAuthService}=require('ydb-sdk');
   if(!process.env.RESERVE_YDB_ENDPOINT||!process.env.RESERVE_YDB_DATABASE)throw Error('Missing YDB configuration');
   const driver=new Driver({endpoint:process.env.RESERVE_YDB_ENDPOINT,database:process.env.RESERVE_YDB_DATABASE,authService:new MetadataAuthService()});
   if(!await driver.ready(3000)){await driver.destroy();throw Error('YDB unavailable');}
   return driver;
 })().catch(e=>{driverPromise=undefined;throw e;});
 return driverPromise;
}
exports.handler=createHandler(async c=>{
 const {TypedValues}=require('ydb-sdk');
 const driver=await getDriver();
 return createReserveFlow({store:createStore(driver.tableClient,TypedValues),expectedTest:c.test,fetchPayment:id=>provider(c,'/payments/'+encodeURIComponent(id)),notify:sendReserveNotification,reportError:code=>console.warn(code)});
});
