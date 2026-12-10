'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler}=require('./reserve-notify-inspect.cjs');
const env={RESERVE_NOTIFY_INSPECT_ONLY:'1',RESERVE_NOTIFY_CHECK:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1'};
test('private inspection accepts only the two exact diagnostic actions',async()=>{
 const calls=[];
 const handler=createHandler({env,inspect:async input=>{calls.push(input.action);return {statusCode:200};}});
 for(const action of ['reserve-notify-check','reserve-notify-max-check']){
  assert.equal((await handler(JSON.stringify({action}))).statusCode,200);
 }
 for(const input of [{action:'reserve-notify-paid',confirmChatId:'-1'},{action:'reserve-notify-max-attempt'},{action:'reserve-notify-resolve-chat',username:'@example'},{action:'reserve-notify-check',body:'{}'},{action:'reserve-test-create'},{action:'reserve-notify-check',confirmChatId:'-1'},null,[], '{', ' '.repeat(257)]){
  assert.equal((await handler(input)).statusCode,400);
 }
 assert.deepEqual(calls,['reserve-notify-check','reserve-notify-max-check']);
});
test('inspection rejects enabled payments, missing guards and payment or database settings',async()=>{
 for(const delta of [{RESERVE_NOTIFY_INSPECT_ONLY:'0'},{RESERVE_NOTIFY_CHECK:''},{EMERGENCY_ENABLED:'1'},{EMERGENCY_EXPECT_TEST:'0'},{YOOKASSA_SECRET_KEY:'synthetic'},{RESERVE_RECONCILE_SECRET:'synthetic'},{EMERGENCY_SIGNING_KEY:'synthetic'},{RESERVE_YDB_ENDPOINT:'synthetic'}]){
  const handler=createHandler({env:{...env,...delta},inspect:()=>{throw Error('must not inspect');}});
  assert.equal((await handler({action:'reserve-notify-check'})).statusCode,503);
 }
});

test('network diagnosis is read-only and requires a fresh inspection session',async()=>{
 const input={action:'reserve-notify-network-check'};
 let calls=0;
 const network=async()=>{calls++;return {telegram:{dns:'ok'},max:{dns:'ok'},credentialsSent:false};};
 const handler=createHandler({env:{...env,RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000)},network,inspect:()=>{throw Error('must not inspect');}});
 const result=await handler(input);
 assert.equal(result.statusCode,200);
 assert.equal(JSON.parse(result.body).credentialsSent,false);
 assert.equal(JSON.parse(result.body).paymentsEnabled,false);
 assert.equal((await handler({...input,url:'https://example.com'})).statusCode,400);
 assert.equal((await createHandler({env,network})(input)).statusCode,503);
 assert.equal(calls,1);
});

test('club inspection uses only configured token and exact read-only endpoints without technical recipient',async()=>{
 const {inspectBinding}=require('../server/reserve-club-binding');
 const calls=[];
 const handler=createHandler({env:{...env,RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),RESERVE_CLUB_MAX_TOKEN:'synthetic-token'},clubInspect:inspectBinding,transport:async(url,options)=>{
   calls.push({url,options});
   const data=url.endsWith('/me')?{user_id:703,is_bot:true}:{subscriptions:[{url:'https://example.test/api/max/webhook',update_types:['message_created','message_callback','bot_started']}]};
   return {ok:true,json:async()=>data};
 }});
 const result=await handler({action:'reserve-club-binding-check'});
 assert.equal(result.statusCode,200);
 assert.deepEqual(JSON.parse(result.body),{ok:true,paymentsEnabled:false,bot:true,mainWebhook:true,events:true,binding:false,subscriptionCount:1});
 assert.deepEqual(calls.map(c=>c.url),['https://platform-api2.max.ru/me','https://platform-api2.max.ru/subscriptions']);
 assert.ok(calls.every(c=>c.options.method==='GET'&&c.options.redirect==='error'&&c.options.headers.Authorization==='synthetic-token'));
 assert.ok(!result.body.includes('synthetic-token')&&!result.body.includes('example.test'));
 assert.equal((await handler({action:'reserve-club-binding-check',chatId:'-1'})).statusCode,400);
});
test('bound inspection restricts reads to the configured identities and redacts responses',async()=>{
 const {inspectBinding}=require('../server/reserve-club-binding');
 const binding={reviewer:{chatId:'-701',userId:'702',botId:'703'},groups:{telegram:'-101',max:'-102'}};
 const responses={'/me':{user_id:703,is_bot:true},'/subscriptions':{subscriptions:[{url:'https://example.test/api/max/webhook',update_types:null}]},'/chats/-701':{type:'dialog',status:'active',chat_id:-701,dialog_with_user:{user_id:702,is_bot:false}},'/chats/-102':{type:'chat',status:'active',chat_id:-102},'/chats/-102/members/me':{is_bot:true,user_id:703,is_admin:true,permissions:['write']}};
 const calls=[];
 const env2={...env,RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),RESERVE_CLUB_MAX_TOKEN:'synthetic-token',RESERVE_CLUB_BINDING:JSON.stringify(binding)};
 const handler=createHandler({env:env2,clubInspect:inspectBinding,transport:async url=>{
   const path=new URL(url).pathname;calls.push(path);assert.ok(Object.hasOwn(responses,path));return {ok:true,json:async()=>responses[path]};
 }});
 const result=await handler({action:'reserve-club-binding-check'});
 assert.equal(result.statusCode,200);
 const report=JSON.parse(result.body);
 for(const key of ['bot','mainWebhook','events','binding','dialog','group','member','admin','writePermission'])assert.equal(report[key],true);
 assert.equal(report.subscriptionCount,1);
 assert.ok(!result.body.includes('-701')&&!result.body.includes('-102'));
 assert.equal(calls.length,5);
 const forbidden=createHandler({env:env2,clubInspect:async({request})=>request('/messages'),transport:()=>{throw Error('must not fetch');}});
 assert.equal((await forbidden({action:'reserve-club-binding-check'})).statusCode,503);
 for(const delta of [{RESERVE_CLUB_MAX_TOKEN:''},{RESERVE_NOTIFY_EXPIRES:'1'},{RESERVE_CLUB_BINDING:'[]'},{RESERVE_CLUB_BINDING:'{"groups":{"max":"/messages"}}'}]){
   const h=createHandler({env:{...env2,...delta},clubInspect:inspectBinding,transport:()=>{throw Error('must not fetch');}});
   assert.equal((await h({action:'reserve-club-binding-check'})).statusCode,503);
 }
});

