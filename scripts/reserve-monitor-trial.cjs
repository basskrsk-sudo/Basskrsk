'use strict';
// A finite, IAM-private, actual-minute monitoring acceptance. All writes are
// in the unique test namespace, never the live routing mode or payment rows.
const {getDriver}=require('./reserve-cloud-entry.cjs');
const {observe}=require('./reserve-health-observer.cjs');
const {resolveCatalog,validateRemoteCatalog,CATALOG_BUCKET}=require('./build-emergency-payment.cjs');
const {createRepository,observation,decision,initial,heartbeatReady,classifyObservation,MINUTE,MAX_AGE}=require('./reserve-failover-control.cjs');
const FOLDER='b1ga2ubagm7oghmjb5i1',TYPE='yandex.cloud.events.serverless.triggers.TimerMessage';
const HEARTBEAT='maintenance:reserve:timer:v1',TRACE='maintenance:reserve:timer-trace:v2';
const FORBIDDEN=['YOOKASSA_SHOP_ID','YUKASSA_SHOP_ID','EMERGENCY_SHOP_ID','YOOKASSA_SECRET_KEY','YUKASSA_SECRET_KEY','EMERGENCY_SECRET_KEY','EMERGENCY_SIGNING_KEY','EMERGENCY_TELEGRAM_BOT_TOKEN','EMERGENCY_MAX_BOT_TOKEN','RESERVE_RECONCILE_SECRET'];
const int=n=>Number.isSafeInteger(n)&&n>=0;
const validId=s=>typeof s==='string'&&/^[a-z0-9]{20}$/.test(s);
const need=ok=>{if(!ok)throw Error('reserve_monitor_trial_invalid');};
const json=(statusCode,body)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(body)});
function configuration(env){
 const id=env.RESERVE_MONITOR_TEST_ID,start=Number(env.RESERVE_MONITOR_START),expires=Number(env.RESERVE_MONITOR_EXPIRES);
 need(env.RESERVE_MONITOR_TRIAL==='1'&&env.RESERVE_STAGE_ONLY==='1'&&env.EMERGENCY_ENABLED==='0'&&env.EMERGENCY_EXPECT_TEST==='1'&&/^[a-f0-9]{32}$/.test(id||'')&&int(start)&&int(expires)&&expires-start===25*MINUTE&&!FORBIDDEN.some(k=>env[k]!==undefined)&&env.RESERVE_CATALOG_BUCKET===CATALOG_BUCKET&&env.RESERVE_YDB_ENDPOINT==='grpcs://ydb.serverless.yandexcloud.net:2135'&&/^\/ru-central1\/[a-z0-9]{20}\/etn61avdo771bma82st2$/.test(env.RESERVE_YDB_DATABASE||''));
 return {id,start,expires,payload:'reserve-monitor-trial-v1:'+id};
}
function inputOf(event){
 if(Buffer.isBuffer(event)){need(event.length<=32768);event=event.toString('utf8');}
 if(typeof event==='string'){need(Buffer.byteLength(event)<=32768);event=JSON.parse(event);}
 need(event&&typeof event==='object'&&!Array.isArray(event)&&!['httpMethod','requestContext','rawPath','headers','body'].some(k=>Object.hasOwn(event,k)));
 return event;
}
function timerEvent(input,c,now){
 need(now>=c.start&&now<c.expires&&input&&!Object.hasOwn(input,'action')&&Array.isArray(input.messages)&&input.messages.length>=1&&input.messages.length<=16);
 const rows=input.messages.map(row=>{
   const m=row?.event_metadata,d=row?.details,at=typeof m?.created_at==='string'?Date.parse(m.created_at):NaN;
   need(m?.event_type===TYPE&&m.folder_id===FOLDER&&validId(d?.trigger_id)&&d.payload===c.payload&&int(at)&&at>=c.start&&at<=now+5000&&now-at<=75000);
   return {id:d.trigger_id,at};
 });
 need(rows.every(x=>x.id===rows[0].id&&Math.floor(x.at/MINUTE)===Math.floor(rows[0].at/MINUTE)));
 return {triggerId:rows[0].id,at:Math.min(...rows.map(x=>x.at))};
}
async function openResource(){
 const {TypedValues:typed,TypedData}=require('ydb-sdk'),driver=await getDriver();
 const pool=driver.tableClient,decode=set=>TypedData.createNativeObjects(set);
 return {pool,typed,decode,async readMaintenance(){
   const result=await pool.withSessionRetry(s=>s.executeQuery('DECLARE $heartbeat AS Utf8; DECLARE $trace AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key IN ($heartbeat,$trace);',{'$heartbeat':typed.utf8(HEARTBEAT),'$trace':typed.utf8(TRACE)}));
   const set=result?.resultSets?.[0];need(Array.isArray(set?.rows)&&set.rows.length<=2&&!set.truncated);
   const rows=decode(set);need(Array.isArray(rows)&&rows.length===set.rows.length&&new Set(rows.map(r=>r.k)).size===rows.length);
   const found=new Map(rows.map(r=>{need([HEARTBEAT,TRACE].includes(r.k)&&typeof r.v==='string'&&r.v.length<=2048);return [r.k,JSON.parse(r.v)];}));
   return {heartbeat:found.get(HEARTBEAT),trace:found.get(TRACE)};
 }};
}
function validProof(p,c,s){
 return p&&p.trialId===c.id&&validId(p.triggerId)&&int(p.completedAt)&&p.completedAt>=s.at&&p.completedAt-s.at<=MAX_AGE&&int(p.consecutive)&&p.consecutive>=1&&p.consecutive<=15&&typeof p.catalog==='boolean'&&typeof p.maintenance==='boolean'&&typeof p.form==='boolean'&&s.reserveReady===(p.catalog&&p.maintenance&&p.form);
}
function report(sample,c,now){
 if(!sample)return {ok:true,trialId:c.id,observed:false,liveRoutingChanged:false};
 need(validProof(sample.proof,c,sample));
 const p=sample.proof,s=decision(initial(),sample,now);
 return {ok:true,trialId:c.id,observed:true,triggerId:p.triggerId,slot:sample.slot,at:sample.at,completedAt:p.completedAt,consecutive:p.consecutive,main:s.main,reserveReady:s.reserveReady,telemetryFresh:s.telemetryFresh,catalog:p.catalog,maintenance:p.maintenance,form:p.form,wouldRoute:s.target,liveRoutingChanged:false};
}
async function collect({repository,resource,context,c,event,clock,observeMain,loadCatalog}){
 const previous=await repository.getSample(),slot=Math.floor(event.at/MINUTE);
 if(previous){
   need(validProof(previous.proof,c,previous)&&previous.proof.triggerId===event.triggerId);
   if(previous.slot>=slot)return report(previous,c,clock());
 }
 const [observed,cat,maintenance]=await Promise.all([
   observeMain(),
   Promise.resolve().then(()=>loadCatalog(context,true)).then(cat=>validateRemoteCatalog(cat,clock())).then(cat=>{const age=clock()-Date.parse(cat.createdAt);return Number.isFinite(age)&&age>=-60000&&age<=12*60*MINUTE;}).catch(()=>false),
   Promise.resolve().then(()=>resource.readMaintenance()).then(m=>heartbeatReady(m.heartbeat,m.trace,clock())).catch(()=>false)
 ]);
 const completedAt=clock();need(completedAt>=event.at&&completedAt-event.at<=MAX_AGE&&completedAt<c.expires);
 const o=classifyObservation(observed,{heartbeat:maintenance,catalogFresh:cat},event.at);
 const sample=observation(previous,o);need(sample);
 const form=observed?.first?.reserve?.state==='ok'&&(!observed.second||observed.second.reserve?.state==='ok');
 sample.proof={trialId:c.id,triggerId:event.triggerId,completedAt,consecutive:previous&&previous.slot+1===slot?Math.min(15,previous.proof.consecutive+1):1,catalog:cat,maintenance,form:!!form};
 need(validProof(sample.proof,c,sample));
 await repository.insertSample(sample);
 return report(await repository.getSample(),c,clock());
}
function createHandler({env=process.env,clock=Date.now,open=openResource,observeMain=observe,loadCatalog=resolveCatalog}={}){
 return async(event,context)=>{
   let c,input;
   try{c=configuration(env);input=inputOf(event);}catch{throw Error('reserve_monitor_trial_configuration_or_request');}
   const action=Object.keys(input).length===1?input.action:null,now=clock();
   if(now<c.start-60000||now>c.expires+60*MINUTE)throw Error('reserve_monitor_trial_expired');
   if(action==='reserve-monitor-trial-status'||action==='reserve-monitor-trial-cleanup'){
     try{
       const r=await open(),repo=createRepository(r.pool,r.typed,r.decode,{testId:c.id});
       if(action==='reserve-monitor-trial-cleanup')return json(200,{ok:await repo.cleanup()===true,trialId:c.id,liveRoutingChanged:false});
       return json(200,report(await repo.getSample(),c,clock()));
     }catch{return json(503,{ok:false,stage:'storage'});}
   }
   // The finite schedule may fire after expiry if its stop operation failed.
   // Return without any I/O or writes in that case.
   if(now>=c.expires)return json(200,{ok:true,expired:true,liveRoutingChanged:false});
   let tick;
   try{tick=timerEvent(input,c,now);}catch{throw Error('reserve_monitor_trial_timer_event');}
   try{
     const r=await open(),repo=createRepository(r.pool,r.typed,r.decode,{testId:c.id});
     return json(200,await collect({repository:repo,resource:r,context,c,event:tick,clock,observeMain,loadCatalog}));
   }catch{throw Error('reserve_monitor_trial_observation');}
 };
}
module.exports={handler:createHandler(),createHandler,configuration,timerEvent,collect,report};
