'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createHandler,timerEvent,oldSampleKeys,publicStatus,chosen,requiresRequestProbe,createRequestProbe,PAYLOAD,ECONOMY_PAYLOAD,TEN_PAYLOAD,SERIAL_PAYLOAD,SERIAL_PROFILE}=require('./reserve-auto-router.cjs');
const {qrPath,MAIN,PAY}=require('./reserve-manual-router.cjs');
const {MINUTE,MAX_AGE,ECONOMY_STEP,ECONOMY_MAX_AGE}=require('./reserve-failover-control.cjs');
const fs=require('node:fs'),vm=require('node:vm');
const t=1800000000000,trigger='abcdefghijklmnopqrst';
const event=(at=t,id=trigger,payload=ECONOMY_PAYLOAD)=>({messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(at).toISOString()},details:{trigger_id:id,payload}}]});
test('timer validates exact IAM trigger, freshness, payload and rejects HTTP envelope',()=>{
 a.equal(timerEvent(event(t,trigger,PAYLOAD),{trigger},t),t);
 const c={trigger,payload:ECONOMY_PAYLOAD,cadenceMinutes:5};
 a.equal(timerEvent(event(),c,t),t);
 a.throws(()=>timerEvent(event(t+MINUTE),c,t+MINUTE));
 a.throws(()=>timerEvent(event(t,trigger,PAYLOAD),c,t));
 a.throws(()=>timerEvent(event(t,'zzzzzzzzzzzzzzzzzzzz'),c,t));
 a.throws(()=>timerEvent(event(t-76000),c,t));
 a.throws(()=>timerEvent({...event(),httpMethod:'POST'},c,t));
 const e=event();e.messages[0].details.payload='other';a.throws(()=>timerEvent(e,c,t));
});
test('retention cannot delete any non-sample or recent key',()=>{
 const p='control:reserve:v1:sample:';
 a.deepEqual(oldSampleKeys([{k:p+'000000000001'}],2),[p+'000000000001']);
 for(const k of [p+'000000000002','control:reserve:v1:mode:000000000001','order:1','test:control:reserve:sample:000000000001'])a.throws(()=>oldSampleKeys([{k}],2));
});
test('public decision is no-store, exact CORS, fresh only and no state disclosure',()=>{
 const e={headers:{Origin:'https://hvostmarket-qr.deploya.online'}};
 const s=publicStatus({telemetryFresh:true,target:'reserve',revision:7},e);
 a.equal(s.statusCode,200);a.deepEqual(JSON.parse(s.body),{ok:true,target:'reserve'});
 a.equal(s.headers['Access-Control-Allow-Origin'],e.headers.Origin);a.match(s.headers['Cache-Control'],/no-store/);
 a.equal(publicStatus({telemetryFresh:false,target:'reserve'},e).statusCode,503);
 a.equal(publicStatus({telemetryFresh:true,target:'main'},{headers:{origin:'https://evil.example'}}).headers['Access-Control-Allow-Origin'],undefined);
});
test('redirect retains exact encoded point and item, hold never redirects',()=>{
 const checked=qrPath({httpMethod:'GET',path:'/q/p/sir-barsik/legkoe-melkoe',queryStringParameters:{}});
 a.equal(chosen(checked,'main').headers.Location,MAIN+'/p/sir-barsik/legkoe-melkoe');
 a.equal(chosen(checked,'reserve').headers.Location,PAY+'/p/sir-barsik/legkoe-melkoe');
 a.equal(chosen(checked,'hold').statusCode,503);
 a.equal(chosen(checked,'hold').headers.Location,undefined);
});
test('candidate refuses all invocations without explicit deployment configuration',async()=>{
 const h=createHandler({env:{},open:async()=>a.fail('no cloud access')});
 a.equal((await h(event())).statusCode,503);
});
async function qrConfig(data){
 const context={window:{},AbortSignal,fetch:async(url,opts)=>{a.equal(url,'/api/product-qr-route');a.equal(opts.cache,'no-store');return {ok:true,json:async()=>data};}};
 vm.runInNewContext(fs.readFileSync('public/config.js','utf8'),context);
 return context.window.TAIGA_QR;
}
test('both QR cabinets share one fixed route, switch only on explicit boolean, never use arbitrary origin',async()=>{
 const qr=await qrConfig({independent:true,base:'https://evil.example'});
 a.throws(()=>qr.product('P1','abc'));await qr.load();
 a.equal(qr.product('sir-barsik','корм'),'https://qr.хвостмаркет.рф/q/p/sir-barsik/%D0%BA%D0%BE%D1%80%D0%BC');
 const direct=await qrConfig({independent:false});await direct.load();
 a.equal(direct.isIndependent(),false);
 a.throws(()=>direct.product('P1','abc'),/не активирован/);
 const invalid=await qrConfig({independent:'true'});await a.rejects(invalid.load());a.equal(invalid.isLoaded(),false);
 for(const f of ['public/admin-qr.js','public/taiga-manager.html']){
   const s=fs.readFileSync(f,'utf8');
   a.match(s,/await window\.TAIGA_QR\.load\(\)/);a.match(s,/window\.TAIGA_QR\.product\(pointId, productId\)/);
   a.match(s,/QR_SITE_URL \+ '\/api\/sample-qr\/scan\?point='/);
 }
 a.match(fs.readFileSync('public/taiga-manager.html','utf8'),/QR_SITE_URL \+ '\/purchase-guide\.html\?ref='/);
 a.match(fs.readFileSync('server/server.js','utf8'),/process\.env\.HVOSTMARKET_INDEPENDENT_PRODUCT_QR === '1'/);
});