test('primary subscription check is exact, read-only and redacted',async()=>{
 const primary=new URL('https://хвостмаркет.рф/api/max/webhook').href;
 const calls=[];
 let subscriptions=[{url:primary,update_types:['bot_started','message_created','message_callback']}];
 const h=createHandler({env:{...env,RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),RESERVE_CLUB_MAX_TOKEN:'synthetic-token'},transport:async(url,opt)=>{
   calls.push({url,opt});return {ok:true,json:async()=>({subscriptions})};
 }});
 const action={action:'reserve-club-primary-check'};
 assert.deepEqual(JSON.parse((await h(action)).body),{ok:true,paymentsEnabled:false,onlyPrimary:true,events:true,primaryKind:'current_domain',subscriptionCount:1});
 subscriptions=[{url:'https://example.test/api/max/webhook',update_types:null}];
 assert.equal(JSON.parse((await h(action)).body).onlyPrimary,false);
 subscriptions=[{url:primary,update_types:['bot_started']}];
 assert.equal(JSON.parse((await h(action)).body).events,false);
 subscriptions=[{url:primary,update_types:null},{url:'https://example.test/other'}];
 assert.equal(JSON.parse((await h(action)).body).onlyPrimary,false);
 assert.equal((await h({...action,url:primary})).statusCode,400);
 assert.ok(calls.every(({url,opt})=>url==='https://platform-api2.max.ru/subscriptions'&&opt.method==='GET'&&opt.redirect==='error'));
 assert.equal(calls.length,4);
});

test('primary host classification permits exact historical and direct origins only',async()=>{
 let subscriptions=[];
 const h=createHandler({env:{...env,RESERVE_NOTIFY_EXPIRES:String(Date.now()+60000),RESERVE_CLUB_MAX_TOKEN:'synthetic-token'},transport:async()=>({ok:true,json:async()=>({subscriptions})})});
 const action={action:'reserve-club-primary-check'};
 for(const [url,kind] of [
  ['https://хвостмаркет.рф/api/max/webhook','current_domain'],
  ['https://тайга-корм.рф/api/max/webhook','legacy_domain'],
  [new URL('https://тайга-корм.рф/api/max/webhook').href,'legacy_domain'],
  ['https://tajga-basskrsk.msk1.amvera.tech/api/max/webhook','amvera_origin'],
  ['https://example.test/api/max/webhook','unrecognized'],
  ['https://тайга-корм.рф/api/max/webhook?x=1','unrecognized'],
  ['https://тайга-корм.рф:443/api/max/webhook','unrecognized'],
  ['https://user@тайга-корм.рф/api/max/webhook','unrecognized']
 ]){
  subscriptions=[{url,update_types:null}];
  const result=JSON.parse((await h(action)).body);
  assert.equal(result.primaryKind,kind);
  assert.equal(result.onlyPrimary,kind!=='unrecognized');
  assert.equal(result.events,result.onlyPrimary);
  assert.ok(!JSON.stringify(result).includes(url));
 }
 subscriptions=[];
 assert.equal(JSON.parse((await h(action)).body).primaryKind,'absent');
 subscriptions=[{url:'https://тайга-корм.рф/api/max/webhook'},{url:'https://хвостмаркет.рф/api/max/webhook'}];
 assert.equal(JSON.parse((await h(action)).body).primaryKind,'ambiguous');
});
