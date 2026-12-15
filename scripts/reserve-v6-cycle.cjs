'use strict';
// Private, bounded v6 trial. No HTTP, real timer, owner commands or payment.
// The ordinary v6 cycle runs against an isolated test namespace only.
const {openResource,runObservationCycle,readObservation,WARM_PROFILE}=require('./reserve-auto-router.cjs');
const {WARM_STEP,MINUTE}=require('./reserve-failover-control.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const COUNT=6,STEP=WARM_STEP*MINUTE,AGE=75000;
const need=ok=>{if(!ok)throw Error('v6_trial_guard');};
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function configuration(env){
 const testId=env.RESERVE_V6_TRIAL_ID,start=Number(env.RESERVE_V6_TRIAL_START),sourceSha=env.RESERVE_V6_TRIAL_SOURCE,bundleSha256=env.RESERVE_V6_TRIAL_BUNDLE;
 need(env.RESERVE_V6_TRIAL==='1'&&/^[a-f0-9]{32}$/.test(testId||'')&&/^[a-f0-9]{40}$/.test(sourceSha||'')&&/^[a-f0-9]{64}$/.test(bundleSha256||''));
 need(Number.isSafeInteger(start)&&start>0&&start%STEP===0);
 need(env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET);
 need(!Object.keys(env).some(k=>/^(?:EMERGENCY_|YOOKASSA_|YUKASSA_|RESERVE_MANUAL_|RESERVE_AUTO_|RESERVE_RECONCILE_)/.test(k)));
 return {testId,start,end:start+COUNT*STEP,sourceSha,bundleSha256};
}
function createHandler({env=process.env,clock=Date.now,open=openResource,inspect=readObservation}={}){
 return async(event,context)=>{
  const started=clock();
  try{
   const c=configuration(env);
   if(Buffer.isBuffer(event)){need(event.length<=256);event=event.toString('utf8');}
   if(typeof event==='string'){need(Buffer.byteLength(event)<=256);event=JSON.parse(event);}
   need(event&&typeof event==='object'&&!Array.isArray(event)&&event.testId===c.testId);
   const get=()=>open({testId:c.testId,profile:WARM_PROFILE});
   const identity={profile:WARM_PROFILE,sourceSha:c.sourceSha,bundleSha256:c.bundleSha256,testId:c.testId};
   if(['v6-status','v6-cleanup'].includes(event.action)){
    need(Object.keys(event).sort().join(',')==='action,testId');
    if(event.action==='v6-cleanup'){
     // No admissible cycle can still be in flight after this deadline.
     need(started>=c.end+AGE+60000);
     const resource=await get();
     need(await resource.repo.cleanup()===true);
     need((await resource.trialSamples()).length===0);
     return json(200,{ok:true,...identity,cleaned:true});
    }
    const resource=await get();
    return json(200,{ok:true,...identity,samples:await resource.trialSamples()});
   }
   need(event.action==='v6-cycle'&&Object.keys(event).sort().join(',')==='action,slot,testId'&&Number.isInteger(event.slot)&&event.slot>=0&&event.slot<COUNT);
   const at=c.start+event.slot*STEP;
   need(started>=at&&started-at<=AGE);
   const resource=await get();
   const result=await runObservationCycle({...resource,prune:n=>resource.trialPruneCheck(n)},context,at,{clock,started,inspect,profile:WARM_PROFILE,cadenceMinutes:WARM_STEP,requirePrune:true});
   const durationMs=clock()-started;
   need(!result.duplicate&&Number.isSafeInteger(durationMs)&&durationMs>=0&&durationMs<=60000);
   const status=result.status;
   need(status.sampleAt===at&&status.sampleProfile===WARM_PROFILE&&status.telemetryFresh===true);
   return json(200,{ok:true,...identity,slot:event.slot,at,durationMs,main:status.sampleMain,reserveReady:status.sampleReserveReady,readiness:status.readiness,warmFallback:status.warmFallback,probeCodes:status.probeCodes,...(result.maintenanceEvidence?{maintenanceEvidence:result.maintenanceEvidence}:{})});
  }catch{return json(503,{ok:false,stage:'v6_isolated_cycle'});}
 };
}
module.exports={handler:createHandler(),createHandler,configuration,COUNT,STEP,AGE};