const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const env={RESERVE_AUTO_ROUTER:'1',RESERVE_AUTO_TRIGGER_ID:trigger,RESERVE_AUTO_CADENCE_MINUTES:'5',RESERVE_AUTO_SOURCE_SHA:'b'.repeat(40),RESERVE_MANUAL_ROUTER:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'a'.repeat(20)+'/etn61avdo771bma82st2',RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,RESERVE_MANUAL_SECRET:'a'.repeat(64),EMERGENCY_MAX_BOT_TOKEN:'test-token',EMERGENCY_MAX_CHAT_ID:'-701',EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
const qrEvent={httpMethod:'GET',path:'/q/p/P1/item',queryStringParameters:{}};
function fixture(){
 let now=t,mode={rev:0,mode:'auto',at:0,actor:'initial'},sample=null,main='healthy',ready=true,prunes=0,probes=0,opens=0;
 const resource={repo:{getMode:async()=>mode,getSample:async()=>sample,insertSample:async v=>{if(sample&&v.slot<=sample.slot)return false;sample=v;return true;},insertMode:async v=>{if(v.rev!==mode.rev+1)return false;mode=v;return true;}},prune:async()=>{prunes++;}};
 const handler=createHandler({env,clock:()=>now,open:async()=>{opens++;return resource;},verifyMain:async()=>true,inspect:async(_r,_c,at)=>{probes++;return {at,main,reserveReady:ready};}});
 return {handler,resource,step:async(m,r=true)=>{main=m;ready=r;now+=ECONOMY_STEP*MINUTE;return handler(event(now));},setNow:n=>{now=n;},setMode:m=>{mode={rev:mode.rev+1,mode:m,at:now,actor:'owner'};},now:()=>now,probes:()=>probes,prunes:()=>prunes,opens:()=>opens};
}
test('candidate end to end: three failures, six recovery samples, duplicate guard, no timer on HTTP',async()=>{
 const f=fixture(),h=f.handler;
 await f.step('healthy');a.equal((await h(qrEvent)).headers.Location,MAIN+'/p/P1/item');
 for(let i=0;i<2;i++){a.equal((await f.step('down')).statusCode,200);a.equal((await h(qrEvent)).headers.Location,MAIN+'/p/P1/item');}
 a.equal((await f.step('down')).statusCode,200);
 a.equal((await h(qrEvent)).headers.Location,PAY+'/p/P1/item');
 const p=f.probes();const dup=await h(event(f.now()));a.equal(JSON.parse(dup.body).duplicate,true);a.equal(f.probes(),p);
 for(let i=0;i<5;i++){await f.step('healthy');a.equal((await h(qrEvent)).headers.Location,PAY+'/p/P1/item');}
 await f.step('healthy');a.equal((await h(qrEvent)).headers.Location,MAIN+'/p/P1/item');
 a.equal(f.prunes(),10);
 const before=f.opens();a.equal((await h({...qrEvent,httpMethod:'POST',body:JSON.stringify(event(f.now()))})).statusCode,503);a.equal(f.opens(),before);
});
test('manual override survives observations; unavailable reserve holds instead of redirecting',async()=>{
 const f=fixture(),h=f.handler;await f.step('healthy');f.setMode('force_reserve');
 a.equal((await h(qrEvent)).headers.Location,PAY+'/p/P1/item');
 await f.step('healthy',false);a.equal((await h(qrEvent)).statusCode,503);
 f.setNow(f.now()+ECONOMY_MAX_AGE+1);a.equal((await h(qrEvent)).statusCode,503);
 const r=await h({httpMethod:'GET',path:'/q/status',headers:{Origin:'https://hvostmarket-qr.deploya.online'},queryStringParameters:{}});
 a.equal(r.statusCode,503);a.deepEqual(JSON.parse(r.body),{ok:false,target:'hold'});
 f.setMode('force_main');a.equal((await h(qrEvent)).headers.Location,MAIN+'/p/P1/item');
});
test('state storage failure never guesses that reserve is healthy',async()=>{
 for(const yes of [true,false]){
   const h=createHandler({env,clock:()=>t,open:async()=>{throw Error('offline');},verifyMain:async()=>yes});
   const r=await h(qrEvent);a.equal(r.statusCode,yes?302:503);
   if(yes)a.equal(r.headers.Location,MAIN+'/p/P1/item');else a.equal(r.headers.Location,undefined);
 }
});
test('standalone status cannot be used for writes or arbitrary query destinations',async()=>{
 const f=fixture(),h=f.handler;await f.step('healthy');
 const req={httpMethod:'GET',path:'/q/status',headers:{Origin:'https://hvostmarket-qr.deploya.online'},queryStringParameters:{}};
 a.deepEqual(JSON.parse((await h(req)).body),{ok:true,target:'main'});
 const n=f.opens();
 a.equal((await h({...req,httpMethod:'POST'})).statusCode,400);
 a.equal((await h({...req,queryStringParameters:{url:'https://evil.example'}})).statusCode,400);
 a.equal(f.opens(),n);
});

test('live handler rejects old minute payload and off-grid cycles before opening storage',async()=>{
 const h=createHandler({env,clock:()=>t,open:async()=>a.fail('unexpected storage')});
 a.equal((await h(event(t,trigger,PAYLOAD))).statusCode,503);
 const h2=createHandler({env,clock:()=>t+MINUTE,open:async()=>a.fail('unexpected storage')});
 a.equal((await h2(event(t+MINUTE))).statusCode,503);
});


test('ten-minute handler rejects old payload/off-grid events and exposes bounded diagnostics only privately',async()=>{
 const tenEnv={...env,RESERVE_AUTO_CADENCE_MINUTES:'10'};
 let now=t,sample=null,opens=0;
 const diagnostics={first:{live:'ok',health:'timeout',checkout:'ok',reserve:'form_available'},second:null};
 const repo={getMode:async()=>({rev:0,mode:'auto',at:0,actor:'initial'}),getSample:async()=>sample,insertSample:async s=>{sample=s;return true;}};
 const h=createHandler({env:tenEnv,clock:()=>now,open:async()=>{opens++;return {repo};},inspect:async(_r,_c,at,opts)=>{a.equal(opts.includeProbeCodes,true);return {at,main:'uncertain',reserveReady:true,probeCodes:diagnostics};}});
 a.equal((await h(event(t,trigger,ECONOMY_PAYLOAD))).statusCode,503);
 now=t+5*MINUTE;a.equal((await h(event(now,trigger,TEN_PAYLOAD))).statusCode,503);a.equal(opens,0);
 now=t+10*MINUTE;
 a.equal((await h(event(now,trigger,TEN_PAYLOAD))).statusCode,200);
 const status=JSON.parse((await h({action:'reserve-auto-status'})).body).status;
 a.equal(status.cadenceMinutes,10);a.deepEqual(status.probeCodes,diagnostics);
 const pub=await h({httpMethod:'GET',path:'/q/status',headers:{Origin:'https://hvostmarket-qr.deploya.online'},queryStringParameters:{}});
 a.deepEqual(JSON.parse(pub.body),{ok:true,target:'main'});
});


test('serial candidate stores exact readiness flags, distinguishes prior ten-minute payload and exposes only private diagnostics',async()=>{
 const env4={...env,RESERVE_AUTO_CADENCE_MINUTES:'10',RESERVE_AUTO_PROBE_PROFILE:SERIAL_PROFILE};
 let sample=null;const diagnostics={first:{live:'ok',health:'ok',checkout:'ok',reserve:'form_available'},second:null};
 const readiness={form:true,catalog:false,maintenance:true};
 const repo={getMode:async()=>({rev:0,mode:'auto',at:0,actor:'initial'}),getSample:async()=>sample,insertSample:async s=>{sample=s;return true;}};
 const h=createHandler({env:env4,clock:()=>t,open:async()=>({repo}),inspect:async(_r,_c,at,opts)=>{
  a.equal(opts.serialReads,true);a.equal(opts.includeDiagnostics,true);return {at,main:'healthy',reserveReady:false,probeCodes:diagnostics,readiness};
 }});
 a.equal((await h(event(t,trigger,TEN_PAYLOAD))).statusCode,503);
 a.equal((await h(event(t,trigger,SERIAL_PAYLOAD))).statusCode,200);
 const status=JSON.parse((await h({action:'reserve-auto-status'})).body).status;
 a.equal(status.probeProfile,SERIAL_PROFILE);a.equal(status.sampleProfile,SERIAL_PROFILE);
 a.deepEqual(status.readiness,readiness);a.equal(status.reserveReady,false);
 const pub=await h({httpMethod:'GET',path:'/q/status',headers:{Origin:'https://hvostmarket-qr.deploya.online'},queryStringParameters:{}});
 a.deepEqual(JSON.parse(pub.body),{ok:true,target:'main'});
});

const requestEnv={...env,RESERVE_AUTO_CADENCE_MINUTES:'10',RESERVE_AUTO_PROBE_PROFILE:SERIAL_PROFILE,RESERVE_AUTO_REQUEST_PROBE:'1'};
function requestFixture({options=requestEnv,age=120000,checkout=false,result={main:'down',reserveReady:true}}={}){
 let now=t+age,mode={rev:1,mode:'auto',at:t,actor:'owner'},sample={at:t,slot:Math.floor(t/MINUTE),main:'healthy',reserveReady:true,autoTarget:'main',failures:0,healthy:6,cadenceMinutes:10};
 let checks=0,scans=0,reads=0,writeAttempts=0,failRead=false;
 const repo={getMode:async()=>{reads++;if(failRead)throw Error('state lost');return mode;},getSample:async()=>sample,insertSample:async()=>{writeAttempts++;throw Error('write');},insertMode:async()=>{writeAttempts++;throw Error('write');}};
 const h=createHandler({env:options,clock:()=>now,open:async()=>({repo}),verifyMain:async()=>{checks++;return typeof checkout==='function'?checkout():checkout;},inspect:async(_r,_c,at,opts)=>{scans++;a.equal(opts.serialReads,true);return {at,...(typeof result==='function'?await result():result)};}});
 return {h,advance:n=>{now+=n;},mode:m=>{mode={rev:mode.rev+1,mode:m,at:now,actor:'owner'};},loseState:()=>{failRead=true;},counts:()=>({checks,scans,reads,writeAttempts})};
}
test('request probe disabled by default and requires exact serial profile and explicit owner auto mode',async()=>{
 const off=requestFixture({options:{...requestEnv,RESERVE_AUTO_REQUEST_PROBE:undefined}});
 a.equal((await off.h(qrEvent)).headers.Location,MAIN+'/p/P1/item');a.equal(off.counts().checks,0);
 const wrong=requestFixture({options:{...requestEnv,RESERVE_AUTO_PROBE_PROFILE:undefined}});
 a.equal((await wrong.h(qrEvent)).statusCode,503);a.equal(wrong.counts().checks,0);
 a.equal(requiresRequestProbe({mode:'auto',revision:0,target:'main'},t),false);
 const recent=requestFixture({age:10000});
 a.equal((await recent.h(qrEvent)).headers.Location,MAIN+'/p/P1/item');a.equal(recent.counts().checks,0);
});
test('request path verifies healthy checkout without deep scan, shares a short per-instance cache and never writes',async()=>{
 const f=requestFixture({checkout:true});
 const [one,two]=await Promise.all([f.h(qrEvent),f.h({...qrEvent,path:'/q/p/P2/item2'})]);
 a.equal(one.headers.Location,MAIN+'/p/P1/item');a.equal(two.headers.Location,MAIN+'/p/P2/item2');
 a.equal(f.counts().checks,1);a.equal(f.counts().scans,0);a.equal(f.counts().writeAttempts,0);
 f.advance(30001);a.equal((await f.h(qrEvent)).headers.Location,MAIN+'/p/P1/item');a.equal(f.counts().checks,2);
});
test('request path redirects only after strict confirmed down and ready reserve; uncertainty or missing readiness holds',async()=>{
 for(const [result,target] of [[{main:'down',reserveReady:true},PAY+'/p/P1/item'],[{main:'uncertain',reserveReady:true},null],[{main:'down',reserveReady:false},null],[{main:'healthy',reserveReady:false},MAIN+'/p/P1/item']]){
   const f=requestFixture({result});const response=await f.h(qrEvent);
   a.equal(response.statusCode,target?302:503);a.equal(response.headers.Location,target??undefined);
   a.equal(f.counts().checks,1);a.equal(f.counts().scans,1);a.equal(f.counts().writeAttempts,0);
 }
});
test('owner revision change or state loss during probe cannot be overridden by cached reserve evidence',async()=>{
 let enter,release;const started=new Promise(r=>{enter=r;}),gate=new Promise(r=>{release=r;});
 const f=requestFixture({result:async()=>{enter();await gate;return {main:'down',reserveReady:true};}});
 const pending=f.h(qrEvent);await started;f.mode('force_main');release();
 a.equal((await pending).headers.Location,MAIN+'/p/P1/item');
 a.equal((await f.h(qrEvent)).headers.Location,MAIN+'/p/P1/item');a.equal(f.counts().checks,1);a.equal(f.counts().writeAttempts,0);
 let g;g=requestFixture({result:async()=>{g.loseState();return {main:'down',reserveReady:true};}});
 a.equal((await g.h(qrEvent)).statusCode,503);a.equal(g.counts().checks,1);
});
test('request status only gives a routing instruction; legacy browser uses fixed gateway for valid new-entry QR only',async()=>{
 const f=requestFixture();const status=await f.h({httpMethod:'GET',path:'/q/status',headers:{Origin:'https://hvostmarket-qr.deploya.online'},queryStringParameters:{}});
 a.equal(status.statusCode,200);a.deepEqual(JSON.parse(status.body),{ok:true,target:'check'});a.equal(f.counts().checks,0);
 const browser=require('../deploya/qr-gateway/router.js');
 const fetchImpl=async(url)=>{a.equal(url,browser.GATEWAY+'/q/status');return {ok:true,headers:new Headers({'content-type':'application/json'}),json:async()=>({ok:true,target:'check'})};};
 const elements=new Map();let visited;
 const win={location:{href:'https://hvostmarket-qr.deploya.online/p/P1/item',replace:u=>{visited=u;}},document:{getElementById:id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id);}},fetch:fetchImpl};
 await browser.run(win);a.equal(visited,browser.GATEWAY+'/q/p/P1/item');
 win.location.href='https://hvostmarket-qr.deploya.online/?payment_return=1';await browser.run(win);a.equal(visited,browser.MAIN+'/?payment_return=1');
 a.equal(f.counts().writeAttempts,0);
});
test('bounded wait cannot release the actual in-flight probe or cache a late result',async()=>{
 let now=t,release,entered,checks=0,scans=0;
 const ready=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
 const p=createRequestProbe({clock:()=>now,waitMs:15,verifyMain:async()=>{checks++;return false;},inspect:async(_r,_c,at)=>{scans++;entered();await gate;return {at,main:'down',reserveReady:true};}});
 const status={revision:1,sampleAt:t};
 const one=p(status,{},{});await ready;
 now+=20;a.equal(await one,'hold');
 a.equal(await p({...status,revision:2},{},{}),'hold');a.equal(checks,1);
 release();await new Promise(r=>setImmediate(r));
 now+=1;
 // A late successful reserve response must not be used by a later request.
 a.equal(await p(status,{},{}),'reserve');a.equal(checks,2);a.equal(scans,2);
});


