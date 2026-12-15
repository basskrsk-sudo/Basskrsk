'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {observation,decision,createController,initial,routePlan,heartbeatReady,classifyObservation,MINUTE,MAX_AGE}=require('./reserve-failover-control.cjs');
const {createWebhook,ROUTE}=require('./reserve-failover-max.cjs');
const base=1800000000000;
const qr={httpMethod:'GET',path:'/p/P1/treat',queryStringParameters:{}};
function model(){
 let mode=initial(),sample=null,time=base;
 const repo={getMode:async()=>mode,getSample:async()=>sample,
 insertMode:async v=>{if(v.rev!==mode.rev+1)return false;mode=v;return true;},
 insertSample:async v=>{if(sample&&v.slot<=sample.slot)return false;sample=v;return true;}};
 return {controller:createController(repo,{now:()=>time}),get now(){return time;},set now(v){time=v;},repo};
}
test('three consecutive minute failures switch, recovery takes five complete minutes; stale and missing samples do not switch',async()=>{
 const f=model(),c=f.controller;
 let s;
 for(let i=0;i<3;i++){f.now=base+i*MINUTE;s=await c.observe({at:f.now,main:'down',reserveReady:true});assert.equal(s.target,i<2?'main':'reserve');}
 assert.equal(f.now-base,120000);
 assert.equal(routePlan(qr,s).action,'redirect');
 assert.match(routePlan(qr,s).response.headers.Location,/\/p\/P1\/treat$/);
 for(const e of [{...qr,httpMethod:'POST'},{httpMethod:'POST',path:'/api/max/webhook'},{...qr,queryStringParameters:{token:'private'}},{httpMethod:'GET',path:'/admin'}])assert.equal(routePlan(e,s).action,'main');
 f.now+=MAX_AGE+1;
 assert.equal((await c.status()).target,'hold');
 assert.equal(routePlan(qr,await c.status()).response.statusCode,503);
 for(let i=0;i<6;i++){f.now+=MINUTE;s=await c.observe({at:f.now,main:'healthy',reserveReady:true});assert.equal(s.target,i<5?'reserve':'main');}
 const gap=model();await gap.controller.observe({at:gap.now,main:'down',reserveReady:true});
 gap.now+=2*MINUTE;assert.equal((await gap.controller.observe({at:gap.now,main:'down',reserveReady:true})).failures,1);
});
test('uncertain or reserve not ready resets outage streak; duplicate and late sample cannot advance',async()=>{
 const f=model(),c=f.controller;
 await c.observe({at:f.now,main:'down',reserveReady:true});
 assert.equal((await c.observe({at:f.now,main:'down',reserveReady:true})).failures,1);
 f.now+=MINUTE;assert.equal((await c.observe({at:f.now,main:'uncertain',reserveReady:true})).failures,0);
 f.now+=MINUTE;assert.equal((await c.observe({at:f.now,main:'down',reserveReady:false})).target,'main');
 assert.equal((await c.observe({at:f.now-MINUTE,main:'down',reserveReady:true})).failures,0);
});
test('manual control persists through recovery, stale revision cannot undo; no force main during outage',async()=>{
 const f=model(),c=f.controller;
 assert.equal((await c.setMode('force_reserve',0)).reason,'unverified');
 await c.observe({at:f.now,main:'down',reserveReady:true});
 const on=await c.setMode('force_reserve',0);
 assert.equal(on.changed,true);assert.equal(on.status.target,'reserve');
 assert.equal((await c.setMode('force_main',1)).reason,'unverified');
 assert.equal((await c.setMode('auto',0)).reason,'stale');
 for(let i=0;i<6;i++){f.now+=MINUTE;await c.observe({at:f.now,main:'healthy',reserveReady:true});}
 assert.equal((await c.status()).target,'reserve');
 const off=await c.setMode('force_main',1);
 assert.equal(off.changed,true);assert.equal(off.status.target,'main');
 assert.equal((await c.setMode('auto',2)).changed,true);
});
test('concurrent commands compare-and-set one revision',async()=>{
 const f=model();await f.controller.observe({at:f.now,main:'healthy',reserveReady:true});
 const r=await Promise.all([f.controller.setMode('force_main',0),f.controller.setMode('force_reserve',0)]);
 assert.equal(r.filter(x=>x.changed).length,1);assert.equal((await f.controller.status()).revision,1);
});
const reviewer={chatId:'-701',userId:'702',botId:'703'},secret='synthetic_webhook_secret_1234567890';
function maxFixture(f){
 const outputs=[];let verifies=0;
 const h=createWebhook({enabled:true,secret,reviewer,controller:f.controller,verify:async()=>{verifies++;return true;},deliver:async m=>{outputs.push(m);return true;},now:()=>f.now});
 const user={user_id:702,is_bot:false},bot={user_id:703,is_bot:true};
 const message=text=>({update_type:'message_created',message:{timestamp:f.now,sender:user,recipient:{chat_id:-701,chat_type:'dialog',user_id:703},body:{mid:'fake-input',text}}});
 const callback=payload=>({update_type:'message_callback',callback:{timestamp:f.now,callback_id:'fake-callback',payload,user},message:{sender:bot,recipient:{chat_id:-701,chat_type:'dialog',user_id:702},body:{mid:'fake-preview'}}});
 const send=(u,patch={})=>h({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify(u),...patch});
 return {outputs,message,callback,send,verifies:()=>verifies};
}
test('MAX commands require authenticated fresh exact private dialog and explicit signed confirmation',async()=>{
 const f=model(),m=maxFixture(f);await f.controller.observe({at:f.now,main:'healthy',reserveReady:true});
 assert.equal((await m.send(m.message('/reserve_on'),{headers:{}})).statusCode,401);
 const wrong=m.message('/reserve_on');wrong.message.recipient.chat_type='chat';
 assert.equal(JSON.parse((await m.send(wrong)).body).ignored,true);
 assert.equal(m.verifies(),0);
 await m.send(m.message('/reserve_status'));assert.match(m.outputs.at(-1).text,/ТЕСТ/);
 await m.send(m.message('/reserve_on'));
 assert.equal((await f.controller.status()).revision,0);
 const payload=m.outputs.at(-1).attachments[0].payload.buttons[0][0].payload;
 await m.send(m.callback(payload.slice(0,-1)+(payload.endsWith('0')?'1':'0')));
 assert.equal((await f.controller.status()).revision,0);
 await m.send(m.callback(payload));assert.equal((await f.controller.status()).target,'reserve');
 await m.send(m.callback(payload));assert.equal((await f.controller.status()).revision,1);
 await m.send(m.message('/reserve_off'));const old=m.outputs.at(-1).attachments[0].payload.buttons[0][0].payload;
 f.now+=121000;await m.send(m.callback(old));assert.equal((await f.controller.status()).mode,'force_reserve');
});
test('reserve readiness requires exact real heartbeat, trace, catalog freshness and public form',()=>{
 const h={v:2,release:'live-integrated-timer-r2',triggerId:'a1siua5oijdgjfj32gga',stage:'done',ok:true,complete:true,at:base};
 const t={v:2,release:h.release,stage:'done',at:base,shape:Object.fromEntries(['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'].map(k=>[k,true]))};
 assert.equal(heartbeatReady(h,t,base),true);
 assert.equal(heartbeatReady(h,{...t,at:base-1},base),false);
 assert.equal(heartbeatReady(h,t,base+421000),false);
 const report={decision:'candidate_reserve',first:{reserve:{state:'ok'}},second:{reserve:{state:'ok'}}};
 assert.deepEqual(classifyObservation(report,{heartbeat:true,catalogFresh:true},base),{at:base,main:'down',reserveReady:true});
 assert.equal(classifyObservation(report,{heartbeat:false,catalogFresh:true},base).reserveReady,false);
 assert.equal(classifyObservation(report,{heartbeat:true,catalogFresh:false},base).reserveReady,false);
});

