'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createHandler,STEP,COUNT,AGE}=require('./reserve-v6-cycle.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const {WARM_PROFILE}=require('./reserve-auto-router.cjs');
const start=1800000000000,testId='a'.repeat(32);
const env={RESERVE_V6_TRIAL:'1',RESERVE_V6_TRIAL_ID:testId,RESERVE_V6_TRIAL_START:String(start),RESERVE_V6_TRIAL_SOURCE:'b'.repeat(40),RESERVE_V6_TRIAL_BUNDLE:'c'.repeat(64),RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'d'.repeat(20)+'/etn61avdo771bma82st2',RESERVE_CATALOG_BUCKET:CATALOG_BUCKET};
function fixture({options=env,pruneFails=false}={}){
 let now=start,rows=[],opens=0,prunes=0,probes=0,reads=0;
 const repo={getMode:async()=>({rev:0,mode:'auto',at:0,actor:'initial'}),getSample:async()=>{reads++;return rows.at(-1);},insertSample:async s=>{now+=400;rows.push(s);return true;},cleanup:async()=>{rows=[];return true;}};
 const handler=createHandler({env:options,clock:()=>now,open:async args=>{a.deepEqual(args,{testId,profile:WARM_PROFILE});opens++;now+=100;return {repo,trialSamples:async()=>rows,trialPruneCheck:async()=>{prunes++;now+=200;if(pruneFails)throw Error('read failed');}};},inspect:async(_r,_c,at,opts)=>{probes++;a.equal(opts.warmReads,true);now+=1000;return {at,main:'healthy',reserveReady:true,readiness:{catalog:true,form:true,maintenance:true},warmFallback:false,probeCodes:{first:{live:'ok',health:'ok',checkout:'ok',reserve:'form_available'},second:null}};}});
 return {handler,rows:()=>rows,set:n=>{now=n;},counts:()=>({opens,prunes,probes,reads})};
}
test('real shared v6 path measures open, observation, insert, readback and retention read across six slots',async()=>{
 const f=fixture();
 for(let i=0;i<COUNT;i++){f.set(start+i*STEP);const r=await f.handler({action:'v6-cycle',testId,slot:i});a.equal(r.statusCode,200);const body=JSON.parse(r.body);a.equal(body.durationMs,1700);a.equal(body.main,'healthy');a.equal(body.reserveReady,true);a.equal(body.at,start+i*STEP);a.equal(body.profile,WARM_PROFILE);}
 a.equal(f.rows().length,6);a.equal(f.rows()[0].durationMs,1100);a.equal(f.counts().prunes,6);a.equal(f.counts().probes,6);
 a.equal((await f.handler({action:'v6-cycle',testId,slot:5})).statusCode,503);
 a.equal(f.counts().probes,6);
 a.equal((await f.handler({action:'v6-cleanup',testId})).statusCode,503);
 f.set(start+COUNT*STEP+AGE+60000);
 a.equal(JSON.parse((await f.handler({action:'v6-cleanup',testId})).body).cleaned,true);a.equal(f.rows().length,0);
});
test('wrong namespace, time, event, credentials and slot fail before opening database',async()=>{
 const f=fixture();f.set(start-1);
 a.equal((await f.handler({action:'v6-cycle',testId,slot:0})).statusCode,503);
 f.set(start+AGE+1);
 for(const e of [{action:'v6-cycle',testId,slot:0},{action:'v6-cycle',testId:'z'.repeat(32),slot:0},{action:'v6-cycle',testId,slot:6},{action:'v6-status',testId,httpMethod:'GET'},{messages:[]},{action:'v6-cycle',testId,slot:0,extra:true}])a.equal((await f.handler(e)).statusCode,503);
 a.equal(f.counts().opens,0);
 const forbidden=fixture({options:{...env,EMERGENCY_MAX_BOT_TOKEN:'test'}});
 a.equal((await forbidden.handler({action:'v6-status',testId})).statusCode,503);a.equal(forbidden.counts().opens,0);
});
test('retention query failure is not counted as a complete successful cycle',async()=>{
 const f=fixture({pruneFails:true});a.equal((await f.handler({action:'v6-cycle',testId,slot:0})).statusCode,503);
 a.equal(f.counts().probes,1);a.equal(f.counts().prunes,1);
});
