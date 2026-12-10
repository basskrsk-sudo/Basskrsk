'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler,gateway}=require('./reserve-club-session.cjs');
const {ROUTE}=require('./reserve-club-max-ingress.cjs');
const {createModeration,sourceKey,ledgerKey}=require('./reserve-club-moderation.cjs');
const start=1800000000000,session='a'.repeat(32),order='EM-'+session,paymentId='probe-'+session;
const reviewer={chatId:'-701',userId:'702',botId:'703'},groups={telegram:'-101',max:'-102'};
const secret='synthetic_webhook_secret_1234567890';
const env={RESERVE_CLUB_SESSION_ONLY:'1',EMERGENCY_ENABLED:'0',EMERGENCY_EXPECT_TEST:'1',RESERVE_CLUB_SESSION:session,RESERVE_CLUB_EXPIRES:String(start+3600000),RESERVE_CLUB_WEBHOOK_SECRET:secret,RESERVE_CLUB_MAX_TOKEN:'synthetic-token',RESERVE_CLUB_BINDING:JSON.stringify({reviewer,groups}),RESERVE_YDB_ENDPOINT:'grpcs://ydb.serverless.yandexcloud.net:2135',RESERVE_YDB_DATABASE:'/ru-central1/'+'b'.repeat(20)+'/etn61avdo771bma82st2'};
const body=r=>JSON.parse(r.body);
function fixture(delta={}){
 let clock=start,opens=0,closes=0,claimed=new Set(),source=null,cleaned=false,failSend=false,human=702;
 const rows=new Map(),calls=[];
 const repository={testNamespace:true,getPaid:async id=>id===paymentId?source:null,read:async o=>[...rows.entries()].filter(([k])=>k.startsWith(ledgerKey(o,true,0).slice(0,-2))).sort(([a],[b])=>a.localeCompare(b)).map(([key,record])=>({key,record})),insert:async(o,v,r)=>{const k=ledgerKey(o,true,v);if(rows.has(k))return false;rows.set(k,r);return true;}};
 const moderation=createModeration({repository,groups,now:()=>clock});
 const resource={testNamespace:true,moderation:{get:o=>o===order?moderation.get(o):Promise.resolve(null),decide:(o,...a)=>{assert.equal(o,order);return moderation.decide(o,...a);}},seed:async()=>{
   source??={key:sourceKey(paymentId,true),paymentId,order,pointId:'test-point',partnerId:null,amount:'1.00',items:[['test',1,100]],catalogVersion:'0'.repeat(24),test:true};
   return (await moderation.ensureDraft(paymentId)).draft;
 },claim:async(kind='preview')=>{if(claimed.has(kind))return false;claimed.add(kind);return true;},cleanup:async()=>{rows.clear();source=null;cleaned=true;return true;},close:async()=>{closes++;}};
 const transport=async(url,opt)=>{
   calls.push({url,opt});
   let value;
   if(url.endsWith('/me'))value={user_id:703,is_bot:true};
   else if(url.endsWith('/chats/-701'))value={type:'dialog',status:'active',chat_id:-701,dialog_with_user:{user_id:human,is_bot:false}};
   else if(url.endsWith('/messages?chat_id=-701')){
     if(failSend)throw Error('uncertain');
     value={message:{body:{mid:'test-mid'},recipient:{chat_id:-701,chat_type:'dialog',user_id:702}}};
   }else if(url.includes('/answers?callback_id='))value={success:true};
   else throw Error('unexpected_path');
   return {ok:true,json:async()=>value};
 };
 const handle=createHandler({env:{...env,...delta},now:()=>clock,open:async()=>{opens++;return resource;},transport});
 const raw=action=>handle({action:'reserve-club-session-'+action});
 const callback=(action,rev,code=order)=>({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify({update_type:'message_callback',callback:{timestamp:clock,callback_id:'test-callback',payload:'rclub:'+action+':'+code+':'+rev,user:{user_id:702,is_bot:false}},message:{sender:{user_id:703,is_bot:true},recipient:{chat_id:-701,user_id:702,chat_type:'dialog'},body:{mid:'test-mid'}}})});
 return {raw,handle,callback,calls,moderation,counts:()=>({opens,closes,cleaned}),advance:ms=>clock+=ms,fail:()=>failSend=true,changeHuman:()=>human=999};
}
test('readiness and seed use only the synthetic namespace and never send',async()=>{
 const f=fixture();
 assert.deepEqual(body(await f.raw('readiness')),{ok:true,test:true,privateDialog:true,ydb:true});
 assert.equal(body(await f.raw('status')).state,'not_created');
 assert.deepEqual(body(await f.raw('seed')),{ok:true,test:true,order,state:'pending'});
 assert.equal(body(await f.raw('seed')).order,order);
 assert.equal(body(await f.raw('status')).version,0);
 assert.ok(f.calls.every(c=>c.opt.method==='GET'));
 assert.equal(f.counts().opens,f.counts().closes);
});
test('start sends exactly one private synthetic preview across concurrent invocations',async()=>{
 const f=fixture(),results=await Promise.all([f.raw('start'),f.raw('start'),f.raw('start')]);
 assert.equal(results.filter(r=>r.statusCode===200).length,1);
 assert.equal(results.filter(r=>r.statusCode===409).length,2);
 const sends=f.calls.filter(c=>c.opt.method==='POST');
 assert.equal(sends.length,1);assert.ok(sends[0].url.endsWith('/messages?chat_id=-701'));
 const message=JSON.parse(sends[0].opt.body);assert.match(message.text,/^ТЕСТ/);assert.match(message.text,/Публикация в группы пока не включена/);
 assert.equal(message.attachments[0].payload.buttons.length,3);
});
test('ambiguous preview delivery does not cause a second send',async()=>{
 const f=fixture();f.fail();
 assert.equal((await f.raw('start')).statusCode,503);
 assert.equal(body(await f.raw('start')).stage,'preview_claimed');
 assert.equal(f.calls.filter(c=>c.opt.method==='POST').length,1);
});
test('only the configured session order is actionable; authenticated callback persists decision',async()=>{
 const f=fixture();await f.raw('seed');const draft=await f.moderation.get(order);
 const unknown=await f.handle(f.callback('approve',draft.revision,'EM-'+'c'.repeat(32)));
 assert.equal(body(unknown).ignored,true);assert.equal((await f.moderation.get(order)).state,'pending');
 const valid=await f.handle(f.callback('approve',draft.revision));
 assert.equal(body(valid).replied,true);assert.equal(body(await f.raw('status')).state,'approved');
 assert.equal((await f.moderation.get(order)).version,1);
 await f.handle(f.callback('reject',draft.revision));
 assert.equal(body(await f.raw('status')).state,'approved');
 assert.ok(f.calls.filter(c=>c.opt.method==='POST').every(c=>c.url.includes('chat_id=-701')||c.url.includes('/answers?')));
});
test('revoked dialog identity blocks all callback state changes',async()=>{
 const f=fixture();await f.raw('seed');const draft=await f.moderation.get(order);f.changeHuman();
 assert.equal((await f.handle(f.callback('approve',draft.revision))).statusCode,503);
 assert.equal((await f.moderation.get(order)).state,'pending');
});
test('expired session rejects all except explicit cleanup after a grace period',async()=>{
 const f=fixture();await f.raw('seed');
 assert.equal((await f.raw('cleanup')).statusCode,409);
 const draft=await f.moderation.get(order);
 f.advance(3600000);
 assert.equal(body(await f.handle(f.callback('approve',draft.revision))).ignored,true);
 assert.equal((await f.moderation.get(order)).state,'pending');
 assert.equal(body(await f.raw('start')).stage,'expired');
 assert.equal((await f.raw('cleanup')).statusCode,409);
 f.advance(60000);
 assert.deepEqual(body(await f.raw('cleanup')),{ok:true,test:true});
 assert.equal(f.counts().cleaned,true);
 assert.equal(await f.moderation.get(order),null);
});
test('invalid settings and gateway raw-action injection fail closed',async()=>{
 for(const delta of [{EMERGENCY_ENABLED:'1'},{EMERGENCY_EXPECT_TEST:'0'},{YOOKASSA_SECRET_KEY:'synthetic'},{RESERVE_CLUB_BINDING:'[]'},{RESERVE_CLUB_SESSION:'not-a-session'},{RESERVE_CLUB_EXPIRES:'0'},{RESERVE_YDB_DATABASE:'/unexpected'}]){
   const f=fixture(delta);assert.equal((await f.raw('start')).statusCode,503);assert.equal(f.counts().opens,0);
 }
 const f=fixture();
 for(const event of [{httpMethod:'POST',path:ROUTE,body:JSON.stringify({action:'reserve-club-session-start'})},{action:'reserve-club-session-start',order:'EM-'+'b'.repeat(32)}]){
   assert.ok([400,401].includes((await f.handle(event)).statusCode));
 }
 assert.equal(f.counts().opens,0);
 const spec=gateway('a'.repeat(20),'b'.repeat(20));
 assert.deepEqual(Object.keys(spec.paths),[ROUTE]);assert.deepEqual(Object.keys(spec.paths[ROUTE]),['post']);
 assert.throws(()=>gateway('bad','b'.repeat(20)));
});

