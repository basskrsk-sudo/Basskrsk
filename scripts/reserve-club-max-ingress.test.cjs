'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {ROUTE,preview,createWebhook,createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const {createModeration,ledgerKey,sourceKey}=require('./reserve-club-moderation.cjs');
const now=1800000000000,secret='synthetic_webhook_secret_1234567890',reviewer={chatId:'-701',userId:'702',botId:'703'};
const order='EM-'+'a'.repeat(32),paymentId='probe-payment-123456',groups={telegram:'-101',max:'-102'};
const user={user_id:702,is_bot:false},bot={user_id:703,is_bot:true};
const recipient={chat_id:-701,chat_type:'dialog',user_id:702};
const body=r=>JSON.parse(r.body);
async function fixture({testNamespace=true,enabled=true}={}){
 const rows=new Map(),outputs=[],acks=[];let opened=0,closed=0;
 const source={key:sourceKey(paymentId,testNamespace),paymentId,order,pointId:'test-point',partnerId:null,amount:'1.00',items:[['test',1,100]],catalogVersion:'0'.repeat(24),test:testNamespace};
 const repository={testNamespace,getPaid:async id=>id===paymentId?source:null,
   read:async o=>[...rows.entries()].filter(([k])=>k.startsWith(ledgerKey(o,testNamespace,0).slice(0,-2))).sort(([a],[b])=>a.localeCompare(b)).map(([key,record])=>({key,record})),
   insert:async(o,v,r)=>{const k=ledgerKey(o,testNamespace,v);if(rows.has(k))return false;rows.set(k,r);return true;}};
 const moderation=createModeration({repository,groups,now:()=>now});
 const draft=(await moderation.ensureDraft(paymentId)).draft;
 const handler=createWebhook({enabled,secret,reviewer,now:()=>now,open:async()=>{opened++;return {testNamespace,moderation,close:async()=>{closed++;}};},
   deliver:async result=>{outputs.push(result);return true;},ack:async(...a)=>{acks.push(a);}});
 const send=(update,patch={})=>handler({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify(update),...patch});
 const cb=(action,rev=draft.revision)=>({update_type:'message_callback',timestamp:now,callback:{timestamp:now,callback_id:'synthetic-callback',payload:'rclub:'+action+':'+order+':'+rev,user:{...user}},message:{sender:{...bot},recipient:{...recipient},body:{mid:'synthetic-message'}}});
 const msg=text=>({update_type:'message_created',timestamp:now,message:{timestamp:now,sender:{...user},recipient:{...recipient,user_id:703},body:{mid:'synthetic-input',text}}});
 return {rows,outputs,acks,moderation,draft,send,cb,msg,counts:()=>({opened,closed})};
}
test('disabled handler never opens storage, wrong secret and ambiguous headers are rejected',async()=>{
 const off=await fixture({enabled:false});
 assert.equal((await off.send(off.cb('approve'))).statusCode,503);
 assert.deepEqual(off.counts(),{opened:0,closed:0});
 const f=await fixture(),u=f.cb('approve');
 for(const patch of [{headers:{}},{headers:{'x-max-bot-api-secret':'wrong'}},{headers:{'x-max-bot-api-secret':secret,'X-Max-Bot-Api-Secret':secret}},{multiValueHeaders:{'x-max-bot-api-secret':[secret,'wrong']}}]){
   assert.equal((await f.send(u,patch)).statusCode,401);
 }
 for(const patch of [{httpMethod:'GET'},{path:'/api/max/webhook'},{isBase64Encoded:true},{body:'x'.repeat(32769)},{queryStringParameters:{x:'1'}}]){
   assert.equal((await f.send(u,patch)).statusCode,400);
 }
 assert.equal(f.counts().opened,0);
});
test('only configured human, bot and private dialog can change a draft',async()=>{
 const f=await fixture();
 const variants=[
   u=>u.callback.user.user_id=999,
   u=>u.callback.user.is_bot=true,
   u=>u.message.sender.user_id=999,
   u=>u.message.recipient.chat_type='chat',
   u=>u.message.recipient.user_id=999,
   u=>u.message.recipient.chat_id=-999,
   u=>u.callback.timestamp=now-31*60*1000,
   u=>u.callback.payload='club:send:81',
   u=>u.chat_id=-999,
   u=>delete u.message
 ];
 for(const change of variants){
   const u=f.cb('approve');change(u);
   assert.equal(body(await f.send(u)).ignored,true);
 }
 assert.equal(f.counts().opened,0);assert.equal(f.outputs.length,0);assert.equal((await f.moderation.get(order)).state,'pending');
});
test('native private preview, edit, stale approval and final rejection',async()=>{
 const f=await fixture();
 assert.equal(body(await f.send(f.msg('/rclub '+order))).replied,true);
 assert.equal(f.outputs.at(-1).attachments[0].payload.buttons.length,3);
 assert.equal(body(await f.send(f.cb('edit'))).replied,true);
 assert.match(f.outputs.at(-1).text,/\/rclubtext/);
 assert.equal(body(await f.send(f.msg('/rclubtext '+order+' '+f.draft.revision+' Updated message'))).replied,true);
 const edited=await f.moderation.get(order);
 assert.equal(edited.text,'Updated message');assert.equal(edited.state,'pending');
 await f.send(f.cb('approve'));assert.match(f.outputs.at(-1).text,/устарело/);
 await f.send(f.cb('reject',edited.revision));assert.equal((await f.moderation.get(order)).state,'rejected');
 assert.equal(f.counts().opened,f.counts().closed);
});
test('concurrent callbacks and replays cannot change a terminal decision',async()=>{
 const f=await fixture();
 await Promise.all([f.send(f.cb('approve')),f.send(f.cb('reject')),f.send(f.cb('approve'))]);
 const final=await f.moderation.get(order);assert.ok(['approved','rejected'].includes(final.state));assert.equal(final.version,1);
 await f.send(f.cb('approve',final.revision));assert.equal((await f.moderation.get(order)).revision,final.revision);
 assert.equal(f.rows.size,2);
});
test('the receiver cannot change live orders and ignores unrelated existing bot events',async()=>{
 const live=await fixture({testNamespace:false});
 assert.equal((await live.send(live.cb('approve'))).statusCode,503);
 assert.equal((await live.moderation.get(order)).state,'pending');assert.equal(live.outputs.length,0);
 const f=await fixture();
 for(const text of ['/club','/clubpost hello','/start','/stock'])assert.equal(body(await f.send(f.msg(text))).ignored,true);
 assert.equal(f.counts().opened,0);
});
test('private MAX transport verifies recipient and sends only to configured moderator',async()=>{
 const f=await fixture(),calls=[];
 const transport=async(url,options)=>{
   calls.push({url,options});
   let value;
   if(url.endsWith('/me'))value={user_id:703,is_bot:true};
   else if(url.endsWith('/chats/-701'))value={type:'dialog',status:'active',chat_id:-701,dialog_with_user:{user_id:702,is_bot:false}};
   else if(url.endsWith('/messages?chat_id=-701'))value={message:{body:{mid:'test-mid'},recipient}};
   else if(url.endsWith('/answers?callback_id=test'))value={success:true};
   else throw Error('unexpected path');
   return {ok:true,json:async()=>value};
 };
 const t=createPrivateTransport({token:'synthetic-token',reviewer,transport});
 assert.equal(await t.deliver(preview(f.draft)),true);
 assert.equal(await t.ack('test','done'),true);
 assert.equal(calls.filter(c=>c.options.method==='POST').length,2);
 assert.ok(calls.every(c=>c.url.startsWith('https://platform-api2.max.ru/')&&c.options.redirect==='error'));
 assert.ok(calls.every(c=>!c.url.includes('synthetic-token')));
 const bad=createPrivateTransport({token:'synthetic-token',reviewer,transport:async(url)=>({ok:true,json:async()=>url.endsWith('/me')?{user_id:703,is_bot:true}:{type:'chat',status:'active',chat_id:-701}})});
 assert.equal(await bad.deliver(preview(f.draft)),false);
});

test('private transport refuses a changed human identity even with the same chat ID',async()=>{
 const f=await fixture();let sends=0;
 const t=createPrivateTransport({token:'synthetic-token',reviewer,transport:async(url,options)=>{
   if(options.method==='POST')sends++;
   return {ok:true,json:async()=>url.endsWith('/me')?{user_id:703,is_bot:true}:{type:'dialog',status:'active',chat_id:-701,dialog_with_user:{user_id:999,is_bot:false}}};
 }});
 assert.equal(await t.deliver(preview(f.draft)),false);
 assert.equal(sends,0);
});
