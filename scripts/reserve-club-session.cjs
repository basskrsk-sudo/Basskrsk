'use strict';
// A single isolated, expiring synthetic MAX moderation session.
// The gateway sees only the webhook path. Exact raw actions are for IAM
// operators; no public payment routes, provider keys, or group sends.
const {ROUTE,preview,createWebhook,createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const {ledgerKey,sourceKey,createModerationRepository,createModeration,MAX_VERSION}=require('./reserve-club-moderation.cjs');
const {createStore}=require('./reserve-ydb-store.cjs');
const {validateBinding}=require('../server/reserve-club-binding');
const {timingSafeEqual}=require('node:crypto');
const forbidden=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','RESERVE_RECONCILE_SECRET','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_MAX_BOT_TOKEN'];
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function configuration(env,now){
 if(env.RESERVE_CLUB_SESSION_ONLY!=='1'||env.EMERGENCY_ENABLED!=='0'||env.EMERGENCY_EXPECT_TEST!=='1'||forbidden.some(k=>env[k]))throw Error('disabled_guard');
 const session=env.RESERVE_CLUB_SESSION,expires=Number(env.RESERVE_CLUB_EXPIRES);
 if(!/^[a-f0-9]{32}$/.test(session||'')||!Number.isSafeInteger(expires)||expires<=0||expires-now()>2*60*60*1000||!/^[A-Za-z0-9_-]{32,128}$/.test(env.RESERVE_CLUB_WEBHOOK_SECRET||''))throw Error('invalid_session');
 if(!/^grpcs:\/\/ydb\.serverless\.yandexcloud\.net:2135$/.test(env.RESERVE_YDB_ENDPOINT||'')||!/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||''))throw Error('invalid_database');
 const binding=validateBinding(JSON.parse(env.RESERVE_CLUB_BINDING||'null'));
 const operatorKey=env.RESERVE_CLUB_OPERATOR_KEY;
 if(operatorKey!==undefined&&(!/^[A-Za-z0-9_-]{32,128}$/.test(operatorKey)||operatorKey===env.RESERVE_CLUB_WEBHOOK_SECRET))throw Error('invalid_operator_key');
 return {session,expires,binding,operatorKey,order:'EM-'+session,paymentId:'probe-'+session,claim:'test:club:session:preview:'+session,secret:env.RESERVE_CLUB_WEBHOOK_SECRET,token:env.RESERVE_CLUB_MAX_TOKEN};
}
// IAM-only, session-bound MAX subscription control. Never a general proxy.
// Only the two pinned URLs are accepted. Mutations also require a currently
// working primary webhook credential, which is not stored or returned.
const MAX_API='https://platform-api2.max.ru/subscriptions';
const PRIMARY=new URL('https://хвостмаркет.рф/api/max/webhook').href;
const RESERVE='https://d5du01fdrtiekem612qo.xxg4zr82.apigw.yandexcloud.net/api/reserve-club/max-webhook';
const REQUIRED=['bot_started','message_created','message_callback'];
const CONTROL='reserve-club-session-subscription';
function safeEqual(a,b){
 if(typeof a!=='string'||typeof b!=='string'||a.length>256)return false;
 const l=Buffer.from(a),r=Buffer.from(b);
 return l.length===r.length&&timingSafeEqual(l,r);
}
function eventTypes(value){
 if(value==null)return null;
 if(!Array.isArray(value)||value.length>60||value.some(t=>typeof t!=='string'||!/^[a-z_]{1,60}$/.test(t)))throw Error('invalid_types');
 return value.length?[...new Set(value)].sort():null;
}
function complete(types){return types===null||REQUIRED.every(t=>types.includes(t));}
async function control(input,c,transport,now){
 const operation=input.operation;
 const keys=['action','operation','operatorKey','mainSecret',...(operation==='restore'?['updateTypes']:[])].sort().join(',');
 if(Object.keys(input).sort().join(',')!==keys||!['list','verify','attach','restore','detach'].includes(operation))return json(400,{ok:false,stage:'control_scope'});
 if(!c.operatorKey||!safeEqual(input.operatorKey,c.operatorKey)||typeof input.mainSecret!=='string'||!/^[A-Za-z0-9_-]{5,256}$/.test(input.mainSecret)||safeEqual(input.mainSecret,c.secret))
   return json(401,{ok:false,stage:'control_auth'});
 if(operation==='attach'&&c.expires-now()<360000)return json(409,{ok:false,stage:'expired'});
 let stage='cloud_max_request';
 async function api(method,body){
   const url=method==='DELETE'?MAX_API+'?url='+encodeURIComponent(RESERVE):MAX_API;
   const response=await transport(url,{method,headers:{Authorization:c.token,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)}),redirect:'error',signal:AbortSignal.timeout(6000)});
   if(!response.ok)throw Error('max_http');
   const result=await response.json();
   if(!result||typeof result!=='object'||Array.isArray(result))throw Error('max_response');
   return result;
 }
 async function list(){
   const result=await api('GET'),rows=result.subscriptions;
   if(!Array.isArray(rows)||rows.length>2)throw Error('unexpected_subscriptions');
   const seen=new Set();
   return rows.map(row=>{
     if(!row||![PRIMARY,RESERVE].includes(row.url)||seen.has(row.url))throw Error('unexpected_subscriptions');
     seen.add(row.url);
     return {url:row.url,update_types:eventTypes(row.update_types)};
   });
 }
 async function verify(){
   stage='primary_verify';
   const response=await transport(PRIMARY,{method:'POST',headers:{'X-Max-Bot-Api-Secret':input.mainSecret,'Content-Type':'application/json'},body:JSON.stringify({update_type:'reserve_subscription_preflight_noop'}),redirect:'error',signal:AbortSignal.timeout(6000)});
   if(!response.ok)return false;
   return (await response.json())?.ok===true;
 }
 try{
   if(operation==='list')return json(200,{ok:true,test:true,subscriptions:await list()});
   if(operation==='verify')return json(200,{ok:true,test:true,verified:await verify()});
   // The original credential is verified again immediately before every
   // subscription mutation, including rollback. No arbitrary URLs or tokens.
   if(!await verify())return json(409,{ok:false,stage:'primary_verify'});
   stage='cloud_max_request';
   const rows=await list(),primary=rows.find(x=>x.url===PRIMARY),reserve=rows.find(x=>x.url===RESERVE);
   if(operation==='attach'){
     if(!primary||!complete(primary.update_types)||reserve||rows.length!==1)return json(409,{ok:false,stage:'control_scope'});
     const result=await api('POST',{url:RESERVE,update_types:['message_callback'],secret:c.secret});
     return json(200,{ok:true,test:true,success:result.success===true});
   }
   if(operation==='restore'){
     const types=eventTypes(input.updateTypes);
     if(!complete(types))return json(409,{ok:false,stage:'control_scope'});
     if(primary)return json(200,{ok:true,test:true,success:JSON.stringify(primary.update_types)===JSON.stringify(types)});
     const result=await api('POST',{url:PRIMARY,secret:input.mainSecret,...(types===null?{}:{update_types:types})});
     return json(200,{ok:true,test:true,success:result.success===true});
   }
   // Detach can be used after expiry, but never when the primary is absent.
   if(!primary||!complete(primary.update_types))return json(409,{ok:false,stage:'control_scope'});
   if(!reserve)return json(200,{ok:true,test:true,success:true});
   const result=await api('DELETE');
   return json(200,{ok:true,test:true,success:result.success===true});
 }catch{return json(503,{ok:false,stage});}
}
async function connect(env,c){
 const {Driver,TokenAuthService,TypedValues,TypedData}=require('ydb-sdk');
 const response=await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',{headers:{'Metadata-Flavor':'Google'},redirect:'error',signal:AbortSignal.timeout(2000)});
 if(!response.ok)throw Error('metadata');
 const token=await response.json();
 if(typeof token.access_token!=='string'||!Number.isFinite(token.expires_in))throw Error('metadata');
 const driver=new Driver({endpoint:env.RESERVE_YDB_ENDPOINT,database:env.RESERVE_YDB_DATABASE,authService:new TokenAuthService(token.access_token)});
 try{
   if(!await driver.ready(3500))throw Error('database');
   const pool=driver.tableClient,typed=TypedValues;
   const repository=createModerationRepository(pool,typed,set=>TypedData.createNativeObjects(set),{testNamespace:true});
   const moderation=createModeration({repository,groups:c.binding.groups});
   const store=createStore(pool,typed,{testNamespace:true});
   const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
   const allowed=new Set([sourceKey(c.paymentId,true),c.claim,...Array.from({length:MAX_VERSION+1},(_,i)=>ledgerKey(c.order,true,i))]);
   async function exists(key){
     if(!allowed.has(key))throw Error('scope');
     const r=await query('DECLARE $key AS Utf8; SELECT event_key FROM reserve_events WHERE event_key=$key;',{'$key':key});
     const rows=r?.resultSets?.[0]?.rows;
     if(!Array.isArray(rows)||rows.length>1)throw Error('read');
     return rows.length===1;
   }
   return {testNamespace:true,moderation:{
       get:order=>order===c.order?moderation.get(order):Promise.resolve(null),
       decide:(order,...args)=>{if(order!==c.order)throw Error('scope');return moderation.decide(order,...args);}
     },
     async seed(){
       await store.insertIfAbsent('paid:'+c.paymentId,{key:'paid:'+c.paymentId,paymentId:c.paymentId,order:c.order,pointId:'synthetic-point',partnerId:null,amount:'1.00',items:[['synthetic',1,100]],catalogVersion:'0'.repeat(24)});
       return (await moderation.ensureDraft(c.paymentId)).draft;
     },
     async claim(){
       try{
         await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':c.claim,'$value':JSON.stringify({test:true,at:Date.now()})});
         return true;
       }catch(e){if(![e?.constructor?.status,e?.code,e?.status].includes(400120)||!await exists(c.claim))throw e;return false;}
     },
     async cleanup(){
       // No session requests can still be active after expiry plus grace.
       for(const key of allowed)await query('DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',{'$key':key});
       for(const key of allowed)if(await exists(key))throw Error('cleanup');
       return true;
     },
     close:()=>driver.destroy()};
 }catch(e){try{await driver.destroy();}catch{}throw e;}
}
function createHandler({env=process.env,now=Date.now,open=c=>connect(env,c),transport=fetch}={}){
 return async event=>{
   let c;
   try{c=configuration(env,now);}catch{return json(503,{ok:false,stage:'configuration'});}
   let input=event;
   if(typeof input==='string'){
     if(Buffer.byteLength(input)>2048)return json(400,{ok:false});
     try{input=JSON.parse(input);}catch{return json(400,{ok:false});}
   }
   // Gateway requests always carry an HTTP envelope. Never parse their body
   // as an IAM operator command. Only the exact top-level action is allowed.
   if(input&&typeof input==='object'&&!Array.isArray(input)&&input.action===CONTROL)
     return control(input,c,transport,now);
   const expired=now()>=c.expires;
   const raw=input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===1&&typeof input.action==='string';
   let resource;
   try{
     if(raw&&input.action==='reserve-club-session-cleanup'){
       if(now()<c.expires+60000)return json(409,{ok:false,stage:'session_active'});
       resource=await open(c);
       if(resource?.testNamespace!==true)throw Error('scope');
       return json(200,{ok:await resource.cleanup()===true,test:true});
     }
     if(expired&&raw)return json(503,{ok:false,stage:'expired'});
     const max=createPrivateTransport({token:c.token,reviewer:c.binding.reviewer,transport});
     if(raw){
       if(!['reserve-club-session-readiness','reserve-club-session-seed','reserve-club-session-start','reserve-club-session-status'].includes(input.action))return json(400,{ok:false});
       resource=await open(c);
       if(resource?.testNamespace!==true)throw Error('scope');
       if(input.action==='reserve-club-session-readiness'){
         const verified=await max.verify();
         await resource.moderation.get(c.order);
         return json(verified?200:503,{ok:verified,test:true,privateDialog:verified,ydb:true});
       }
       if(input.action==='reserve-club-session-status'){
         const d=await resource.moderation.get(c.order);
         return json(200,{ok:true,test:true,state:d?.state??'not_created',version:d?.version??null});
       }
       // Only an explicit IAM operator action may create this synthetic draft.
       const draft=await resource.seed();
       if(draft.test!==true||draft.source.order!==c.order)throw Error('scope');
       if(input.action==='reserve-club-session-seed')return json(200,{ok:true,test:true,order:c.order,state:draft.state});
       if(draft.state!=='pending'||!await max.verify())return json(409,{ok:false,test:true,stage:'preview_not_ready'});
       // Durable one-shot claim. Do not retry an uncertain private send blindly.
       if(!await resource.claim())return json(409,{ok:false,test:true,stage:'preview_claimed'});
       const delivered=await max.deliver(preview(draft))===true;
       return json(delivered?200:503,{ok:delivered,test:true,preview:delivered});
     }
     // The webhook opens no database connection for unrelated MAX events.
     // Confirm the human identity before accepting state changes, not only
     // before sending a reply. This remains a test-only scoped receiver.
     const receive=createWebhook({enabled:true,secret:c.secret,reviewer:c.binding.reviewer,now,scopeOrder:c.order,expiresAt:c.expires,
       open:async()=>{if(!await max.verify())throw Error('identity');return open(c);},
       deliver:result=>max.deliver(result),ack:(id,text)=>max.ack(id,text)});
     return receive(input);
   }catch{return json(503,{ok:false,stage:'session'});}
   finally{try{await resource?.close?.();}catch{}}
 };
}
function gateway(functionId,serviceAccount){
 if(![functionId,serviceAccount].every(v=>typeof v==='string'&&/^[a-z0-9]{20}$/.test(v)))throw Error('invalid_gateway');
 return {openapi:'3.0.0',info:{title:'HvostMarket reserve MAX synthetic session',version:'1.0.0'},paths:{[ROUTE]:{post:{
   operationId:'reserveMaxWebhook',responses:{'200':{description:'Authenticated MAX event'},'400':{description:'Invalid request'},'401':{description:'Unauthorized'},'503':{description:'Unavailable'}},
   'x-yc-apigateway-integration':{type:'cloud_functions',function_id:functionId,tag:'club-session',service_account_id:serviceAccount,payload_format_version:'1.0'}
 }}}};
}
module.exports={handler:createHandler(),createHandler,gateway,PRIMARY,RESERVE,CONTROL};
