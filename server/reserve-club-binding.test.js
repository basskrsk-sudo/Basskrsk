'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {makeBinding,validateBinding}=require('./reserve-club-binding');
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
