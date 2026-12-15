'use strict';
// Dedicated private diagnostic version: no YDB, MAX, QR redirects, timers,
// provider credentials or payment code. Only fixed public GETs.
const {observeCombined,observeWarmFirst}=require('./reserve-health-observer.cjs');
const WARM_PROFILE='warm-first-v1';
const ACTION='reserve-combined-diagnostic';
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function allowed(event){
 try{
  if(Buffer.isBuffer(event)){if(event.length>256)return false;event=event.toString('utf8');}
  if(typeof event==='string'){if(Buffer.byteLength(event)>256)return false;event=JSON.parse(event);}
  return !!event&&typeof event==='object'&&!Array.isArray(event)&&Object.keys(event).length===1&&event.action===ACTION;
 }catch{return false;}
}
function createHandler({env=process.env,inspect,clock=Date.now}={}){
 return async(event)=>{
  const profile=env.RESERVE_COMBINED_DIAGNOSTIC_PROFILE;
  if(env.RESERVE_COMBINED_DIAGNOSTIC!=='1'||!/^[a-f0-9]{64}$/.test(env.RESERVE_COMBINED_DIAGNOSTIC_SHA256||'')||
     (profile!==undefined&&profile!==WARM_PROFILE))
   return json(503,{ok:false,stage:'configuration'});
  if(!allowed(event))return json(403,{ok:false,stage:'private_action_only'});
  const start=clock();
  try{
   const observation=await (inspect??(profile===WARM_PROFILE?observeWarmFirst:observeCombined))();
   const durationMs=clock()-start;
   if(!Number.isSafeInteger(durationMs)||durationMs<0||durationMs>60000)return json(503,{ok:false,stage:'duration'});
   return json(200,{ok:true,diagnosticOnly:true,readOnly:true,paymentsCreated:0,bundleSha256:env.RESERVE_COMBINED_DIAGNOSTIC_SHA256,durationMs,...(profile===WARM_PROFILE?{profile}:{}),observation});
  }catch{return json(503,{ok:false,stage:'observation'});}
 };
}
module.exports={handler:createHandler(),createHandler,allowed,ACTION};
