'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {makeBinding,validateBinding,inspectBinding}=require('./reserve-club-binding');
const good=()=>({message:{recipient:{chat_id:-701,chat_type:'dialog',user_id:703},sender:{user_id:702,is_bot:false}},isModerator:id=>id==='-701',settings:{enabled:true,chat_id:'-101'},maxGroup:{chat_id:'-102'},bot:{user_id:703,is_bot:true}});
test('linked moderator receives only validated binding identities, never credentials',()=>{
 const input=good();input.bot.token='private';input.settings.secret='private';input.message.sender.phone='private';
 const binding=makeBinding(input);
 assert.deepEqual(binding,{reviewer:{chatId:'-701',userId:'702',botId:'703'},groups:{telegram:'-101',max:'-102'}});
 assert.deepEqual(validateBinding(binding),binding);
 assert.ok(!JSON.stringify(binding).includes('private'));
});
test('foreign users, unsafe IDs, groups, other bots and inactive club cannot export bindings',()=>{
 const changes=[x=>x.isModerator=()=>false,x=>x.message.recipient.chat_type='chat',x=>x.message.sender.is_bot=true,x=>x.message.recipient.user_id=999,x=>x.message.sender.user_id=Number.MAX_SAFE_INTEGER+1,x=>x.bot.is_bot=false,x=>x.settings.enabled=false,x=>x.maxGroup=null,x=>x.maxGroup.chat_id='-701'];
 for(const change of changes){const x=good();change(x);assert.equal(makeBinding(x),null);}
});
test('binding rejects extra keys, wrong target kinds and self identities',()=>{
 const valid=makeBinding(good());
 for(const v of [{...valid,token:'secret'},{...valid,groups:{...valid.groups,max:'102'}},{...valid,reviewer:{...valid.reviewer,userId:'703'}}]){
   assert.throws(()=>validateBinding(v),/invalid_binding/);
 }
});

test('read-only diagnostics identify current webhook and bot without returning URLs',async()=>{
 const paths=[];
 const request=async p=>{paths.push(p);return p==='/me'?{user_id:703,is_bot:true}:{subscriptions:[{url:'https://example.test/api/max/webhook',update_types:['message_created','message_callback','bot_started']}]};};
 const r=await inspectBinding({request});
 assert.deepEqual(r,{bot:true,subscriptionCount:1,mainWebhook:true,events:true,binding:false});
 assert.deepEqual(paths,['/me','/subscriptions']);
 assert.ok(!JSON.stringify(r).includes('example.test'));
});
test('bound inspection verifies human dialog and group membership, not delivery',async()=>{
 const binding=makeBinding(good());
 const responses={'/me':{user_id:703,is_bot:true},'/subscriptions':{subscriptions:[{url:'https://example.test/api/max/webhook',update_types:null}]},'/chats/-701':{type:'dialog',status:'active',chat_id:-701,dialog_with_user:{user_id:702,is_bot:false}},'/chats/-102':{type:'chat',status:'active',chat_id:-102},'/chats/-102/members/me':{is_bot:true,user_id:703,is_admin:true,permissions:['write']}};
 const r=await inspectBinding({binding,request:async p=>responses[p]});
 assert.deepEqual(r,{bot:true,subscriptionCount:1,mainWebhook:true,events:true,binding:true,dialog:true,group:true,member:true,admin:true,writePermission:true});
 responses['/chats/-701'].dialog_with_user.user_id=999;
 assert.equal((await inspectBinding({binding,request:async p=>responses[p]})).dialog,false);
 responses['/me'].user_id=999;
 await assert.rejects(inspectBinding({binding,request:async p=>responses[p]}),/bot_identity/);
});
