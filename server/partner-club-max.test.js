'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-club-max-'));
process.env.MAX_BOT_TOKEN='mock-club-token';
const club=require('./partner-club-max');
const bot=require('./max-bot');
test('binding checks moderator, group and confirmed message, then mirrors each approved text only once',async()=>{
 const oldGet=bot.getClubMaxChat,oldPost=bot.postClubMaxMessage;
 const calls=[];
 let mode='sent';
 bot.getClubMaxChat=async id=>({chat_id:id,type:id==='-700001'?'chat':'dialog',status:'active',title:'Клуб'});
 bot.postClubMaxMessage=async(id,text)=>{calls.push({id,text});return mode==='sent'?{state:'sent',mid:'m'+calls.length}:{state:mode};};
 try{
  assert.equal((await club.control('/clubmax -700001',()=>false)).ok,false);
  assert.equal(calls.length,0);
  assert.equal((await club.control('/clubmax -700002',()=>true)).ok,false);
  assert.equal(club.configured(),undefined);
  mode='failed';
  assert.equal((await club.control('/clubmax -700001',()=>true)).ok,false);
  assert.equal(club.configured(),undefined);
  mode='sent';
  assert.equal((await club.control('/clubmax -700001',()=>true)).ok,true);
  assert.equal(club.configured().chat_id,'-700001');
  assert.equal(club.queue(1,'<b>Продажа</b>'), 'queued');
  assert.equal(club.queue(1,'<b>Продажа</b>'), 'existing');
  const before=calls.length;
  await Promise.all([club.deliver(1),club.deliver(1)]);
  assert.equal(calls.length,before+1);
  assert.equal((await club.deliver(1)).ok,true);
  assert.equal(calls.length,before+1);
  assert.equal(club.queue(2,'Пост с фото',1),'photos');
  assert.equal(club.queue(3,'Продажа 3'),'queued');
  mode='failed';
  assert.equal((await club.deliver(3)).ok,false);
  mode='sent';
  assert.equal((await club.control('/clubmax retry 3',()=>true)).ok,true);
  assert.equal(club.queue(4,'Продажа 4'),'queued');
  mode='uncertain';
  assert.equal((await club.deliver(4)).ok,false);
  const after=calls.length;
  await club.control('/clubmax retry 4',()=>true);
  assert.equal(calls.length,after);
  assert.equal(club.queue(5,'Продажа 5'),'queued');
  await club.control('/clubmax off',()=>true);
  assert.equal((await club.deliver(5)).ok,false);
  assert.equal(club.queue(6,'Продажа 6'),'disabled');
  assert.equal(calls.length,after);
 }finally{bot.getClubMaxChat=oldGet;bot.postClubMaxMessage=oldPost;}
});
test('MAX confirms actual API message IDs and treats ambiguous results conservatively',async()=>{
 const original=global.fetch;
 try{
  global.fetch=async(url,options)=>{
   assert.match(url,/platform-api2\.max\.ru\/messages\?chat_id=-700001$/);
   assert.equal(JSON.parse(options.body).format,'html');
   return {ok:true,json:async()=>({message:{recipient:{chat_type:'chat',chat_id:-700001},body:{mid:'m42'}}})};
  };
  assert.deepEqual(await bot.postClubMaxMessage('-700001','<b>Тест</b>'),{state:'sent',mid:'m42'});
  global.fetch=async()=>({ok:true,json:async()=>({})});
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'uncertain');
  global.fetch=async()=>({ok:false,status:403,json:async()=>({message:'Forbidden'})});
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'failed');
  global.fetch=async()=>{throw Error('timeout');};
  assert.equal((await bot.postClubMaxMessage('-700001','Тест')).state,'uncertain');
 }finally{global.fetch=original;}
});

test('locked acknowledgement does not block event loop or permit duplicate publication',async()=>{
 const db=require('./db');
 const {DatabaseSync}=require('node:sqlite');
 const lock=new DatabaseSync(db.DB_PATH);
 const original=bot.postClubMaxMessage;
 db.prepare('INSERT OR REPLACE INTO partner_club_max_config(id,chat_id,title) VALUES(1,?,?)').run('-700001','Test');
 club.queue(900,'Test');
 let calls=0,ticks=0;
 bot.postClubMaxMessage=async()=>{calls++;lock.exec('BEGIN IMMEDIATE');return {state:'sent',mid:'locked'};};
 const timer=setInterval(()=>ticks++,20);
 try{
  const result=await club.deliver(900);
  assert.equal(result.ok,false);
  assert.ok(ticks>=5,'event loop remains responsive during SQLite lock');
  lock.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT state FROM partner_club_max_delivery WHERE event_id=900').get().state,'sending');
  assert.equal((await club.deliver(900)).ok,false);
  assert.equal(calls,1);
 }finally{clearInterval(timer);bot.postClubMaxMessage=original;lock.close();}
});


