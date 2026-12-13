'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createHandler,timerEvent,oldSampleKeys,publicStatus,chosen,PAYLOAD,ECONOMY_PAYLOAD,TEN_PAYLOAD,SERIAL_PAYLOAD,SERIAL_PROFILE}=require('./reserve-auto-router.cjs');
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
 a.equal(direct.product('P1','abc'),'https://хвостмаркет.рф/p/P1/abc');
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
