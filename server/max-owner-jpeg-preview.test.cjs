'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sendPrivateJpeg,previewDuplicateJpeg}=require('./max-owner-jpeg-preview.cjs');
const {handleMaxOwnerDiskInventory}=require('./max-owner-disk-inventory.cjs');
const raw=Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(1024,7)]);
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function fixture({chatType='dialog',chatId='88111',notReady=false,receiptChat='88111',unsafe=false,failSend=false,revokeAtUpload=false}={}){
 let allowed=true,sends=0;const calls=[];
 const fetchImpl=async(url,opt)=>{
  calls.push({url,method:opt.method,auth:opt.headers?.Authorization});
  assert.equal(opt.redirect,'error');
  if(url.endsWith('/chats/88111'))return json({chat_id:chatId,type:chatType,status:'active'});
  if(url.endsWith('/uploads?type=file'))return json({url:unsafe?'https://evil.invalid/api/upload.do':'https://fu.oneme.ru/api/upload.do?sig=fixture'});
  if(url.startsWith('https://fu.oneme.ru/')){
   assert.equal(opt.headers,undefined);
   const blob=opt.body.get('data');
   assert.equal(blob.type,'image/jpeg');assert.equal(blob.name,'hvostmarket-duplicate.jpg');
   assert.deepEqual(Buffer.from(await blob.arrayBuffer()),raw);
   if(revokeAtUpload)allowed=false;
   return json({token:'uploaded'});
  }
  assert.match(url,/messages\?chat_id=88111$/);sends++;
  const body=JSON.parse(opt.body);assert.deepEqual(body.attachments,[{type:'file',payload:{token:'uploaded'}}]);
  if(failSend)throw Error('uncertain');
  if(notReady&&sends===1)return json({code:'attachment.not.ready'},400);
  return json({message:{recipient:{chat_id:receiptChat,chat_type:'dialog'},body:{mid:'test',attachments:[{type:'file'}]}}});
 };
 return {calls,run:()=>sendPrivateJpeg({chatId:'88111',token:'test-token',raw,live:()=>allowed,signal:AbortSignal.timeout(5000)},{fetchImpl,sleep:async()=>{}})};
}
test('one original file goes only to the exact confirmed private dialog; no bot key at signed upload URL',async()=>{
 const f=fixture({notReady:true});assert.equal(await f.run(),true);
 assert.equal(f.calls.filter(c=>c.url.includes('/messages?')).length,2);
 assert.equal(f.calls.filter(c=>c.url.includes('fu.oneme.ru')).length,1);
});
test('group, wrong chat, untrusted upload target, revoked access and uncertain send fail closed',async()=>{
 for(const config of [{chatType:'chat'},{chatId:'99222'},{unsafe:true},{revokeAtUpload:true},{receiptChat:'99222'},{failSend:true}]){
  const f=fixture(config);assert.equal(await f.run(),false);
  if(config.chatType||config.chatId)assert.equal(f.calls.length,1);
  if(config.unsafe)assert.equal(f.calls.length,2);
  if(config.revokeAtUpload)assert.equal(f.calls.filter(c=>c.url.includes('/messages?')).length,0);
  if(config.failSend)assert.equal(f.calls.filter(c=>c.url.includes('/messages?')).length,1);
 }
});
test('preview is read-only and sends one representative only after selecting the expected group',async()=>{
 let selects=0,sends=0,allowed=true;
 const opts={source:'/tmp/db',chatId:'88111',token:'test',allow:()=>allowed,authorize:()=>true,
  select:async(root,source,live)=>{selects++;assert.equal(live(),true);return {archive:{raw}};},
  deliver:async x=>{sends++;assert.equal(x.chatId,'88111');assert.deepEqual(x.raw,raw);return true;}};
 assert.deepEqual(await previewDuplicateJpeg('/tmp/example',opts),{state:'sent'});
 assert.equal(selects,1);assert.equal(sends,1);
 assert.equal((await previewDuplicateJpeg('/tmp/example',{...opts,select:async()=>null})).state,'group_unconfirmed');
 assert.equal(sends,1);allowed=false;
 assert.equal((await previewDuplicateJpeg('/tmp/example',opts)).state,'blocked');assert.equal(selects,1);
});
test('MAX photo command uses only the linked private super-admin and the exact dialog ID',async()=>{
 const message={recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}};
 const database={rows:[{id:7,role:'super'}],prepare(){return {all:id=>id==='88111'?this.rows:[]};}};
 const replies=[],reply=async(...args)=>replies.push(args);let previews=0;
 const options={database,run:()=>assert.fail('wrong mode'),preview:async(identity,authorize)=>{
  previews++;assert.equal(identity.chatId,'88111');assert.equal(identity.userId,'99111');assert.equal(authorize(),true);return {state:'sent'};
 }};
 assert.equal((await handleMaxOwnerDiskInventory({...message,recipient:{chat_id:'88111',chat_type:'chat'}},'/diskplan photo',reply,options)).denied,true);
 assert.equal(previews,0);
 assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan photo',reply,options)).ok,true);
 assert.equal(previews,1);assert.equal(replies.length,0);
 database.rows=[];
 assert.equal((await handleMaxOwnerDiskInventory(message,'/diskplan photo',reply,options)).denied,true);
 assert.equal(previews,1);
});
