'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {timerEvent,collect,report,configuration,createHandler}=require('./reserve-monitor-trial.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const MINUTE=60000,base=1800000000000,id='a'.repeat(32),trigger='b'.repeat(20);
const env={RESERVE_MONITOR_TRIAL:'1',RESERVE_STAGE_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_MONITOR_TEST_ID:id,RESERVE_MONITOR_START:String(base),RESERVE_MONITOR_EXPIRES:String(base+25*MINUTE),RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'a'.repeat(20)+'/etn61avdo771bma82st2'};
const c=configuration(env);
const event=at=>({messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(at).toISOString()},details:{trigger_id:trigger,payload:c.payload}}]});
test('timer validates exact finite trial payload, folder, time, trigger and no HTTP input',async()=>{
 assert.deepEqual(timerEvent(event(base),c,base+1000),{triggerId:trigger,at:base});
 for(const mutate of [e=>e.messages[0].details.payload='other',e=>e.messages[0].event_metadata.folder_id='other',e=>e.messages.push({...e.messages[0],details:{...e.messages[0].details,trigger_id:'z'.repeat(20)}}),e=>e.action='fake']){
   const e=event(base);mutate(e);assert.throws(()=>timerEvent(e,c,base));
 }
 assert.throws(()=>timerEvent(event(base),c,base+76000));
 assert.throws(()=>configuration({...env,YOOKASSA_SECRET_KEY:'not-allowed'}));
 let opens=0;const h=createHandler({env,clock:()=>base,open:async()=>{opens++;throw Error('unexpected');}});
 await assert.rejects(h({httpMethod:'POST',body:JSON.stringify(event(base))}),/configuration_or_request/);
 await assert.rejects(h({action:'reserve-monitor-trial-simulate'}),/timer_event/);
 assert.equal(opens,0);
});
function fixture(){
 let latest=null,now=base,main='down',ready=true,catalogAge=0,probes=0;
 const repository={getSample:async()=>latest,insertSample:async s=>{if(latest&&latest.slot>=s.slot)return false;latest=s;return true;}};
 const shape=Object.fromEntries(['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'].map(k=>[k,true]));
 const resource={readMaintenance:async()=>({heartbeat:{v:2,release:'live-integrated-timer-r2',triggerId:'a1siua5oijdgjfj32gga',stage:'done',ok:ready,complete:true,at:now},trace:{v:2,release:'live-integrated-timer-r2',stage:'done',at:now,shape}})};
 const deps={repository,resource,context:{},c,clock:()=>now,observeMain:async()=>{probes++;return {decision:main==='down'?'candidate_reserve':'keep_main',first:{reserve:{state:'ok'}}};},loadCatalog:async()=>({createdAt:new Date(now-catalogAge).toISOString(),points:[{id:'P1',name:'Point',address:'',partners:[],defaultPartner:null,defaultSource:null}],variants:[{id:'V1',productId:'X1',slug:'item',name:'Item',price:100}]})};
 return {tick:async at=>{now=at+1000;return collect({...deps,event:{at,triggerId:trigger}});},deps,probes:()=>probes,setMain:v=>main=v,setReady:v=>ready=v,setAge:v=>catalogAge=v,get:()=>latest};
}
test('real-data collector consumes a single slot once, reports three consecutive samples without live mutation',async()=>{
 const f=fixture();
 let r=await f.tick(base);assert.equal(r.wouldRoute,'main');assert.equal(r.consecutive,1);
 r=await f.tick(base);assert.equal(r.consecutive,1);assert.equal(f.probes(),1);
 r=await f.tick(base+MINUTE);assert.equal(r.consecutive,2);
 r=await f.tick(base+2*MINUTE);assert.equal(r.consecutive,3);assert.equal(r.wouldRoute,'reserve');assert.equal(r.reserveReady,true);
 assert.equal(r.liveRoutingChanged,false);
 assert.equal(report(f.get(),c,base+2*MINUTE+151000).telemetryFresh,false);
});
test('stale catalog or failed maintenance prevent reserve selection; gaps reset evidence',async()=>{
 const f=fixture();f.setAge(13*60*MINUTE);
 assert.equal((await f.tick(base)).reserveReady,false);
 f.setAge(0);f.setReady(false);
 assert.equal((await f.tick(base+MINUTE)).reserveReady,false);
 f.setReady(true);
 const r=await f.tick(base+3*MINUTE);assert.equal(r.reserveReady,true);assert.equal(r.consecutive,1);assert.equal(r.wouldRoute,'main');
});