test('one actual-transport synthetic technical notice is private, separate from drafts, and claimed once',async()=>{
 const f=fixture();
 const results=await Promise.all([f.raw('notice-smoke'),f.raw('notice-smoke')]);
 assert.equal(results.filter(x=>x.statusCode===200).length,1);
 assert.equal(results.filter(x=>x.statusCode===409).length,1);
 const sends=f.calls.filter(c=>c.opt.method==='POST');
 assert.equal(sends.length,1);assert.ok(sends[0].url.endsWith('/messages?chat_id=-701'));
 const message=JSON.parse(sends[0].opt.body);assert.match(message.text,/^ТЕСТ — /);assert.match(message.text,/Не является реальной продажей/);assert.equal(message.attachments,undefined);
 assert.equal(body(await f.raw('status')).state,'not_created');
 assert.equal((await f.raw('start')).statusCode,200);
});
test('revoked identity, ambiguous delivery, and public raw notice injection cannot send or replay',async()=>{
 const f=fixture();f.changeHuman();
 assert.equal(body(await f.raw('notice-smoke')).stage,'notice_identity');
 assert.equal(f.calls.filter(c=>c.opt.method==='POST').length,0);
 const g=fixture();g.fail();
 assert.equal((await g.raw('notice-smoke')).statusCode,503);
 assert.equal(body(await g.raw('notice-smoke')).stage,'notice_claimed');
 assert.equal(g.calls.filter(c=>c.opt.method==='POST').length,1);
 const h=fixture();
 await h.handle({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify({action:'reserve-club-session-notice-smoke'})});
 assert.equal(h.calls.filter(c=>c.opt.method==='POST').length,0);
});