test('five-minute cadence cannot inherit minute streaks; missing cycle resets; stale reserve holds',async()=>{
 const {ECONOMY_STEP,ECONOMY_MAX_AGE}=require('./reserve-failover-control.cjs');
 const f=model(),c=createController(f.repo,{now:()=>f.now,cadenceMinutes:ECONOMY_STEP});
 await f.controller.observe({at:f.now,main:'down',reserveReady:true});
 f.now+=5*MINUTE;
 assert.equal((await c.observe({at:f.now,main:'down',reserveReady:true,durationMs:1200})).failures,1);
 f.now+=10*MINUTE;
 assert.equal((await c.observe({at:f.now,main:'down',reserveReady:true})).failures,1);
 for(let i=0;i<2;i++){f.now+=5*MINUTE;await c.observe({at:f.now,main:'down',reserveReady:true});}
 assert.equal((await c.status()).target,'reserve');
 f.now+=5*MINUTE;assert.equal((await c.status()).target,'reserve');
 f.now+=ECONOMY_MAX_AGE-5*MINUTE+1;assert.equal((await c.status()).target,'hold');
 f.now=Math.ceil(f.now/(5*MINUTE))*5*MINUTE;
 for(let i=0;i<6;i++){await c.observe({at:f.now,main:'healthy',reserveReady:true});assert.equal((await c.status()).target,i===5?'main':'reserve');if(i!==5)f.now+=5*MINUTE;}
});
test('economy owner confirmation performs immediate check without creating fake scheduled sample',async()=>{
 const f=model();let checks=0,ready=true;
 const c=createController(f.repo,{now:()=>f.now,cadenceMinutes:5,verifyManual:async()=>{checks++;return {main:'down',reserveReady:ready};}});
 assert.equal((await c.status()).telemetryFresh,false);
 assert.equal((await c.setMode('force_reserve',0)).status.target,'reserve');
 assert.equal(checks,1);assert.equal(await f.repo.getSample(),null);
 assert.equal((await c.setMode('force_main',0)).reason,'stale');assert.equal(checks,1);
 assert.equal((await c.setMode('auto',1)).reason,'unverified');
 f.now+=5*MINUTE;assert.equal((await c.status()).target,'reserve');
 await c.observe({at:f.now,main:'down',reserveReady:false});assert.equal((await c.status()).target,'hold');
 ready=false;assert.equal((await c.setMode('force_reserve',1)).reason,'unverified');
 ready=true;f.now+=1;assert.equal((await c.setMode('force_reserve',1)).status.target,'reserve');
 assert.equal((await f.repo.getSample()).failures,0);
 assert.equal((await c.setMode('auto',2)).changed,true);
});