test('combined v5 keeps recovered timeout uncertain, stores isolated profile and rejects legacy timer',async()=>{
 const {COMBINED_PROFILE,COMBINED_PAYLOAD}=require('./reserve-auto-router.cjs');
 const env5={...env,RESERVE_AUTO_CADENCE_MINUTES:'10',RESERVE_AUTO_PROBE_PROFILE:COMBINED_PROFILE};
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const recovered={first:{...clean,health:'timeout',checkout:'timeout'},second:clean};
 const ready={form:true,catalog:true,maintenance:true};
 let now=t,sample=null,opens=0;
 const repo={getMode:async()=>({rev:8,mode:'force_main',at:0,actor:'owner'}),getSample:async()=>sample,insertSample:async s=>{sample=s;return true;}};
 const handler=createHandler({env:env5,clock:()=>now,open:async opts=>{a.equal(opts.profile,COMBINED_PROFILE);opens++;return {repo};},
  inspect:async(_r,_c,at,opts)=>{a.equal(opts.combinedReads,true);a.equal(opts.serialReads,false);a.equal(opts.includeDiagnostics,true);
    return {at,main:'uncertain',reserveReady:true,readiness:ready,probeCodes:recovered,recovered:true};}});
 a.equal((await handler(event(t,trigger,SERIAL_PAYLOAD))).statusCode,503);a.equal(opens,0);
 a.equal((await handler(event(t,trigger,COMBINED_PAYLOAD))).statusCode,200);
 const s=JSON.parse((await handler({action:'reserve-auto-status'})).body).status;
 a.equal(s.probeProfile,COMBINED_PROFILE);a.equal(s.sampleProfile,COMBINED_PROFILE);
 a.equal(s.sourceSha,env5.RESERVE_AUTO_SOURCE_SHA);
 a.equal(s.main,'uncertain');a.equal(s.sampleMain,'uncertain');a.equal(s.recovered,true);
 a.equal(s.healthy,0);a.equal(s.failures,0);a.equal(s.target,'main');a.equal(s.sampleReserveReady,true);
 a.deepEqual(JSON.parse((await handler({httpMethod:'GET',path:'/q/status',queryStringParameters:{}})).body),{ok:true,target:'main'});
 const prefix='control:reserve:v5:sample:';
 a.deepEqual(oldSampleKeys([{k:prefix+'000000000001'}],2,prefix),[prefix+'000000000001']);
 a.throws(()=>oldSampleKeys([{k:'control:reserve:v1:sample:000000000001'}],2,prefix));
 const disabled=createHandler({env:{...env5,RESERVE_AUTO_REQUEST_PROBE:'1'},open:async()=>a.fail('request probe not approved for v5')});
 a.equal((await disabled(event(t,trigger,COMBINED_PAYLOAD))).statusCode,503);
});

