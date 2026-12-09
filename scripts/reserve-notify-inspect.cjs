'use strict';
// A separate entrypoint for private notification acceptance: no sends, checkout,
// arbitrary recipient lookups, journal access or payment credentials.
const ACTIONS=new Set(['reserve-notify-check','reserve-notify-max-check','reserve-notify-network-check']);
const FORBIDDEN=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','RESERVE_RECONCILE_SHOP','RESERVE_RECONCILE_SECRET','EMERGENCY_SIGNING_KEY','RESERVE_YDB_ENDPOINT','RESERVE_YDB_DATABASE'];
function fail(statusCode,stage){
 return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:false,stage,paymentsEnabled:false})};
}
function createHandler({env=process.env,inspect=input=>require('./reserve-cloud-entry.cjs').notificationCheck(input),network=()=>require('./reserve-notify-network.cjs').diagnose()}={}){
 return async function handler(event){
  if(env.RESERVE_NOTIFY_INSPECT_ONLY!=='1'||env.RESERVE_NOTIFY_CHECK!=='1'||env.EMERGENCY_ENABLED!=='0'||env.EMERGENCY_EXPECT_TEST!=='1'||FORBIDDEN.some(k=>env[k]))return fail(503,'disabled_guard');
  let input=event;
  if(typeof input==='string'){
   if(Buffer.byteLength(input)>256)return fail(400,'invalid_request');
   try{input=JSON.parse(input);}catch{return fail(400,'invalid_request');}
  }
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||!ACTIONS.has(input.action))return fail(400,'invalid_request');
  if(input.action==='reserve-notify-network-check'){
   const expires=Number(env.RESERVE_NOTIFY_EXPIRES);
   if(!Number.isSafeInteger(expires)||expires<=Date.now()||expires-Date.now()>2*60*60*1000)return fail(503,'test_session');
   try{return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify({ok:true,paymentsEnabled:false,...await network()})};}catch{return fail(503,'network_diagnostic');}
  }
  // Only the two read-only identity diagnostics can reach the underlying implementation.
  return inspect({action:input.action});
 };
}
module.exports={handler:createHandler(),createHandler};
