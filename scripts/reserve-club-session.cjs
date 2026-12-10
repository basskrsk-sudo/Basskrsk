'use strict';
// A single isolated, expiring synthetic MAX moderation session.
// The gateway sees only the webhook path. Exact raw actions are for IAM
// operators; no public payment routes, provider keys, or group sends.
const {ROUTE,preview,createWebhook,createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const {ledgerKey,sourceKey,createModerationRepository,createModeration,MAX_VERSION}=require('./reserve-club-moderation.cjs');
const {createStore}=require('./reserve-ydb-store.cjs');
const {sendReserveMaxNotification}=require('./build-emergency-payment.cjs');
const {validateBinding}=require('../server/reserve-club-binding');
const forbidden=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','RESERVE_RECONCILE_SECRET','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_MAX_BOT_TOKEN','EMERGENCY_MAX_PRIVATE_USER_ID','EMERGENCY_MAX_PRIVATE_BOT_ID'];
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function configuration(env,now){
 if(env.RESERVE_CLUB_SESSION_ONLY!=='1'||env.EMERGENCY_ENABLED!=='0'||env.EMERGENCY_EXPECT_TEST!=='1'||forbidden.some(k=>env[k]))throw Error('disabled_guard');
 const session=env.RESERVE_CLUB_SESSION,expires=Number(env.RESERVE_CLUB_EXPIRES);
 if(!/^[a-f0-9]{32}$/.test(session||'')||!Number.isSafeInteger(expires)||expires<=0||expires-now()>2*60*60*1000||!/^[A-Za-z0-9_-]{32,128}$/.test(env.RESERVE_CLUB_WEBHOOK_SECRET||''))throw Error('invalid_session');
 if(!/^grpcs:\/\/ydb\.serverless\.yandexcloud\.net:2135$/.test(env.RESERVE_YDB_ENDPOINT||'')||!/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||''))throw Error('invalid_database');
 const binding=validateBinding(JSON.parse(env.RESERVE_CLUB_BINDING||'null'));
 return {session,expires,binding,order:'EM-'+session,paymentId:'probe-'+session,claim:'test:club:session:preview:'+session,noticeClaim:'test:club:session:notice:'+session,secret:env.RESERVE_CLUB_WEBHOOK_SECRET,token:env.RESERVE_CLUB_MAX_TOKEN};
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
   const allowed=new Set([sourceKey(c.paymentId,true),c.claim,c.noticeClaim,...Array.from({length:MAX_VERSION+1},(_,i)=>ledgerKey(c.order,true,i))]);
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
     async claim(kind='preview'){
       const key=kind==='preview'?c.claim:kind==='notice'?c.noticeClaim:null;
       if(!key)throw Error('scope');
       try{
         await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':key,'$value':JSON.stringify({test:true,at:Date.now()})});
         return true;
       }catch(e){if(![e?.constructor?.status,e?.code,e?.status].includes(400120)||!await exists(key))throw e;return false;}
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
     if(Buffer.byteLength(input)>256)return json(400,{ok:false});
     try{input=JSON.parse(input);}catch{return json(400,{ok:false});}
   }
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
       if(!['reserve-club-session-readiness','reserve-club-session-seed','reserve-club-session-start','reserve-club-session-status','reserve-club-session-notice-smoke'].includes(input.action))return json(400,{ok:false});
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
       if(input.action==='reserve-club-session-notice-smoke'){
         // Same checkout transport, fixed synthetic content, exact bound private administrator.
         if(!await max.verify())return json(409,{ok:false,test:true,stage:'notice_identity'});
         if(!await resource.claim('notice'))return json(409,{ok:false,test:true,stage:'notice_claimed'});
         const recipient=c.binding.reviewer;
         const delivered=await sendReserveMaxNotification('paid',{point:'Тестовая точка',advisor:'Тестовый грумер',items:'Тестовый товар × 1',amount:'1.00',code:'TEST-RESERVE-MAX',test:true},{
           EMERGENCY_MAX_BOT_TOKEN:c.token,EMERGENCY_MAX_CHAT_ID:recipient.chatId,
           EMERGENCY_MAX_PRIVATE_USER_ID:recipient.userId,EMERGENCY_MAX_PRIVATE_BOT_ID:recipient.botId
         },transport);
         return json(delivered?200:503,{ok:delivered,test:true,notice:delivered,privateDialog:true});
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
module.exports={handler:createHandler(),createHandler,gateway};