test('v6 full routing candidate requires exact three-minute profile and two independent confirmed outage observations',async()=>{
 const {WARM_PROFILE,WARM_PAYLOAD}=require('./reserve-auto-router.cjs');
 const warmEnv={...env,RESERVE_AUTO_CADENCE_MINUTES:'3',RESERVE_AUTO_PROBE_PROFILE:WARM_PROFILE};
 let now=t,mode={rev:8,mode:'force_main',at:t,actor:'owner'},sample=null,main='healthy',ready=true,probes=0,opens=0;
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const failed={live:'timeout',health:'timeout',checkout:'timeout',reserve:'form_available'};
 const repo={getMode:async()=>mode,getSample:async()=>sample,insertSample:async s=>{sample=s;return true;}};
 const handler=createHandler({env:warmEnv,clock:()=>now,open:async opts=>{a.equal(opts.profile,WARM_PROFILE);opens++;return {repo};},
  inspect:async(_r,_c,at,opts)=>{probes++;a.equal(opts.warmReads,true);a.equal(opts.combinedReads,false);a.equal(opts.includeDiagnostics,true);
    return {at,main,reserveReady:ready,probeCodes:main==='healthy'?{first:clean,second:null}:{first:failed,second:failed},
      readiness:{form:true,catalog:ready,maintenance:true},warmFallback:main!=='healthy',...(main==='down'?{outageClass:'main_unreachable'}:{})};}});
 a.equal((await handler(event(t))).statusCode,503);
 a.equal((await handler(event(t+MINUTE,trigger,WARM_PAYLOAD))).statusCode,503);a.equal(opens,0);
 async function step(m,r=true){main=m;ready=r;now+=3*MINUTE;const reply=await handler(event(now,trigger,WARM_PAYLOAD));a.equal(reply.statusCode,200);return JSON.parse(reply.body).status;}
 await step('healthy');await step('healthy');mode={rev:9,mode:'auto',at:now,actor:'owner'};
 a.equal((await step('down')).target,'main');a.equal((await step('down')).target,'reserve');
 a.equal((await handler(qrEvent)).headers.Location,PAY+'/p/P1/item');
 const p=probes;a.equal(JSON.parse((await handler(event(now,trigger,WARM_PAYLOAD))).body).duplicate,true);a.equal(probes,p);
 a.equal((await step('down',false)).target,'hold');a.equal((await handler(qrEvent)).statusCode,503);
 for(let i=0;i<6;i++)a.equal((await step('healthy')).target,i===5?'main':'reserve');
 const status=JSON.parse((await handler({action:'reserve-auto-status'})).body).status;
 a.equal(status.probeProfile,WARM_PROFILE);a.equal(status.sourceSha,warmEnv.RESERVE_AUTO_SOURCE_SHA);a.equal(status.sampleProfile,WARM_PROFILE);
 a.deepEqual(JSON.parse((await handler({httpMethod:'GET',path:'/q/status',queryStringParameters:{}})).body),{ok:true,target:'main'});
 const prefix='control:reserve:v6:sample:';
 a.deepEqual(oldSampleKeys([{k:prefix+'000000000001'}],2,prefix),[prefix+'000000000001']);
 a.throws(()=>oldSampleKeys([{k:'control:reserve:v5:sample:000000000001'}],2,prefix));
 for(const patch of [{RESERVE_AUTO_PROBE_PROFILE:undefined},{RESERVE_AUTO_CADENCE_MINUTES:'10'},{RESERVE_AUTO_REQUEST_PROBE:'1'}]){
  const h=createHandler({env:{...warmEnv,...patch},clock:()=>now,open:async()=>a.fail('invalid profile cannot open storage')});
  a.equal((await h(event(now,trigger,WARM_PAYLOAD))).statusCode,503);
 }
});

