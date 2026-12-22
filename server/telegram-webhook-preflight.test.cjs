'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const {createHandler,PATH}=require('./telegram-webhook-preflight.cjs');
const {createHandler:createCloud}=require('../cloud/telegram-webhook-preflight/index.js');
const now=Date.parse('2026-12-22T09:00:00Z'),key='ab'.repeat(32),nonce='cd'.repeat(16);
const env={HM_TG_PREFLIGHT_MODE:'probe',HM_TG_PREFLIGHT_KEY:key,HM_TG_PREFLIGHT_UNTIL:'2026-12-22T10:00:00Z'};
const payload={version:1,probe:'telegram-webhook-preflight',nonce};
const update={update_id:123,message:{text:'/start private-token'}};
const event=body=>({httpMethod:'POST',isBase64Encoded:false,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
async function local(handler,work){
 const server=http.createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost')));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 try{return await work(origin);}
 finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
function post(origin,body=payload,secret=key,suffix=PATH){
 return fetch(origin+suffix,{method:'POST',headers:{'Content-Type':'application/json','X-HM-TG-Preflight-Key':secret},body:JSON.stringify(body)});
}
test('Amvera probe defaults to disabled and requires explicit unexpired short-lived config',async()=>{
 for(const config of [{},{...env,HM_TG_PREFLIGHT_MODE:'off'},
   {...env,HM_TG_PREFLIGHT_KEY:'invalid'},{...env,HM_TG_PREFLIGHT_UNTIL:'2026-12-23T09:00:00Z'},
   {...env,HM_TG_PREFLIGHT_UNTIL:'2026-12-22T08:00:00Z'}]){
   await local(createHandler({env:config,now:()=>now}),async origin=>{
    assert.equal((await post(origin)).status,404);
   });
 }
});
test('Amvera only acknowledges an authenticated exact synthetic probe; real updates never reach bot',async()=>{
 await local(createHandler({env,now:()=>now}),async origin=>{
  assert.equal((await post(origin,payload,'00'.repeat(32))).status,403);
  assert.equal((await post(origin,update)).status,400);
  assert.equal((await post(origin,{...payload,update_id:1})).status,400);
  assert.equal((await post(origin,{...payload,nonce:'wrong'})).status,400);
  assert.equal((await post(origin,{...payload,extra:'x'.repeat(1000)})).status,400);
  assert.equal((await post(origin,payload,key,PATH+'?extra=1')).status,400);
  const response=await post(origin);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{ok:true,...payload});
 });
});
test('private cloud probe accepts no actual Telegram update, no extra data and no arbitrary origin',async()=>{
 let count=0;
 const handler=createCloud({env,now:()=>now,fetchImpl:async()=>{
  count++;assert.fail('provider not expected');
 }});
 for(const input of [update,{...payload,url:'https://other.invalid'},
   {...payload,nonce:'secret'}, {...payload,extra:'x'.repeat(600)}]){
   assert.ok((await handler(event(input))).statusCode>=400);
 }
 assert.equal((await handler({...event(payload),httpMethod:'GET'})).statusCode,400);
 assert.equal((await handler({...event(payload),isBase64Encoded:true})).statusCode,400);
 assert.equal(count,0);
 const closed=createCloud({env:{...env,HM_TG_PREFLIGHT_MODE:'off'},now:()=>now,fetchImpl:()=>assert.fail('off')});
 assert.equal((await closed(event(payload))).statusCode,403);
});
test('cloud-to-main transport uses only pinned HTTPS endpoint and confirms exact nonce',async()=>{
 await local(createHandler({env,now:()=>now}),async origin=>{
  let calls=0;
  const handler=createCloud({env,now:()=>now,fetchImpl:async(url,opt)=>{
   calls++;assert.equal(url,'https://xn--80adktilqfjfx.xn--p1ai'+PATH);
   assert.equal(opt.redirect,'error');assert.equal(opt.credentials,'omit');
   assert.equal(opt.headers['X-HM-TG-Preflight-Key'],key);
   assert.deepEqual(JSON.parse(opt.body),payload);
   return fetch(origin+PATH,opt);
  }});
  const result=await handler(event(payload));
  assert.equal(result.statusCode,200);assert.deepEqual(JSON.parse(result.body),
   {ok:true,stage:'transport_verified',version:1,nonce,telegramUpdatesEnabled:false});
  assert.equal(calls,1);
 });
});
test('cloud never retries, never forwards response contents and refuses unconfirmed receipts',async()=>{
 for(const response of [
  new Response('{}',{status:503}),
  new Response(JSON.stringify({ok:true,...payload,nonce:'00'.repeat(16)}),{headers:{'Content-Type':'application/json'}}),
  new Response(JSON.stringify({ok:true,...payload,secret:'not-for-output'}),{headers:{'Content-Type':'application/json'}}),
  new Response('x'.repeat(513),{headers:{'Content-Type':'application/json'}})]){
  let calls=0;
  const handler=createCloud({env,now:()=>now,fetchImpl:async()=>{calls++;return response;}});
  const result=await handler(event(payload));
  assert.equal(result.statusCode,502);
  assert.deepEqual(JSON.parse(result.body),{ok:false,stage:'main_unconfirmed'});
  assert.equal(calls,1);
 }
});
test('production path is isolated before general parser and the poller remains unchanged',()=>{
 const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
 const branch=source.indexOf("if(pathname==='/api/telegram/webhook-preflight')");
 assert.ok(branch>=0&&branch<source.indexOf('await parseJsonBody(req)'));
 assert.match(source,/require\('\.\/telegram-login-poller'\)\.startPolling\(\)/);
 for(const file of ['telegram-webhook-preflight.cjs','../cloud/telegram-webhook-preflight/index.js']){
  const code=fs.readFileSync(path.join(__dirname,file),'utf8');
  assert.doesNotMatch(code,/require\(['"](?:\.\/db|\.\/telegram-login-poller|node:sqlite)['"]\)|api\.telegram\.org|setWebhook\(|deleteWebhook\(|TG_TOKEN|processUpdate\(/);
 }
});
