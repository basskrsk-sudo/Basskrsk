'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {ROUTE,createWebhook,createPublicHelp,createHelpClaim,createHelpTransport,helpText}=require('./reserve-failover-max.cjs');
const now=1800000000000,secret='a'.repeat(64),reviewer={chatId:'-701',userId:'702',botId:'703'};
function message(text='/reserve_pay',patch={}){
 return {update_type:'message_created',message:{timestamp:now,sender:{user_id:800,is_bot:false},recipient:{chat_id:-801,chat_type:'dialog',user_id:703},body:{mid:'fixture',text},...patch}};
}
function fixture(status={telemetryFresh:true,target:'reserve',reserveReady:true}){
 const seen=new Set(),out=[];let reads=0,claims=0;
 const help=createPublicHelp({botId:'703',now:()=>now,claim:async x=>{claims++;const k=x.chat+':'+Math.floor(x.at/60000);if(seen.has(k))return false;seen.add(k);return true;},status:async()=>{reads++;return status;},deliver:async(x,text)=>{out.push({x,text});return true;}});
 const options={enabled:true,active:true,secret,reviewer,controller:{status:async()=>a.fail('owner status'),setMode:async()=>a.fail('mode change')},verify:async()=>a.fail('owner verify'),deliver:async()=>a.fail('owner deliver'),now:()=>now};
 const h=createWebhook({...options,publicHelp:help});
 const send=(u,patch={})=>h({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify(u),...patch});
 return {send,out,reads:()=>reads,claims:()=>claims,options};
}
test('customer help is opt-in; authenticates before invoking, never enters owner handling',async()=>{
 const f=fixture();
 const disabled=createWebhook(f.options);
 a.deepEqual(JSON.parse((await disabled({httpMethod:'POST',path:ROUTE,headers:{'X-Max-Bot-Api-Secret':secret},body:JSON.stringify(message())})).body),{ok:true,ignored:true});
 a.equal((await f.send(message(),{headers:{}})).statusCode,401);
 a.equal((await f.send(message(),{headers:{'X-Max-Bot-Api-Secret':secret},multiValueHeaders:{'X-Max-Bot-Api-Secret':[secret,'bad']}})).statusCode,401);
 a.equal(f.claims(),0);
 a.deepEqual(JSON.parse((await f.send(message())).body),{ok:true,replied:true});
 a.match(f.out[0].text,/https:\/\/pay\.хвостмаркет\.рф/);
 a.match(f.out[0].text,/не оплачивайте повторно/);
 a.deepEqual(JSON.parse((await f.send(message('/reserve_help'))).body),{ok:true,limited:true});
 a.equal(f.reads(),1);a.equal(f.out.length,1);
});
test('reject groups, bot messages, forged recipients, stale events, forwarded content and malformed ids',async()=>{
 const f=fixture();
 for(const u of [message('/reserve_pay',{recipient:{chat_id:-801,chat_type:'chat',user_id:703}}),message('/reserve_pay',{sender:{user_id:800,is_bot:true}}),message('/reserve_pay',{recipient:{chat_id:-801,chat_type:'dialog',user_id:704}}),message('/reserve_pay',{timestamp:now-120001}),message('/reserve_pay',{timestamp:now+5001}),message('/reserve_pay',{link:{}}),message('/reserve_pay',{sender:{user_id:'9007199254740992',is_bot:false}}),{...message(),chat_id:-999}]){
   a.deepEqual(JSON.parse((await f.send(u)).body),{ok:true,ignored:true});
 }
 a.equal(f.claims(),0);
});
test('only a fresh verified route produces a payment link; never confirms payment',()=>{
 for(const s of [null,{}, {telemetryFresh:false,target:'reserve',reserveReady:true},{telemetryFresh:true,target:'hold',reserveReady:true},{telemetryFresh:true,target:'reserve',reserveReady:false},{telemetryFresh:true,target:'main',mainHealthy:false}]){
   const text=helpText(s,'/reserve_help');a.doesNotMatch(text,/https:\/\//);a.match(text,/не подтверждён/);
 }
 a.match(helpText({telemetryFresh:true,target:'main',mainHealthy:true},'/reserve_pay'),/https:\/\/хвостмаркет\.рф/);
 a.doesNotMatch(helpText({telemetryFresh:true,target:'main',mainHealthy:true},'/reserve_pay'),/pay\.хвостмаркет/);
});
test('ambiguous send is not replayed; a lost claim response never sends',async()=>{
 let claimed=false,attempts=0;
 const help=createPublicHelp({botId:'703',now:()=>now,claim:async()=>{if(claimed)return false;claimed=true;return true;},status:async()=>{throw Error('offline');},deliver:async(_a,text)=>{attempts++;a.doesNotMatch(text,/https:\/\//);throw Error('ambiguous');}});
 a.deepEqual(await help(message()),{ok:true,replied:false});
 a.deepEqual(await help(message()),{ok:true,limited:true});a.equal(attempts,1);
 const broken=createPublicHelp({botId:'703',now:()=>now,claim:async()=>{throw Error('db');},status:async()=>a.fail('status'),deliver:async()=>a.fail('send')});
 a.deepEqual(await broken(message()),{ok:false,stage:'customer_help'});
});
test('fixed ring uses exact conditional updates, no raw chat or message and no duplicate winner',async()=>{
 const rows=new Map(),calls=[];
 const pool={withSessionRetry:async fn=>fn({executeQuery:async(sql,p)=>{
   calls.push({sql,p});
   if(sql.includes('SELECT'))return {resultSets:[{rows:rows.has(p.$k)?[{v:rows.get(p.$k)}]:[]}]};
   if(sql.includes('INSERT')){if(rows.has(p.$k))throw Object.assign(Error('dup'),{code:400120});rows.set(p.$k,p.$v);return {};}
   if(sql.includes('UPDATE')){if(rows.get(p.$k)===p.$old)rows.set(p.$k,p.$v);return {};}
   a.fail('unexpected SQL');
 }})};
 const claim=createHelpClaim(pool,{utf8:v=>v},s=>s.rows,secret);
 const input={chat:'-801',at:now};
 a.equal((await Promise.all([claim(input),claim(input)])).filter(Boolean).length,1);
 a.equal(await claim(input),false);
 for(let m=1;m<=16;m++)for(let u=1;u<=24;u++)await claim({chat:String(-1000-u),at:now+m*60000});
 a.ok(rows.size<=128);
 a.equal(await claim(input),false);
 for(const [k,v] of rows){a.match(k,/^control:reserve:customer-help:v1:[0-7]:(?:[0-9]|1[0-5])$/);a.match(v,/^\d+:[a-f0-9]{32}$/);}
 a.ok(calls.every(({sql,p})=>!sql.includes('DELETE')&&!Object.values(p).includes('-801')));
});
test('MAX transport verifies actual bot and dialog before one bounded reply',async()=>{
 const action={chat:'-801',user:'800'},calls=[];
 let valid=true;
 const transport=async(url,options)=>{
   calls.push({url,options});a.equal(options.redirect,'error');
   const p=new URL(url);a.equal(p.origin,'https://platform-api2.max.ru');
   const result=p.pathname==='/me'?{is_bot:true,user_id:703}:p.pathname==='/chats/-801'?{type:'dialog',status:'active',chat_id:-801,dialog_with_user:{user_id:valid?800:999,is_bot:false}}:{message:{body:{mid:'sent'},recipient:{chat_type:'dialog',chat_id:-801,user_id:800}}};
   return {ok:true,json:async()=>result};
 };
 const deliver=createHelpTransport({token:'test-token',botId:'703',transport});
 a.equal(await deliver(action,'test'),true);a.equal(calls.filter(x=>x.options.method==='POST').length,1);
 valid=false;a.equal(await deliver(action,'test'),false);a.equal(calls.filter(x=>x.options.method==='POST').length,1);
});