test('v6 maintenance evidence retries only transient reads and requires a complete exact fresh pair',async()=>{
 const {readMaintenance,maintenanceCode}=require('./reserve-auto-router.cjs');
 const shape=Object.fromEntries(['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'].map(k=>[k,true]));
 const h={v:2,release:'live-integrated-timer-r2',triggerId:'a1siua5oijdgjfj32gga',stage:'done',ok:true,complete:true,at:t-1000};
 const trace={v:2,release:h.release,stage:'done',at:h.at,shape};
 a.equal(maintenanceCode(h,trace,t),'ready');
 a.equal(maintenanceCode(h,{...trace,stage:'received',at:t},t),'in_progress');
 a.equal(maintenanceCode(h,{...trace,at:t},t),'pair_transition');
 a.equal(maintenanceCode(h,{...trace,stage:'outbox_failed',at:t},t),'outbox_failed');
 a.equal(maintenanceCode(h,trace,t+420001),'stale');
 a.equal(maintenanceCode(h,{...trace,shape:{...shape,trigger:false}},t),'invalid');
 let reads=0,waits=0;
 const r=await readMaintenance({maintenance:async()=>++reads===1?{heartbeat:h,trace:{...trace,stage:'received',at:t}}:{heartbeat:h,trace}},{clock:()=>t,retry:true,sleep:async ms=>{a.equal(ms,350);waits++;}});
 a.deepEqual(r,{first:'in_progress',final:'ready',retried:true,ready:true});a.equal(reads,2);a.equal(waits,1);
 reads=0;
 const failed=await readMaintenance({maintenance:async()=>{reads++;return {heartbeat:h,trace:{...trace,stage:'poll_failed'}};}},{clock:()=>t,retry:true,sleep:async()=>a.fail('known failure must not be retried')});
 a.deepEqual(failed,{first:'poll_failed',final:'poll_failed',retried:false,ready:false});a.equal(reads,1);
 const broken=await readMaintenance({maintenance:async()=>{throw Error('storage error');}},{clock:()=>t,retry:true,sleep:async()=>{}});
 a.deepEqual(broken,{first:'read_error',final:'read_error',retried:true,ready:false});
 const previousFailure=await readMaintenance({maintenance:async()=>({heartbeat:{...h,stage:'outbox_failed',ok:false},trace:{...trace,stage:'received',at:t}})},{clock:()=>t,retry:true,sleep:async()=>a.fail('known failure')});
 a.equal(previousFailure.ready,false);a.equal(previousFailure.retried,false);
});