test('ten-minute cycles reset old cadence and gaps, retain three-failure six-recovery thresholds',()=>{
 const {TEN_STEP,TEN_MAX_AGE,probeSummary}=require('./reserve-failover-control.cjs');
 const start=1800000000000;
 const old=observation(null,{at:start,main:'down',reserveReady:true},5);
 const diag=probeSummary({first:{live:{code:'timeout'},checkout:{code:'arbitrary secret text'}}});
 assert.equal(diag.first.checkout,'unknown');
 let p=observation(old,{at:start+10*MINUTE,main:'down',reserveReady:true,probeCodes:diag},TEN_STEP);
 assert.equal(p.failures,1);
 p=observation(p,{at:start+20*MINUTE,main:'down',reserveReady:true},TEN_STEP);
 p=observation(p,{at:start+30*MINUTE,main:'down',reserveReady:true},TEN_STEP);
 assert.equal(p.autoTarget,'reserve');
 assert.equal(decision(initial(),p,p.at+TEN_MAX_AGE+1,TEN_STEP).target,'hold');
 for(let i=1;i<=6;i++){p=observation(p,{at:start+(30+i*10)*MINUTE,main:'healthy',reserveReady:true},TEN_STEP);assert.equal(p.autoTarget,i===6?'main':'reserve');}
 p=observation(p,{at:p.at+20*MINUTE,main:'healthy',reserveReady:true},TEN_STEP);
 assert.equal(p.healthy,1);
 assert.throws(()=>observation(p,{at:p.at+10*MINUTE,main:'healthy',reserveReady:true,probeCodes:{first:{live:'secret'},second:null}},TEN_STEP));
});