test('cloud relay stays behind the durable MAX claim, and uncertain results never fall back or replay',async()=>{
 const db=require('./db'),original=bot.postClubMaxMessage;
 db.prepare('INSERT OR REPLACE INTO partner_club_max_config(id,chat_id,title) VALUES(1,?,?)').run('-700001','Test');
 let direct=0,remote=0;
 bot.postClubMaxMessage=async()=>{direct++;return {state:'sent',mid:'local'};};
 try{
   club.queue(910,'<b>Approved</b>');
   const relay=async(chat,text)=>{
     remote++;assert.equal(chat,'-700001');assert.equal(text,'<b>Approved</b>');
     assert.equal(db.prepare('SELECT state FROM partner_club_max_delivery WHERE event_id=910').get().state,'sending');
     return {state:'uncertain'};
   };
   const result=await club.deliver(910,{relay});
   assert.equal(result.ok,false);assert.equal(direct,0);assert.equal(remote,1);
   assert.equal((await club.deliver(910,{relay})).ok,false);
   assert.equal(remote,1);assert.equal(direct,0);
   club.queue(911,'Local when no attempt');
   assert.equal((await club.deliver(911,{relay:async()=>null})).ok,true);
   assert.equal(direct,1);
   club.queue(912,'Cloud confirmed');
   assert.equal((await club.deliver(912,{relay:async()=>({state:'sent',mid:'cloud-mid'})})).ok,true);
   assert.equal(db.prepare('SELECT mid FROM partner_club_max_delivery WHERE event_id=912').get().mid,'cloud-mid');
   assert.equal(direct,1);
 }finally{bot.postClubMaxMessage=original;}
});

const {createCloudClubMaxDelivery,MAX_ATTEMPTS}=require('./cloud-club-max-delivery.cjs');
const {createHandler}=require('../cloud/club-max-delivery/index.js');
const {signedRequest}=require('../cloud/club-max-delivery/protocol.cjs');
const pilotTime=Date.parse('2026-12-22T08:00:00Z');
const group='-700001',key='ab'.repeat(32),nonce='cd'.repeat(16);
const pilotEnv={HM_CLUB_MAX_RELAY_MODE:'pilot',HM_CLUB_MAX_RELAY_FUNCTION_ID:'d4e'+'a'.repeat(17),
 HM_CLUB_MAX_RELAY_IAM_TOKEN:'synthetic-iam-token-not-real',HM_CLUB_MAX_RELAY_BOT_TOKEN:'synthetic-max-token-not-real',
 HM_CLUB_MAX_RELAY_GROUP_ID:group,HM_CLUB_MAX_RELAY_KEY:key,HM_CLUB_MAX_RELAY_UNTIL:'2026-12-22T09:00:00Z'};
