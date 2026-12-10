'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {controller,qrPath,redirectTo,createHandler,MAIN,PAY}=require('./reserve-manual-router.cjs');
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
 const h=createHandler({env,open:f.open,inspect:f.inspect,clock:()=>base,transportFactory:()=>({verify:async()=>true,deliver:async()=>true})});
 assert.equal((await h(event('/q/p/P1/item','POST'))).statusCode,503);
 assert.equal((await h({...event('/q','POST'),body:JSON.stringify({action:'reserve-manual-set',mode:'force_reserve',revision:0})})).statusCode,503);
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
