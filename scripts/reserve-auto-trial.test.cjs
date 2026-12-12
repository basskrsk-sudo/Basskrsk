'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createTrialHandler}=require('./reserve-auto-trial.cjs');
const {PAYLOAD}=require('./reserve-auto-router.cjs');
const M=60000,start=1800000000000,trigger='abcdefghijklmnopqrst',testId='a'.repeat(32);
function fixture(readiness={form:true,catalog:true,maintenance:true},reserveReady=Object.values(readiness).every(Boolean),disposable=false){
 let now=start,rows=[],cleaned=false,opened=0;
 const env={RESERVE_AUTO_TRIGGER_ID:trigger,RESERVE_AUTO_TRIAL_ID:testId,RESERVE_AUTO_TRIAL_START:String(start)};
 if(disposable){delete env.RESERVE_AUTO_TRIGGER_ID;env.RESERVE_AUTO_TRIAL_DISPOSABLE='1';}
 const repo={getSample:async()=>rows.at(-1),insertSample:async s=>rows.push(s),cleanup:async()=>{cleaned=true;rows=[];return true;}};
 const handler=createTrialHandler({env,clock:()=>now,open:async opts=>{opened++;a.deepEqual(opts,{testId});return {repo,trialSamples:async()=>rows};},inspect:async(_r,_c,at,opts)=>{a.equal(opts.includeDiagnostics,true);return {at,main:'down',reserveReady,readiness};}});
 const event=(at=now)=>({messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(at).toISOString()},details:{trigger_id:trigger,payload:disposable?'reserve-auto-minute-trial-v2:'+testId:PAYLOAD}}]});
 return {handler,event,set:n=>{now=n;},rows:()=>rows,cleaned:()=>cleaned,opened:()=>opened};
}
test('six actual event slots are isolated, duplicates ignored and no live routes',async()=>{
 const f=fixture(),h=f.handler;
 a.equal((await h({httpMethod:'GET',path:'/q'})).statusCode,503);
 a.equal((await h({action:'trial-status',testId:'b'.repeat(32)})).statusCode,503);
 a.equal(f.opened(),0);
 for(let i=0;i<6;i++){f.set(start+i*M);a.equal((await h(f.event())).statusCode,200);a.equal((await h(f.event())).statusCode,200);}
 a.equal(f.rows().length,6);a.equal(f.rows()[2].autoTarget,'reserve');
 f.set(start+6*M);a.equal((await h(f.event())).statusCode,503);
 a.equal((await h({action:'trial-cleanup',testId})).statusCode,503);
 f.set(start+9*M);a.equal((await h({action:'trial-cleanup',testId})).statusCode,200);a.equal(f.cleaned(),true);
});
test('timer cannot run outside exact slot or wrong trigger',async()=>{
 const f=fixture();f.set(start-M);
 a.equal((await f.handler(f.event())).statusCode,503);
 f.set(start);const e=f.event();e.messages[0].details.trigger_id='z'.repeat(20);
 a.equal((await f.handler(e)).statusCode,503);a.equal(f.opened(),0);
});

test('isolated timer records missing readiness without ever selecting reserve',async()=>{
 const readiness={form:true,catalog:false,maintenance:true},f=fixture(readiness);
 for(let i=0;i<6;i++){f.set(start+i*M);a.equal((await f.handler(f.event())).statusCode,200);}
 a.equal(f.rows().length,6);a.ok(f.rows().every(s=>s.autoTarget==='main'&&!s.reserveReady));a.deepEqual(f.rows()[0].readiness,readiness);
 const bad=fixture(readiness,true);a.equal((await bad.handler(bad.event())).statusCode,503);a.equal(bad.rows().length,0);
});

test('disposable timer authenticates test payload and records one cloud trigger identity',async()=>{
 const f=fixture(undefined,undefined,true);
 const wrong=f.event();wrong.messages[0].details.payload=PAYLOAD;
 a.equal((await f.handler(wrong)).statusCode,503);
 a.equal(f.opened(),0);
 a.equal((await f.handler(f.event())).statusCode,200);
 a.equal(f.rows()[0].triggerId,trigger);
 f.set(start+M);
 const other=f.event();other.messages[0].details.trigger_id='z'.repeat(20);
 a.equal((await f.handler(other)).statusCode,503);
 a.equal((await f.handler(f.event())).statusCode,200);
 a.equal(f.rows().length,2);
});