function jsonResponse(data,status=200){return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});}
function event(body){return {httpMethod:'POST',isBase64Encoded:false,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};}
test('disabled, expired or nonmatching pilot never invokes the cloud',async()=>{
 for(const env of [{},{...pilotEnv,HM_CLUB_MAX_RELAY_MODE:'off'},
   {...pilotEnv,HM_CLUB_MAX_RELAY_KEY:'bad'},{...pilotEnv,HM_CLUB_MAX_RELAY_FUNCTION_ID:'https://evil.invalid'},
   {...pilotEnv,HM_CLUB_MAX_RELAY_UNTIL:'2026-12-23T09:00:00Z'},
   {...pilotEnv,HM_CLUB_MAX_RELAY_UNTIL:'2026-12-22T07:00:00Z'}]){
   const f=createCloudClubMaxDelivery({env,now:()=>pilotTime,fetchImpl:()=>assert.fail('unexpected cloud call')});
   assert.equal(await f(group,'Approved'),null);
 }
 const f=createCloudClubMaxDelivery({env:pilotEnv,now:()=>pilotTime,fetchImpl:()=>assert.fail('unexpected cloud call')});
 assert.equal(await f('-700002','Approved'),null);
 assert.equal(await f(group,'x'.repeat(3901)),null);
});
test('private cloud relay validates MAC, fixed group, expiry and exact shape before provider access',async()=>{
 let calls=0;
 const handle=createHandler({env:pilotEnv,now:()=>pilotTime,fetchImpl:async()=>{
   calls++;assert.fail('unexpected provider call');
 }});
 const good=signedRequest(key,group,'Approved',nonce,pilotTime);
 for(const bad of [{...good,mac:'00'.repeat(32)},{...good,chat_id:'-700002'},
    signedRequest(key,'-700002','Approved',nonce,pilotTime),{...good,token:'private'},
    signedRequest(key,group,'Approved',nonce,pilotTime-31000),{...good,text:'changed'}]){
   assert.ok((await handle(event(bad))).statusCode>=400);
 }
 assert.equal((await handle({...event(good),httpMethod:'GET'})).statusCode,400);
 assert.equal((await handle({...event(good),isBase64Encoded:true})).statusCode,400);
 assert.equal((await handle({...event(good),body:'x'.repeat(32769)})).statusCode,400);
 const closed=createHandler({env:pilotEnv,now:()=>pilotTime+3600001,fetchImpl:()=>assert.fail('expired')});
 assert.equal((await closed(event(good))).statusCode,403);
 assert.equal(calls,0);
});
test('client and function deliver one signed approved text to the pinned MAX chat, returning only the receipt',async()=>{
 let invocations=0,provider=0;
 const handle=createHandler({env:pilotEnv,now:()=>pilotTime,fetchImpl:async(url,opt)=>{
   provider++;assert.equal(url,'https://platform-api2.max.ru/messages?chat_id=-700001');
   assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,pilotEnv.HM_CLUB_MAX_RELAY_BOT_TOKEN);
   assert.deepEqual(JSON.parse(opt.body),{text:'<b>Approved</b>',format:'html'});
   return jsonResponse({message:{recipient:{chat_type:'chat',chat_id:-700001},body:{mid:'m42',text:'Approved'}}});
 }});
 const f=createCloudClubMaxDelivery({env:pilotEnv,now:()=>pilotTime,nonce:()=>nonce,fetchImpl:async(url,opt)=>{
   invocations++;assert.equal(url,'https://functions.yandexcloud.net/'+pilotEnv.HM_CLUB_MAX_RELAY_FUNCTION_ID+'?tag=club-max-pilot-v1');
   assert.equal(opt.headers.Authorization,'Bearer '+pilotEnv.HM_CLUB_MAX_RELAY_IAM_TOKEN);
   assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
   const request=JSON.parse(opt.body);
   assert.equal(Object.hasOwn(request,'token'),false);
   const answer=await handle(event(request));
   assert.deepEqual(JSON.parse(answer.body),{version:1,nonce,state:'sent',mid:'m42'});
   return new Response(answer.body,{status:answer.statusCode,headers:answer.headers});
 }});
 assert.deepEqual(await f(group,'<b>Approved</b>'),{state:'sent',mid:'m42'});
 assert.equal(invocations,1);assert.equal(provider,1);
});
test('only explicit provider rejection is failed; lost acknowledgments and malformed receipts are uncertain',async()=>{
 const good=signedRequest(key,group,'Approved',nonce,pilotTime);
 for(const [response,state] of [
   [jsonResponse({message:'Forbidden'},403),'failed'],
   [jsonResponse({},408),'uncertain'],[jsonResponse({},500),'uncertain'],
   [jsonResponse({message:{recipient:{chat_type:'dialog',chat_id:-700001},body:{mid:'wrong'}}}),'uncertain'],
   [jsonResponse({message:{recipient:{chat_type:'chat',chat_id:-700002},body:{mid:'wrong'}}}),'uncertain'],
   [jsonResponse({message:{recipient:{chat_type:'chat',chat_id:-700001},body:{}}}),'uncertain']]){
   const handle=createHandler({env:pilotEnv,now:()=>pilotTime,fetchImpl:async()=>response});
   assert.equal(JSON.parse((await handle(event(good))).body).state,state);
 }
 for(const [response,state] of [
   [jsonResponse({error:'gateway rejected'},403),'uncertain'],
   [jsonResponse({version:1,nonce:'00'.repeat(16),state:'sent',mid:'m'}),'uncertain'],
   [jsonResponse({version:1,nonce,state:'sent',mid:''}),'uncertain'],
   [jsonResponse({version:1,nonce,state:'failed'}),'failed'],
   [jsonResponse({version:1,nonce,state:'uncertain'}),'uncertain'],
   [jsonResponse({version:1,nonce,state:'sent',mid:'x'.repeat(3000)}),'uncertain']]){
   const f=createCloudClubMaxDelivery({env:pilotEnv,now:()=>pilotTime,nonce:()=>nonce,fetchImpl:async()=>response});
   assert.equal((await f(group,'Approved')).state,state);
 }
});
test('cloud transport never retries, limits attempts and one in-flight request, and stops on expiry',async()=>{
 let now=pilotTime,calls=0,release;
 const pending=new Promise(resolve=>{release=resolve;});
 const f=createCloudClubMaxDelivery({env:pilotEnv,now:()=>now,nonce:()=>nonce,fetchImpl:async()=>{
   calls++;await pending;throw Error('timeout');
 }});
 const first=f(group,'Approved');
 assert.equal(await f(group,'Other'),null);
 assert.equal(calls,1);
 release();assert.deepEqual(await first,{state:'uncertain'});
 for(let i=0;i<MAX_ATTEMPTS+2;i++)await f(group,'Approved');
 assert.equal(calls,MAX_ATTEMPTS);
 const g=createCloudClubMaxDelivery({env:pilotEnv,now:()=>now,fetchImpl:()=>assert.fail('expired')});
 now+=3600001;assert.equal(await g(group,'Approved'),null);
});


test('production Docker image includes the cloud relay shared protocol even when disabled',()=>{
 const docker=fs.readFileSync(path.join(__dirname,'..','Dockerfile'),'utf8');
 assert.ok(docker.includes('COPY cloud/club-max-delivery/protocol.cjs ./cloud/club-max-delivery/protocol.cjs'));
 assert.ok(docker.includes('RUN node -e \'require("./server/cloud-club-max-delivery.cjs")\''));
});
