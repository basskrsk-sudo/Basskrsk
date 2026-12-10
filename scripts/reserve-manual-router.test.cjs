'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {controller,qrPath,redirectTo,createHandler,scanManual,subscriptionInventory,readMaxInventory,acceptance,MAIN,PAY}=require('./reserve-manual-router.cjs');
const {createWebhook,ROUTE}=require('./reserve-failover-max.cjs');
const {CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const base=1800000000000;
const event=(path='/q/p/P1/item',httpMethod='GET',queryStringParameters={})=>({path,httpMethod,queryStringParameters});
test('new QR preserves product and point, fixed origins, no arbitrary redirects',()=>{
 const checked=qrPath(event());
 assert.equal(checked.statusCode,302);
 assert.equal(redirectTo(checked,'auto').headers.Location,MAIN+'/p/P1/item');
 assert.equal(redirectTo(checked,'force_reserve').headers.Location,PAY+'/p/P1/item');
 assert.equal(qrPath(event('/q','GET',{ref:'P1',product:'item'})).headers.Location,PAY+'/p/P1/item');
 for(const e of [event('/q/p/P1/item','POST'),event('/q/p/P1/item','GET',{token:'private'}),event('/q/p/P1/%2Fbad'),event('/q/point/P1'),event('/q/admin')])assert.notEqual(qrPath(e)?.statusCode,302);
 assert.equal(qrPath(event('/p/P1/item')),null);
});
test('browser-added tracking metadata is discarded only for independent QR, in both modes',()=>{
 const track={utm_source:'chatgpt.com',utm_medium:'qr'};
 const qs={ref:'P1',product:'item',...track};
 for(const [e,dest] of [
   [event('/q','GET',track),'/'],
   [event('/q','GET',qs),'/p/P1/item'],
   [event('/q/p/P1/item','HEAD',track),'/p/P1/item'],
   [{...event('/q','GET',qs),multiValueQueryStringParameters:Object.fromEntries(Object.entries(qs).map(([k,v])=>[k,[v]])),rawQueryString:new URLSearchParams(qs).toString()},'/p/P1/item'],
   [{version:'2.0',rawPath:'/q',requestContext:{http:{method:'GET'}},queryStringParameters:qs,rawQueryString:new URLSearchParams(qs).toString()},'/p/P1/item'],
 ]){
   const checked=qrPath(e);
   assert.equal(checked.statusCode,302);
   for(const [mode,origin] of [['force_reserve',PAY],['force_main',MAIN]]){
     const result=redirectTo(checked,mode);
     assert.equal(result.headers.Location,origin+dest);
     assert.match(result.headers['Cache-Control'],/no-store/);
     assert.equal(result.headers['Referrer-Policy'],'no-referrer');
   }
 }
 const {route}=require('./reserve-qr-redirect.cjs');
 assert.equal(route(event('/','GET',track),true).statusCode,503);
 assert.equal(route(event('/p/P1/item','GET',track),true).statusCode,503);
});
test('tracking does not bypass unknown/partial/malformed query, duplicates, method or path guards',()=>{
 const u={utm_source:'chatgpt.com'};
 const bad=[
   event('/q','GET',{...u,token:'private'}),
   event('/q','GET',{...u,ref:'P1'}),
   event('/q','GET',{...u,redirect:'https://example.invalid'}),
   event('/q/p/P1/item','GET',{...u,ref:'P2',product:'other'}),
   event('/q','GET',{utm_source:['x']}),
   event('/q','GET',{utm_source:'x'.repeat(513)}),
   event('/q','GET',{utm_source:'x\nx'}),
   {...event('/q','GET',u),multiValueQueryStringParameters:{utm_source:['chatgpt.com','other']}},
   {...event('/q','GET',u),rawQueryString:'utm_source=chatgpt.com&utm_source=other'},
   {...event('/q','GET',u),rawQueryString:'utm_source=other'},
   {...event('/q','GET',u),rawQueryString:'utm_source=chatgpt.com&token=private'},
   event('/q/p/P1/%2Fbad','GET',u),
   event('/q/admin','GET',u),
   event('/q','POST',u),
 ];
 for(const e of bad)assert.notEqual(qrPath(e)?.statusCode,302,JSON.stringify(e));
});
function fixture(){
 let mode={rev:0,mode:'auto',at:0,actor:'initial'},healthy=true,reserve=true,opens=0;
 const resource={repo:{getMode:async()=>mode,insertMode:async v=>{if(v.rev!==mode.rev+1)return false;mode=v;return true;}}};
 const inspect=async()=>({main:healthy?'healthy':'down',mainHealthy:healthy,reserveReady:reserve,telemetryFresh:true});
 const c=controller(resource,{}, {inspect,now:()=>base});
 return {c,inspect,resource,open:async()=>{opens++;return resource;},opens:()=>opens,setHealthy:v=>healthy=v,setReserve:v=>reserve=v};
}
test('manual persists without timer, checks target, rejects stale revision and auto',async()=>{
 const f=fixture();f.setReserve(false);
 assert.equal((await f.c.setMode('force_reserve',0)).reason,'unverified');
 f.setReserve(true);assert.equal((await f.c.setMode('force_reserve',0)).status.target,'reserve');
 f.setReserve(false);f.setHealthy(false);
 assert.equal((await f.c.status()).target,'reserve');
 assert.equal((await f.c.setMode('force_main',1)).reason,'unverified');
 f.setHealthy(true);
 assert.equal((await f.c.setMode('force_main',0)).reason,'stale');
 assert.equal((await f.c.setMode('force_main',1)).status.target,'main');
 await assert.rejects(f.c.setMode('auto',2));
});
test('HTTP cannot invoke IAM control; unsupported QR and unauthenticated MAX never read YDB',async()=>{
 const f=fixture();
 const env={RESERVE_MANUAL_ROUTER:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'a'.repeat(20)+'/etn61avdo771bma82st2',RESERVE_CATALOG_BUCKET:CATALOG_BUCKET,RESERVE_MANUAL_SECRET:'a'.repeat(64),EMERGENCY_MAX_BOT_TOKEN:'test-token',EMERGENCY_MAX_CHAT_ID:'-701',EMERGENCY_MAX_PRIVATE_USER_ID:'702',EMERGENCY_MAX_PRIVATE_BOT_ID:'703'};
 const h=createHandler({env,open:f.open,openTest:async()=>{throw Error('must not open test resource');},inspect:f.inspect,inventory:async()=>({available:false,changed:false}),clock:()=>base,transportFactory:()=>({verify:async()=>true,deliver:async()=>true})});
 assert.equal((await h(event('/q/p/P1/item','POST'))).statusCode,503);
 assert.equal((await h({...event('/q','POST'),body:JSON.stringify({action:'reserve-manual-set',mode:'force_reserve',revision:0})})).statusCode,503);
 assert.equal((await h({...event('/q','POST'),body:JSON.stringify({action:'reserve-manual-acceptance'})})).statusCode,503);
 assert.equal((await h({...event(ROUTE,'POST'),headers:{},body:'{}'})).statusCode,401);
 assert.equal(f.opens(),0);
 const change=JSON.parse((await h({action:'reserve-manual-set',mode:'force_reserve',revision:0})).body);
 assert.equal(change.result.changed,true);
 assert.equal((await h(event())).headers.Location,PAY+'/p/P1/item');
});
test('manual-only MAX auto explicitly disabled',async()=>{
 let messages=[],writes=0;
 const h=createWebhook({enabled:true,active:true,manualOnly:true,secret:'a'.repeat(64),reviewer:{chatId:'-701',userId:'702',botId:'703'},controller:{setMode:async()=>{writes++;}},verify:async()=>true,deliver:async m=>{messages.push(m);return true;},now:()=>base});
 const update={update_type:'message_created',message:{timestamp:base,sender:{user_id:702,is_bot:false},recipient:{chat_id:-701,chat_type:'dialog',user_id:703},body:{mid:'fake-input',text:'/reserve_auto'}}};
 const r=await h({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':'a'.repeat(64)},body:JSON.stringify(update)});
 assert.equal(r.statusCode,200);assert.equal(writes,0);assert.match(messages[0].text,/отключён/);
});

test('only unknown direct checks are retried once, explicit failure is preserved',async()=>{
 const counts={};
 const result=await scanManual({probeOne:async ([name])=>{
   counts[name]=(counts[name]||0)+1;
   return name==='health'&&counts[name]===1?{state:'unknown',code:'timeout'}:name==='checkout'?{state:'down',code:'db_read_error'}:{state:'ok',code:'ok'};
 }});
 assert.deepEqual(counts,{live:1,health:2,checkout:1,reserve:1});
 assert.equal(result.health.state,'ok');assert.equal(result.checkout.state,'down');
});
test('MAX cloud GET inventory recognizes known primary and does not disclose subscription URLs',async()=>{
 const primary='https://тайга-корм.рф/api/max/webhook';
 const manual='https://d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net'+ROUTE;
 const report=subscriptionInventory({subscriptions:[{url:primary,update_types:null},{url:manual,update_types:['message_created','message_callback']},{url:'https://private.example/secret',update_types:[]}]});
 assert.deepEqual(report,{available:true,count:3,primaryKind:'legacy_domain',primaryEvents:true,manualPresent:true,manualEvents:true,otherCount:1,changed:false});
 assert.ok(!JSON.stringify(report).includes('private.example'));
 assert.throws(()=>subscriptionInventory({subscriptions:[{url:primary},{url:primary}]}));
 let calls=0;
 const actual=await readMaxInventory('fake',{transport:async (url,options)=>{
   calls++;assert.equal(url,'https://platform-api2.max.ru/subscriptions');assert.equal(options.method,'GET');assert.equal(options.redirect,'error');
   return new Response(JSON.stringify({subscriptions:[{url:primary}]}),{status:200});
 }});
 assert.equal(calls,1);assert.equal(actual.primaryKind,'legacy_domain');
 assert.equal((await readMaxInventory('fake',{transport:async()=>new Response('',{status:403})})).http,403);
});
test('manual cloud drill requires a random test namespace, real reserve readiness and a guarded primary recovery',async()=>{
 const f=fixture();let cleared=0,opened=0;
 const openTest=async id=>{assert.match(id,/^[a-f0-9]{32}$/);opened++;return {...f.resource,testNamespace:true,repo:{...f.resource.repo,cleanup:async()=>{cleared++;return true;}}};};
 const r=await acceptance({openTest,inspect:f.inspect,clock:()=>base});
 assert.equal(r.ok,true);assert.equal(r.reserveRedirect,true);assert.equal(r.mainRedirect,true);assert.equal(r.trackingRedirect,true);assert.equal(r.staleRejected,true);assert.equal(cleared,1);assert.equal(opened,1);
 assert.equal(r.mainReady,true);assert.equal(r.mainRecoverySimulated,false);assert.equal(r.mainUnavailableRejected,true);
 const outage=fixture();outage.setHealthy(false);
 let outageWrites=0;
 const originalInsert=outage.resource.repo.insertMode;
 const duringOutage=await acceptance({openTest:async()=>({testNamespace:true,repo:{...outage.resource.repo,insertMode:async(...a)=>{outageWrites++;return originalInsert(...a);},cleanup:async()=>true}}),inspect:outage.inspect,clock:()=>base});
 assert.equal(duringOutage.ok,true);
 assert.equal(duringOutage.mainReady,false);assert.equal(duringOutage.reserveReady,true);
 assert.equal(duringOutage.mainRecoverySimulated,true);assert.equal(duringOutage.mainUnavailableRejected,true);
 assert.equal(duringOutage.reserveRedirect,true);assert.equal(duringOutage.mainRedirect,true);assert.equal(duringOutage.trackingRedirect,true);
 assert.equal(duringOutage.liveRoutingChanged,false);assert.equal(outageWrites,2);
 // A genuinely unavailable reserve still prevents any acceptance writes.
 const g=fixture();g.setReserve(false);
 let writes=0;
 const rejected=await acceptance({openTest:async()=>({testNamespace:true,repo:{...g.resource.repo,insertMode:async()=>{writes++;},cleanup:async()=>true}}),inspect:g.inspect});
 assert.equal(rejected.ok,false);assert.equal(rejected.stage,'readiness');assert.equal(writes,0);assert.equal(rejected.cleanup,true);
 const wrong=await acceptance({openTest:async()=>({testNamespace:false,repo:{insertMode:async()=>{writes++;},cleanup:async()=>{writes++;}}}),inspect:g.inspect});
 assert.equal(wrong.ok,false);assert.equal(writes,0);
});
