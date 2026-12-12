'use strict';
// Private, finite trial. No HTTP, MAX, payment, live state or live pruning.
const {timerEvent,openResource,readObservation}=require('./reserve-auto-router.cjs');
const {observation,MINUTE}=require('./reserve-failover-control.cjs');
const need=ok=>{if(!ok)throw Error('trial_guard');};
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function configuration(env){
 const trigger=env.RESERVE_AUTO_TRIGGER_ID,testId=env.RESERVE_AUTO_TRIAL_ID;
 const start=Number(env.RESERVE_AUTO_TRIAL_START),disposable=env.RESERVE_AUTO_TRIAL_DISPOSABLE==='1';
 need((disposable?trigger===undefined:/^[a-z0-9]{20}$/.test(trigger||''))&&/^[a-f0-9]{32}$/.test(testId||'')&&Number.isSafeInteger(start)&&start>0&&start%MINUTE===0);
 return {trigger,testId,start,end:start+6*MINUTE,disposable,...(disposable?{payload:'reserve-auto-minute-trial-v2:'+testId}:{})};
}
function createTrialHandler({env=process.env,clock=Date.now,open=openResource,inspect=readObservation}={}){
 return async(event,context)=>{
   try{
     const c=configuration(env),now=clock();
     if(Buffer.isBuffer(event)){need(event.length<=32768);event=event.toString('utf8');}
     if(typeof event==='string'){need(Buffer.byteLength(event)<=32768);event=JSON.parse(event);}
     need(event&&typeof event==='object'&&!Array.isArray(event)&&!['httpMethod','requestContext','rawPath','headers','body'].some(k=>Object.hasOwn(event,k)));
     if(Object.hasOwn(event,'action')){
       need(Object.keys(event).length===2&&event.testId===c.testId&&['trial-status','trial-cleanup'].includes(event.action));
       if(event.action==='trial-cleanup'){
         // Timer deliveries cannot write after the window, and even in-flight
         // executions have expired before cleanup becomes possible.
         need(now>=c.end+180000);
         return json(200,{ok:true,cleaned:await (await open({testId:c.testId})).repo.cleanup()});
       }
       return json(200,{ok:true,samples:await (await open({testId:c.testId})).trialSamples()});
     }
     // Disposable trigger is created with the correct immutable target tag.
     // A private invocation must carry its unique test payload; every row
     // records the actual trigger ID, verified against cloud readback by CI.
     const trigger=c.disposable?event?.messages?.[0]?.details?.trigger_id:c.trigger;
     need(typeof trigger==='string'&&/^[a-z0-9]{20}$/.test(trigger));
     const at=timerEvent(event,{...c,trigger},now);
     need(at>=c.start&&at<c.end&&now>=c.start&&now<c.end+75000);
     const resource=await open({testId:c.testId});
     const previous=await resource.repo.getSample();
     if(c.disposable&&previous)need(previous.triggerId===trigger);
     if(previous&&previous.slot>=Math.floor(at/MINUTE))return json(200,{ok:true,duplicate:true});
     const observed=await inspect(resource,context,at,{clock,includeDiagnostics:true});
     const readiness=observed.readiness;
     need(readiness&&Object.keys(readiness).sort().join(',')==='catalog,form,maintenance'&&Object.values(readiness).every(x=>typeof x==='boolean')&&Object.values(readiness).every(Boolean)===observed.reserveReady);
     const sample=observation(previous,observed);
     need(sample&&sample.slot===Math.floor(at/MINUTE));
     const durationMs=clock()-now;
     need(Number.isSafeInteger(durationMs)&&durationMs>=0&&durationMs<=60000);
     await resource.repo.insertSample({...sample,durationMs,readiness,...(c.disposable?{triggerId:trigger}:{})});
     return json(200,{ok:true});
   }catch{return json(503,{ok:false,stage:'isolated_trial'});}
 };
}
module.exports={handler:createTrialHandler(),createTrialHandler,configuration};