test('customer emergency commands use the cloud only when explicitly enabled; no main probes or owner writes',async()=>{
 const {ROUTE}=require('./reserve-failover-max.cjs');
 const u={update_type:'message_created',message:{timestamp:t,sender:{user_id:800,is_bot:false},recipient:{chat_id:-801,chat_type:'dialog',user_id:703},body:{mid:'customer-help-test',text:'/reserve_pay'}}};
 const e={httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':env.RESERVE_MANUAL_SECRET},body:JSON.stringify(u)};
 let opens=0,claims=0,sends=0,ownerCalls=0;
 const options={clock:()=>t,open:async()=>{opens++;return {claimHelp:async()=>{claims++;return true;},repo:{getMode:async()=>({rev:0,mode:'auto',at:0,actor:'initial'}),getSample:async()=>null,insertMode:async()=>a.fail('mode write')}};},
   verifyMain:async()=>a.fail('main probe'),verifyManual:async()=>a.fail('manual probe'),
   transportFactory:()=>({verify:async()=>{ownerCalls++;return false;},deliver:async()=>a.fail('owner send')}),
   helpTransportFactory:()=>async(_action,text)=>{sends++;a.doesNotMatch(text,/https:\/\//);return true;}};
 const disabled=createHandler({...options,env});
 a.deepEqual(JSON.parse((await disabled(e)).body),{ok:true,ignored:true});
 a.equal(opens,0);
 const enabled=createHandler({...options,env:{...env,RESERVE_MAX_CUSTOMER_HELP:'1'}});
 a.equal((await enabled({...e,headers:{}})).statusCode,401);
 a.equal(opens,0);
 a.deepEqual(JSON.parse((await enabled(e)).body),{ok:true,replied:true});
 a.equal(opens,1);a.equal(claims,1);a.equal(sends,1);a.equal(ownerCalls,0);
});


test('opt-in private notices follow committed v6 automatic route changes, not mixed evidence, duplicates or manual overrides',async()=>{
 const {WARM_PROFILE,WARM_PAYLOAD}=require('./reserve-auto-router.cjs');
 const warmEnv={...env,RESERVE_AUTO_CADENCE_MINUTES:'3',RESERVE_AUTO_PROBE_PROFILE:WARM_PROFILE,RESERVE_MAX_CUSTOMER_HELP:'1',RESERVE_AUTO_ROUTE_NOTICES:'1'};
 let now=t,mode={rev:9,mode:'auto',at:t,actor:'owner'},sample=null,main='healthy',messages=[];
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const partial={...clean,health:'database_or_storage'};
 const failed={...partial,checkout:'db_read_error'};
 const repo={getMode:async()=>mode,getSample:async()=>sample,insertSample:async s=>{if(sample&&s.slot<=sample.slot)return false;sample=s;return true;}};
 const handler=createHandler({env:warmEnv,clock:()=>now,open:async()=>({repo}),
   transportFactory:()=>({deliver:async body=>{messages.push(body.text);return messages.length===1;}}),
   inspect:async(_r,_c,at)=>({at,main,reserveReady:true,
     probeCodes:{first:main==='healthy'?clean:main==='uncertain'?partial:failed,second:main==='down'?failed:null},
     readiness:{form:true,catalog:true,maintenance:true},warmFallback:main!=='healthy',...(main==='down'?{outageClass:'main_storage_failure'}:{})})});
 async function step(m){main=m;now+=3*MINUTE;const r=await handler(event(now,trigger,WARM_PAYLOAD));a.equal(r.statusCode,200);return JSON.parse(r.body);}
 await step('healthy');
 for(let i=0;i<3;i++)a.equal((await step('uncertain')).status.target,'main');
 a.equal(messages.length,0);
 a.equal((await step('down')).status.target,'main');
 const switched=await step('down');a.equal(switched.status.target,'reserve');a.equal(switched.notice,'delivered');
 a.match(messages[0],/переключился на резервную/);
 a.equal(JSON.parse((await handler(event(now,trigger,WARM_PAYLOAD))).body).duplicate,true);
 a.equal(messages.length,1);
 for(let i=0;i<5;i++)a.equal((await step('healthy')).status.target,'reserve');
 const recovered=await step('healthy');a.equal(recovered.status.target,'main');a.equal(recovered.notice,'unconfirmed');
 a.match(messages[1],/вернул покупателей/);
 await step('healthy');a.equal(messages.length,2);
 mode={rev:10,mode:'force_main',at:now,actor:'owner'};
 await step('down');await step('down');a.equal(messages.length,2);
});
test('notice status is IAM-private and opt-in config requires existing customer help and warm v6',async()=>{
 const {WARM_PROFILE,config}=require('./reserve-auto-router.cjs');
 const warm={...env,RESERVE_AUTO_CADENCE_MINUTES:'3',RESERVE_AUTO_PROBE_PROFILE:WARM_PROFILE,RESERVE_MAX_CUSTOMER_HELP:'1'};
 a.equal(config(warm).routeNotices,false);
 a.throws(()=>config({...env,RESERVE_AUTO_ROUTE_NOTICES:'1'}));
 a.throws(()=>config({...warm,RESERVE_MAX_CUSTOMER_HELP:undefined,RESERVE_AUTO_ROUTE_NOTICES:'1'}));
 const handler=createHandler({env:{...warm,RESERVE_AUTO_ROUTE_NOTICES:'1'},clock:()=>t,open:async()=>a.fail('status must not read DB'),transportFactory:()=>a.fail('status must not call MAX')});
 const r=JSON.parse((await handler({action:'reserve-route-notice-status'})).body);
 a.deepEqual(r,{ok:true,routeNoticesEnabled:true,customerHelpEnabled:true,sourceSha:warm.RESERVE_AUTO_SOURCE_SHA});
});

test('warm-v6 keeps all health samples but prunes only every fifth cycle',async()=>{
 const {WARM_PROFILE,runObservationCycle,pruneDue}=require('./reserve-auto-router.cjs');
 const first=Math.ceil(t/(15*MINUTE))*15*MINUTE;
 let now=first,sample=null,reads=0,probes=0,writes=0,prunes=0;
 const clean={live:'ok',health:'ok',checkout:'ok',reserve:'form_available'};
 const repo={getMode:async()=>({rev:1,mode:'auto',at:first,actor:'owner'}),getSample:async()=>{reads++;return sample;},insertSample:async s=>{writes++;sample=s;return true;}};
 const resource={repo,prune:async()=>{prunes++;}};
 const opts={clock:()=>now,profile:WARM_PROFILE,cadenceMinutes:3,inspect:async(_r,_c,at)=>{probes++;return {at,main:'healthy',reserveReady:true,probeCodes:{first:clean,second:null},readiness:{form:true,catalog:true,maintenance:true},warmFallback:false};}};
 for(let i=0;i<480;i++){
   now=first+i*3*MINUTE;
   const reply=await runObservationCycle(resource,{},now,{...opts,started:now});
   a.equal(reply.status.telemetryFresh,true);a.equal(reply.status.target,'main');
 }
 a.equal(probes,480);a.equal(writes,480);a.equal(prunes,96);
 const before={reads,probes,writes,prunes};
 a.equal((await runObservationCycle(resource,{},now,{...opts,started:now})).duplicate,true);
 a.deepEqual({reads,probes,writes,prunes},{...before,reads:before.reads+1});
 a.equal(pruneDue(first+3*MINUTE,WARM_PROFILE),false);
 a.equal(pruneDue(first+15*MINUTE,WARM_PROFILE),true);
 a.equal(pruneDue(first+5*MINUTE,undefined),true);
 now+=3*MINUTE;
 await runObservationCycle(resource,{},now,{...opts,started:now,requirePrune:true});
 a.equal(prunes,97);
});
test('retention groups only validated expired live sample keys into one delete',async()=>{
 const {deleteExpiredSamples}=require('./reserve-auto-router.cjs');
 const prefix='control:reserve:v6:sample:',key=n=>prefix+String(n).padStart(12,'0');
 const calls=[],query=async(sql,params)=>calls.push({sql,params});
 await deleteExpiredSamples(query,[],100,prefix);
 a.equal(calls.length,0);
 const rows=[1,2,3,4,5].map(n=>({k:key(n)}));
 await deleteExpiredSamples(query,rows,100,prefix);
 a.equal(calls.length,1);
 a.match(calls[0].sql,/DELETE FROM reserve_events WHERE event_key IN \(\$k0,\$k1,\$k2,\$k3,\$k4\);$/);
 a.deepEqual(Object.values(calls[0].params),rows.map(r=>r.k));
 for(const invalid of [[{k:key(100)}],[{k:'paid:payment-123456'}],[{k:'control:reserve:v1:mode:000000000001'}],[rows[0],rows[0]],Array.from({length:21},(_,i)=>({k:key(i+1)}))]){
   await a.rejects(deleteExpiredSamples(query,invalid,100,prefix));
 }
 await a.rejects(deleteExpiredSamples(query,rows,100,'test:control:reserve:sample:'));
 a.equal(calls.length,1);
});