test('v5 shares owner revision but isolates scheduled data and refuses stale or recovered auto authorization',async()=>{
 const {COMBINED_PROFILE,createRepository}=require('./reserve-failover-control.cjs');
 const rows=new Map();
 const pool={withSessionRetry:async fn=>fn({executeQuery:async(sql,p)=>{
   if(sql.includes('INSERT INTO')){if(rows.has(p.$key))throw Object.assign(Error('duplicate'),{code:400120});rows.set(p.$key,p.$value);return {};}
   if(sql.includes('event_key=$key'))return {resultSets:[{rows:rows.has(p.$key)?[{k:p.$key,v:rows.get(p.$key)}]:[]}]};
   const keys=[...rows.keys()].filter(k=>k>=p.$start&&k<p.$end).sort().reverse().slice(0,1);
   return {resultSets:[{rows:keys.map(k=>({k,v:rows.get(k)}))}]};
 }})};
 const v4=createRepository(pool,{utf8:v=>v},s=>s.rows,{live:true});
 const v5=createRepository(pool,{utf8:v=>v},s=>s.rows,{live:true,sampleProfile:COMBINED_PROFILE});
 let now=base;
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const diag={first:clean,second:null},recoveredDiag={first:{...clean,health:'timeout',checkout:'timeout'},second:clean};
 const ready={catalog:true,form:true,maintenance:true};
 await v4.insertMode({rev:1,mode:'force_main',at:base,actor:'owner'});
 const old=observation(null,{at:now,main:'healthy',reserveReady:true,probeCodes:diag,probeProfile:'serial-v4',readiness:ready},10);
 await v4.insertSample(old);
 assert.equal((await v5.getMode()).rev,1);
 assert.equal(await v5.getSample(),null);
 const c=createController(v5,{now:()=>now,cadenceMinutes:10,verifyManual:async()=>({main:'healthy',reserveReady:true})});
 assert.equal((await c.setMode('auto',1)).reason,'unverified');
 const observe=async(main,recovered=false)=>c.observe({at:now,main,reserveReady:true,durationMs:1000,probeProfile:COMBINED_PROFILE,probeCodes:recovered?recoveredDiag:diag,readiness:ready,recovered});
 await observe('uncertain',true);assert.equal((await c.setMode('auto',1)).reason,'unverified');
 now+=10*MINUTE;await observe('healthy');assert.equal((await c.setMode('auto',1)).reason,'unverified');
 now+=10*MINUTE;await observe('healthy');assert.equal((await c.setMode('auto',1)).changed,true);
 assert.equal((await v4.getMode()).rev,2);assert.deepEqual(await v4.getSample(),old);
 assert.equal((await v5.getSample()).probeProfile,COMBINED_PROFILE);
 await assert.rejects(v5.cleanup());
});

