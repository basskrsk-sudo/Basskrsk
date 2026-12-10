'use strict';
// Manual only. New independent links; original incident routes remain pinned.
// Never writes DNS, creates payments, or registers a MAX subscription.
const {randomBytes}=require('node:crypto');
const {route}=require('./reserve-qr-redirect.cjs');
const {getDriver}=require('./reserve-cloud-entry.cjs');
const {createRepository,heartbeatReady}=require('./reserve-failover-control.cjs');
const {probe,PROBES}=require('./reserve-health-observer.cjs');
const {CATALOG_BUCKET,resolveCatalog,validateRemoteCatalog,maxNotificationConfig}=require('./build-emergency-payment.cjs');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const {createWebhook,ROUTE}=require('./reserve-failover-max.cjs');
const MAIN=new URL('https://хвостмаркет.рф').origin,PAY=new URL('https://pay.хвостмаркет.рф').origin;
const HB='maintenance:reserve:timer:v1',TRACE='maintenance:reserve:timer-trace:v2';
const MODES=new Set(['force_main','force_reserve']),int=n=>Number.isSafeInteger(n)&&n>=0;
const need=ok=>{if(!ok)throw Error('manual_router_guard');};
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
const unavailable=()=>({statusCode:503,headers:{'Cache-Control':'no-store','Content-Type':'text/plain; charset=utf-8','Retry-After':'60'},body:'Маршрут временно недоступен. Резервная оплата: https://pay.хвостмаркет.рф. Не повторяйте уже начатый платёж.'});
function configuration(env){
 const c=maxNotificationConfig(env);
 need(env.RESERVE_MANUAL_ROUTER==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||'')&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET&&/^[a-f0-9]{64}$/.test(env.RESERVE_MANUAL_SECRET||'')&&!!c?.privateIdentity&&
 !['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','RESERVE_RECONCILE_SECRET','EMERGENCY_TELEGRAM_BOT_TOKEN'].some(k=>env[k]!==undefined));
 return {token:c.token,reviewer:{chatId:c.chat,userId:c.privateIdentity.user,botId:c.privateIdentity.bot},secret:env.RESERVE_MANUAL_SECRET};
}
async function openResource(testId){
 const driver=await getDriver(),{TypedValues:typed,TypedData}=require('ydb-sdk'),pool=driver.tableClient,decode=set=>TypedData.createNativeObjects(set);
 return {testNamespace:testId!==undefined,repo:createRepository(pool,typed,decode,testId===undefined?{live:true}:{testId}),async maintenance(){
   const r=await pool.withSessionRetry(s=>s.executeQuery('DECLARE $h AS Utf8; DECLARE $t AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key IN ($h,$t);',{'$h':typed.utf8(HB),'$t':typed.utf8(TRACE)}));
   const set=r?.resultSets?.[0];need(Array.isArray(set?.rows)&&set.rows.length<=2&&!set.truncated);
   const rows=decode(set);need(Array.isArray(rows)&&rows.length===set.rows.length&&new Set(rows.map(r=>r.k)).size===rows.length);
   const found=new Map(rows.map(r=>{need([HB,TRACE].includes(r.k)&&typeof r.v==='string'&&r.v.length<=2048);return [r.k,JSON.parse(r.v)];}));
   return {heartbeat:found.get(HB),trace:found.get(TRACE)};
 }};
}
const PROBE_CODES=new Set(['ok','form_available','http_5xx','unexpected_http','unexpected_form','invalid_json','unexpected_live','database_or_storage','unexpected_health','unexpected_checkout','timeout','request_failed','no_stock','sample_changed','invalid_price','pricing_mismatch','receipt_mismatch','db_read_error','payment_not_configured']);
async function scanManual({probeOne=probe}={}){
 return Object.fromEntries(await Promise.all(PROBES.map(async p=>{
   let result=await probeOne(p);
   if(result?.state==='unknown')result=await probeOne(p);
   return [p[0],result];
 })));
}
async function health(resource,context,{scan=scanManual,load=resolveCatalog,now=Date.now}={}){
 const [p,cat,heartbeat]=await Promise.all([
   scan(),
   Promise.resolve().then(()=>load(context,true)).then(c=>validateRemoteCatalog(c,now())).then(c=>{const age=now()-Date.parse(c.createdAt);return Number.isFinite(age)&&age>=-60000&&age<=12*3600000;}).catch(()=>false),
   Promise.resolve().then(()=>resource.maintenance()).then(m=>heartbeatReady(m.heartbeat,m.trace,now())).catch(()=>false)
 ]);
 const healthy=['live','health','checkout'].every(k=>p?.[k]?.state==='ok');
 const down=['live','health','checkout'].some(k=>p?.[k]?.state==='down');
 const checks=Object.fromEntries(['live','health','checkout','reserve'].map(k=>[k,['ok','down','unknown'].includes(p?.[k]?.state)?p[k].state:'unknown']));
 const probeCodes=Object.fromEntries(Object.keys(checks).map(k=>[k,PROBE_CODES.has(p?.[k]?.code)?p[k].code:'unknown']));
 return {main:healthy?'healthy':down?'down':'uncertain',mainHealthy:healthy,reserveReady:!!(p?.reserve?.state==='ok'&&cat&&heartbeat),telemetryFresh:true,catalog:cat,maintenance:heartbeat,checks,probeCodes};
}
function controller(resource,context,{inspect=health,now=Date.now}={}){
 const repo=resource.repo;
 const statusWith=(m,h)=>({mode:m.mode,revision:m.rev,target:m.mode==='force_reserve'?'reserve':'main',...h,manualOnly:true});
 return {
   async status(){const [m,h]=await Promise.all([repo.getMode(),inspect(resource,context)]);return statusWith(m,h);},
   async setMode(mode,revision){
     need(MODES.has(mode)&&int(revision));
     const [m,h]=await Promise.all([repo.getMode(),inspect(resource,context)]);
     if(m.rev!==revision)return {changed:false,reason:'stale',status:statusWith(m,h)};
     if(!(mode==='force_reserve'?h.reserveReady:h.mainHealthy))return {changed:false,reason:'unverified',status:statusWith(m,h)};
     if(m.mode===mode)return {changed:false,reason:'already',status:statusWith(m,h)};
     const saved=await repo.insertMode({rev:m.rev+1,mode,at:now(),actor:'owner'});
     return {changed:saved,reason:saved?'saved':'stale',status:statusWith(await repo.getMode(),h)};
   }
 };
}
// A browser or messaging app may append attribution metadata to a QR link.
// Discard only these exact names, and only after the legacy validator has
// validated the original method, path, query dictionary and raw/multi-value
// consistency. Never forward metadata, tokens or unknown query fields.
// The original incident-only routes continue to use their unchanged validator.
const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
function manualQrRoute(event){
 const first=route(event,true);
 if(first.statusCode!==503||!['root-query','path-query'].includes(first.headers?.['X-Reserve-Route-Result']))return first;
 const entries=Object.entries(event.queryStringParameters??{});
 const tracking=entries.filter(([k])=>TRACKING.has(k));
 if(!tracking.length||tracking.some(([,v])=>typeof v!=='string'||v.length>512||/[\u0000-\u001f\u007f]/u.test(v)))return first;
 const withoutTracking=rows=>Object.fromEntries(Object.entries(rows??{}).filter(([k])=>!TRACKING.has(k)));
 const clean={...event,queryStringParameters:withoutTracking(event.queryStringParameters),multiValueQueryStringParameters:withoutTracking(event.multiValueQueryStringParameters)};
 if(event.rawQueryString!=null){
   const raw=new URLSearchParams(event.rawQueryString);
   for(const [k] of tracking)raw.delete(k);
   clean.rawQueryString=raw.toString();
 }
 return route(clean,true);
}
function qrPath(event){
 const path=event.version==='2.0'?event.rawPath:event.url??event.path??event.rawPath;
 if(typeof path!=='string'||(path!=='/q'&&!path.startsWith('/q/')))return null;
 const suffix=path.slice(2)||'/';
 const checked=manualQrRoute({...event,url:suffix,path:suffix,rawPath:suffix});
 if(checked.statusCode!==302)return checked;
 const loc=new URL(checked.headers.Location);
 need(loc.origin===PAY&&!loc.search&&!loc.hash);
 if(loc.pathname!=='/'&&!loc.pathname.startsWith('/p/'))return {statusCode:400,headers:{'Cache-Control':'no-store'},body:'Используйте QR товара /q/p/ТОЧКА/ТОВАР или /q.'};
 return checked;
}
function redirectTo(checked,mode){
 if(!checked||checked.statusCode!==302)return checked||unavailable();
 need(['auto','force_main','force_reserve'].includes(mode));
 if(mode==='force_reserve')return checked;
 const url=new URL(checked.headers.Location);need(url.origin===PAY);
 return {...checked,headers:{...checked.headers,Location:MAIN+url.pathname}};
}
const MAX_API='https://platform-api2.max.ru/subscriptions';
const MAX_HOOK='https://d5dq1bmrrc88057n5bub.wnq2w1o5.apigw.yandexcloud.net'+ROUTE;
const PRIMARY_URLS=new Map([
 ['https://хвостмаркет.рф','current_domain'],['https://тайга-корм.рф','legacy_domain'],
 ['https://tajga-basskrsk.msk1.amvera.tech','amvera_origin']
].flatMap(([u,kind])=>[[u+'/api/max/webhook',kind],[new URL(u).origin+'/api/max/webhook',kind]]));
function subscriptionInventory(data){
 const rows=data?.subscriptions;
 need(Array.isArray(rows)&&rows.length<=100&&rows.every(r=>r&&typeof r.url==='string'&&r.url.length<=2048&&(r.update_types==null||Array.isArray(r.update_types)&&r.update_types.length<=100&&r.update_types.every(t=>typeof t==='string'&&/^[a-z_]{1,60}$/.test(t)))));
 need(new Set(rows.map(r=>r.url)).size===rows.length);
 const primary=rows.filter(r=>PRIMARY_URLS.has(r.url)),manual=rows.filter(r=>r.url===MAX_HOOK);
 const covers=(r,types)=>!!r&&(r.update_types==null||!r.update_types.length||types.every(t=>r.update_types.includes(t)));
 return {available:true,count:rows.length,primaryKind:primary.length===1?PRIMARY_URLS.get(primary[0].url):primary.length?'ambiguous':'absent',
  primaryEvents:primary.length===1&&covers(primary[0],['bot_started','message_created','message_callback']),
  manualPresent:manual.length===1,manualEvents:manual.length===1&&covers(manual[0],['message_created','message_callback']),
  otherCount:rows.length-primary.length-manual.length,changed:false};
}
async function readMaxInventory(token,{transport=fetch}={}){
 try{
   const r=await transport(MAX_API,{method:'GET',headers:{Authorization:token,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(6000)});
   if(!r.ok)return {available:false,reason:'http',http:r.status,changed:false};
   const reader=r.body?.getReader();need(reader);
   const chunks=[];let size=0;
   try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;need(size<=65536);chunks.push(Buffer.from(value));}}
   finally{try{await reader.cancel();}catch{}}
   return subscriptionInventory(JSON.parse(Buffer.concat(chunks).toString('utf8')));
 }catch(e){return {available:false,reason:e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'unconfirmed',changed:false};}
}
async function acceptance({openTest=openResource,inspect=health,context,clock=Date.now}={}){
 const report={ok:false,test:true,liveRoutingChanged:false,realPayments:0,realMessages:0,mainReady:false,reserveReady:false,mainRecoverySimulated:false,mainUnavailableRejected:false,initial:false,reserveRedirect:false,mainRedirect:false,trackingRedirect:false,staleRejected:false,cleanup:false,stage:'open'};
 let resource;
 try{
   resource=await openTest(randomBytes(16).toString('hex'));
   need(resource?.testNamespace===true);
   const repo=resource.repo;
   need(typeof repo?.cleanup==='function');
   report.stage='readiness';
   const h=await inspect(resource,context);
   report.mainReady=h.mainHealthy===true;report.reserveReady=h.reserveReady===true;
   report.probeCodes=h.probeCodes||{};
   // A reserve-router release must be verifiable while the primary is down.
   // Require real reserve readiness. All mode changes below are restricted
   // to the newly opened random test namespace, never the live repository.
   need(report.reserveReady);
   const c=controller(resource,context,{inspect:async()=>h,now:clock});
   report.stage='initial';
   const initial=await c.status();
   need(initial.revision===0&&initial.mode==='auto'&&initial.target==='main');report.initial=true;
   const checked=qrPath({httpMethod:'GET',path:'/q/p/TEST/item',queryStringParameters:{}});
   const root=qrPath({httpMethod:'GET',path:'/q',queryStringParameters:{}});
   const tracked=qrPath({httpMethod:'GET',path:'/q',queryStringParameters:{utm_source:'chatgpt.com'}});
   const trackedProduct=qrPath({httpMethod:'GET',path:'/q',queryStringParameters:{ref:'TEST',product:'item',utm_source:'chatgpt.com'}});
   const trackedPath=qrPath({httpMethod:'HEAD',path:'/q/p/TEST/item',queryStringParameters:{utm_medium:'qr'}});
   need(tracked?.statusCode===302&&trackedProduct?.statusCode===302&&trackedPath?.statusCode===302&&qrPath({httpMethod:'GET',path:'/q',queryStringParameters:{utm_source:'chatgpt.com',token:'TEST'}})?.statusCode!==302);
   report.stage='reserve';
   const on=await c.setMode('force_reserve',0);
   need(on.changed&&on.status.revision===1&&on.status.target==='reserve'&&redirectTo(checked,on.status.mode).headers.Location===PAY+'/p/TEST/item'&&redirectTo(root,on.status.mode).headers.Location===PAY+'/');
   report.reserveRedirect=true;
   need(redirectTo(tracked,on.status.mode).headers.Location===PAY+'/'&&redirectTo(trackedProduct,on.status.mode).headers.Location===PAY+'/p/TEST/item'&&redirectTo(trackedPath,on.status.mode).headers.Location===PAY+'/p/TEST/item');
   const stale=await c.setMode('force_main',0);
   need(stale.reason==='stale'&&(await c.status()).revision===1);report.staleRejected=true;
   report.stage='main_guard';
   // Verify the exact production controller refuses an unavailable primary,
   // even with the current revision. Do not write a mode or revision here.
   const unavailableMain=report.mainReady?{...h,main:'down',mainHealthy:false}:h;
   const guarded=controller(resource,context,{inspect:async()=>unavailableMain,now:clock});
   const refused=await guarded.setMode('force_main',1);
   need(!refused.changed&&refused.reason==='unverified'&&refused.status.target==='reserve'&&refused.status.revision===1&&(await repo.getMode()).rev===1);
   report.mainUnavailableRejected=true;
   report.stage='main';
   // Simulate recovery ONLY inside the isolated acceptance repository.
   // Preserve the actual readiness measurement in the result; do not make
   // live setMode, health checks or any public webhook use this test input.
   const returnHealth=report.mainReady?h:{...h,main:'healthy',mainHealthy:true};
   report.mainRecoverySimulated=!report.mainReady;
   const recovered=controller(resource,context,{inspect:async()=>returnHealth,now:clock});
   const off=await recovered.setMode('force_main',1);
   need(off.changed&&off.status.revision===2&&off.status.target==='main'&&redirectTo(checked,off.status.mode).headers.Location===MAIN+'/p/TEST/item'&&redirectTo(root,off.status.mode).headers.Location===MAIN+'/');
   need((await repo.getMode()).rev===2);report.mainRedirect=true;
   need(redirectTo(tracked,off.status.mode).headers.Location===MAIN+'/'&&redirectTo(trackedProduct,off.status.mode).headers.Location===MAIN+'/p/TEST/item'&&redirectTo(trackedPath,off.status.mode).headers.Location===MAIN+'/p/TEST/item');
   report.trackingRedirect=true;
   report.stage='done';
 }catch{}finally{
   if(resource?.testNamespace===true&&typeof resource.repo?.cleanup==='function'){
     try{report.cleanup=await resource.repo.cleanup()===true;}catch{}
     if(!report.cleanup)report.stage='cleanup';
   }
 }
 report.ok=report.stage==='done'&&report.cleanup&&report.reserveReady&&report.mainUnavailableRejected&&report.initial&&report.reserveRedirect&&report.mainRedirect&&report.trackingRedirect&&report.staleRejected;
 return report;
}
function isHttp(e){return !!e&&typeof e==='object'&&['httpMethod','requestContext','rawPath','headers','body'].some(k=>Object.hasOwn(e,k));}
function createHandler({env=process.env,open=openResource,openTest=openResource,inspect=health,transportFactory=createPrivateTransport,inventory=readMaxInventory,clock=Date.now}={}){
 return async(event,context)=>{
   let config;try{config=configuration(env);}catch{return json(503,{ok:false,stage:'configuration'});}
   try{
     if(isHttp(event)){
       if(event.path===ROUTE){
         let resource;
         const get=async()=>resource||(resource=await open());
         const control={status:async()=>controller(await get(),context,{inspect,now:clock}).status(),setMode:async(m,r)=>controller(await get(),context,{inspect,now:clock}).setMode(m,r)};
         const max=transportFactory({token:config.token,reviewer:config.reviewer});
         return createWebhook({enabled:true,active:true,manualOnly:true,secret:config.secret,reviewer:config.reviewer,controller:control,verify:max.verify,deliver:max.deliver,ack:max.ack,now:clock})(event);
       }
       const checked=qrPath(event);
       if(checked?.statusCode!==302)return checked||json(404,{ok:false});
       const resource=await open(),mode=await resource.repo.getMode();
       return redirectTo(checked,mode.mode);
     }
     if(Buffer.isBuffer(event)){need(event.length<=4096);event=event.toString('utf8');}
     if(typeof event==='string'){need(Buffer.byteLength(event)<=4096);event=JSON.parse(event);}
     need(event&&typeof event==='object'&&!Array.isArray(event)&&!isHttp(event));
     const keys=Object.keys(event).sort().join(',');
     if(event.action==='reserve-manual-status'&&keys==='action'){
       const max=transportFactory({token:config.token,reviewer:config.reviewer});
       const resource=await open(),control=controller(resource,context,{inspect,now:clock});
       const [status,maxIdentity,maxInventory]=await Promise.all([control.status(),Promise.resolve().then(()=>max.verify()).catch(()=>false),Promise.resolve().then(()=>inventory(config.token)).catch(()=>({available:false,reason:'unconfirmed',changed:false}))]);
       return json(200,{ok:true,status,maxIdentity:maxIdentity===true,maxInventory,oldQrSwitches:false});
     }
     if(event.action==='reserve-manual-acceptance'&&keys==='action'){
       const report=await acceptance({openTest,inspect,context,clock});
       return json(200,{ok:true,report,oldQrSwitches:false});
     }
     if(event.action==='reserve-manual-set'&&keys==='action,mode,revision'&&MODES.has(event.mode)&&int(event.revision)){
       const resource=await open(),control=controller(resource,context,{inspect,now:clock});
       return json(200,{ok:true,result:await control.setMode(event.mode,event.revision),oldQrSwitches:false});
     }
     return json(400,{ok:false});
   }catch{return isHttp(event)&&event.path!==ROUTE?unavailable():json(503,{ok:false,stage:'manual_control'});}
 };
}
module.exports={handler:createHandler(),createHandler,configuration,controller,health,scanManual,subscriptionInventory,readMaxInventory,acceptance,qrPath,redirectTo,MAIN,PAY};