test('v6 requires two contiguous confirmed down slots, six healthy recovery slots, and never enables auto from initial state',async()=>{
 const {WARM_PROFILE,WARM_STEP,WARM_MAX_AGE}=require('./reserve-failover-control.cjs');
 const f=model(),c=createController(f.repo,{now:()=>f.now,cadenceMinutes:WARM_STEP,verifyManual:async()=>({main:'healthy',reserveReady:true})});
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const failed={live:'timeout',health:'timeout',checkout:'timeout',reserve:'form_available'};
 const ready={catalog:true,form:true,maintenance:true};
 function input(main,patch={}){
  return {at:f.now,main,reserveReady:true,durationMs:1200,probeProfile:WARM_PROFILE,readiness:ready,
   probeCodes:main==='healthy'?{first:clean,second:null}:{first:failed,second:main==='down'?failed:clean},
   warmFallback:main!=='healthy',...(main==='down'?{outageClass:'main_unreachable'}:{}),...patch};
 }
 async function step(main,patch){const s=await c.observe(input(main,patch));f.now+=3*MINUTE;return s;}
 await assert.rejects(c.observe(input('down',{outageClass:undefined})));
 await assert.rejects(c.observe(input('down',{probeCodes:{first:failed,second:null}})));
 await assert.rejects(c.observe(input('healthy',{warmFallback:true})));
 assert.equal((await step('down')).failures,1);
 assert.equal((await step('down')).target,'main'); // initial revision cannot route to reserve
 await c.setMode('force_main',0);
 for(let i=0;i<6;i++)await step('healthy');
 assert.equal((await c.setMode('auto',1)).changed,true);
 assert.equal((await step('down')).target,'main');
 assert.equal((await step('uncertain')).failures,0);
 assert.equal((await step('down')).failures,1);
 f.now+=3*MINUTE;
 assert.equal((await step('down')).failures,1); // missed slot
 assert.equal((await step('down')).target,'reserve');
 assert.equal((await c.status()).target,'reserve');
 const last=await f.repo.getSample();
 assert.equal(decision({rev:2,mode:'auto',at:base,actor:'owner'},last,last.at+WARM_MAX_AGE+1,WARM_STEP).target,'hold');
 assert.equal((await step('down',{reserveReady:false,readiness:{...ready,catalog:false}})).target,'hold');
 for(let i=0;i<6;i++)assert.equal((await step('healthy')).target,i===5?'main':'reserve');
 await c.setMode('force_main',2);
 await step('down');assert.equal((await step('down')).target,'main');
 assert.equal((await c.setMode('auto',3)).reason,'unverified');
});

test('v6 sample keys are isolated from v5 and legacy owner revisions',async()=>{
 const {createRepository,WARM_PROFILE,COMBINED_PROFILE}=require('./reserve-failover-control.cjs');
 const rows=new Map();
 const pool={withSessionRetry:async fn=>fn({executeQuery:async(sql,p)=>{
  if(sql.includes('INSERT INTO')){rows.set(p.$key,p.$value);return {};}
  const keys=[...rows.keys()].filter(k=>k>=p.$start&&k<p.$end).sort().reverse().slice(0,1);
  return {resultSets:[{rows:keys.map(k=>({k,v:rows.get(k)}))}]};
 }})};
 const v5=createRepository(pool,{utf8:v=>v},s=>s.rows,{live:true,sampleProfile:COMBINED_PROFILE});
 const v6=createRepository(pool,{utf8:v=>v},s=>s.rows,{live:true,sampleProfile:WARM_PROFILE});
 await v5.insertMode({rev:8,mode:'force_main',at:base,actor:'owner'});
 const ready={catalog:true,form:true,maintenance:true},probeCodes={first:{live:'ok',health:'ok',checkout:'ok',reserve:'form_available'},second:null};
 const s5=observation(null,{at:base,main:'healthy',reserveReady:true,durationMs:1000,probeProfile:COMBINED_PROFILE,probeCodes,readiness:ready,recovered:false},10);
 const s6=observation(null,{at:base,main:'healthy',reserveReady:true,durationMs:1000,probeProfile:WARM_PROFILE,probeCodes,readiness:ready,warmFallback:false},3);
 await v5.insertSample(s5);assert.equal(await v6.getSample(),null);
 await assert.rejects(v6.insertSample(s5));await v6.insertSample(s6);
 assert.deepEqual(await v5.getSample(),s5);assert.deepEqual(await v6.getSample(),s6);assert.equal((await v6.getMode()).rev,8);
});
