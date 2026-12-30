'use strict';
// Candidate only. Not connected to a live trigger or gateway by this change.
// Separate IAM-private minute event and public read-only QR ingress. Reuses
// the existing immutable mode/sample controller; no payment credentials.
const manual=require('./reserve-manual-router.cjs');
const {getDriver}=require('./reserve-cloud-entry.cjs');
const {cachedQueryPool}=require('./reserve-ydb-store.cjs');
const {createController,createRepository,heartbeatReady,classifyObservation,MINUTE,MAX_AGE,ECONOMY_STEP,TEN_STEP,COMBINED_PROFILE,WARM_STEP,WARM_PROFILE,OUTAGE_CLASSES,recoveredTimeout,probeSummary}=require('./reserve-failover-control.cjs');
const {observe,observeCombined,observeWarmFirst,probe,probeCombined,PROBES}=require('./reserve-health-observer.cjs');
const {resolveCatalog,validateRemoteCatalog}=require('./build-emergency-payment.cjs');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const {createWebhook,ROUTE,createPublicHelp,createHelpClaim,createHelpTransport}=require('./reserve-failover-max.cjs');
const FOLDER='b1ga2ubagm7oghmjb5i1',TYPE='yandex.cloud.events.serverless.triggers.TimerMessage';
const PAYLOAD='reserve-auto-minute-v1',ECONOMY_PAYLOAD='reserve-auto-five-minute-v2',TEN_PAYLOAD='reserve-auto-ten-minute-v3',SERIAL_PAYLOAD='reserve-auto-ten-minute-v4',SERIAL_PROFILE='serial-v4',HB='maintenance:reserve:timer:v1',TRACE='maintenance:reserve:timer-trace:v2';
const COMBINED_PAYLOAD='reserve-auto-ten-minute-v5',WARM_PAYLOAD='reserve-auto-three-minute-v6';
const SAMPLE_PREFIX='control:reserve:v1:sample:',COMBINED_SAMPLE_PREFIX='control:reserve:v5:sample:',WARM_SAMPLE_PREFIX='control:reserve:v6:sample:';
const ALLOWED_ORIGINS=new Set(['https://hvostmarket-qr.deploya.online','https://тайга-корм.рф','https://www.тайга-корм.рф','https://qr.хвостмаркет.рф'].map(s=>new URL(s).origin));
const need=ok=>{if(!ok)throw Error('reserve_auto_guard');};
const json=(statusCode,body,headers={})=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store, max-age=0','Referrer-Policy':'no-referrer',...headers},body:JSON.stringify(body)});
const hold=()=>({statusCode:503,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Retry-After':'60'},body:'Маршрут временно не подтверждён. Основной магазин: https://хвостмаркет.рф. Резерв: https://pay.хвостмаркет.рф. Не повторяйте уже начатую оплату.'});
const int=n=>Number.isSafeInteger(n)&&n>=0;
const REQUEST_SAMPLE_MS=60000,REQUEST_CACHE_MS=30000,REQUEST_BUDGET_MS=45000;
// Retention is housekeeping, not health evidence. Keep every observation.
const PRUNE_PERIOD_MINUTES=15;
function pruneDue(at,profile){return profile!==WARM_PROFILE||Math.floor(at/MINUTE)%PRUNE_PERIOD_MINUTES===0;}
async function deleteExpiredSamples(query,rows,cutoff,prefix){
 // Validate the entire batch before any deletion. Never delete non-sample keys.
 const keys=oldSampleKeys(rows,cutoff,prefix);
 need(new Set(keys).size===keys.length);
 if(!keys.length)return;
 const names=keys.map((_,i)=>'$k'+i);
 await query(names.map(n=>'DECLARE '+n+' AS Utf8;').join(' ')+' DELETE FROM reserve_events WHERE event_key IN ('+names.join(',')+');',Object.fromEntries(names.map((n,i)=>[n,keys[i]])));
}
function config(env){
 const c=manual.configuration(env);
 need(env.RESERVE_AUTO_ROUTER==='1'&&/^[a-z0-9]{20}$/.test(env.RESERVE_AUTO_TRIGGER_ID||'')&&['3','5','10'].includes(env.RESERVE_AUTO_CADENCE_MINUTES)&&/^[a-f0-9]{40}$/.test(env.RESERVE_AUTO_SOURCE_SHA||''));
 need(env.RESERVE_MAX_CUSTOMER_HELP===undefined||env.RESERVE_MAX_CUSTOMER_HELP==='1');
 const cadenceMinutes=Number(env.RESERVE_AUTO_CADENCE_MINUTES);
 const profile=env.RESERVE_AUTO_PROBE_PROFILE;
 need(env.RESERVE_AUTO_ROUTE_NOTICES===undefined||(env.RESERVE_AUTO_ROUTE_NOTICES==='1'&&profile===WARM_PROFILE&&env.RESERVE_MAX_CUSTOMER_HELP==='1'));
 need(cadenceMinutes===WARM_STEP?profile===WARM_PROFILE:profile===undefined||(cadenceMinutes===TEN_STEP&&[SERIAL_PROFILE,COMBINED_PROFILE].includes(profile)));
 need(env.RESERVE_AUTO_REQUEST_PROBE===undefined||(env.RESERVE_AUTO_REQUEST_PROBE==='1'&&profile===SERIAL_PROFILE));
 return {...c,customerHelp:env.RESERVE_MAX_CUSTOMER_HELP==='1',routeNotices:env.RESERVE_AUTO_ROUTE_NOTICES==='1',trigger:env.RESERVE_AUTO_TRIGGER_ID,cadenceMinutes,profile,sourceSha:env.RESERVE_AUTO_SOURCE_SHA,requestProbe:env.RESERVE_AUTO_REQUEST_PROBE==='1',payload:profile===WARM_PROFILE?WARM_PAYLOAD:profile===COMBINED_PROFILE?COMBINED_PAYLOAD:profile===SERIAL_PROFILE?SERIAL_PAYLOAD:cadenceMinutes===TEN_STEP?TEN_PAYLOAD:ECONOMY_PAYLOAD};
}
const isHttp=e=>!!e&&typeof e==='object'&&['httpMethod','requestContext','rawPath','headers','body'].some(k=>Object.hasOwn(e,k));
function timerEvent(e,c,now){
 need(e&&typeof e==='object'&&!Array.isArray(e)&&!isHttp(e)&&!Object.hasOwn(e,'action')&&Array.isArray(e.messages)&&e.messages.length>=1&&e.messages.length<=16);
 const times=e.messages.map(row=>{
   const m=row?.event_metadata,d=row?.details,at=typeof m?.created_at==='string'?Date.parse(m.created_at):NaN;
   need(m?.event_type===TYPE&&m.folder_id===FOLDER&&d?.trigger_id===c.trigger&&d.payload===(c.payload??PAYLOAD)&&int(at)&&at<=now+5000&&now-at<=75000);
   return at;
 });
 need(times.every(t=>Math.floor(t/MINUTE)===Math.floor(times[0]/MINUTE)));
 if([WARM_STEP,ECONOMY_STEP,TEN_STEP].includes(c.cadenceMinutes))need(Math.floor(times[0]/MINUTE)%c.cadenceMinutes===0);
 return Math.min(...times);
}
function oldSampleKeys(rows,cutoff,prefix=SAMPLE_PREFIX){
 need([SAMPLE_PREFIX,COMBINED_SAMPLE_PREFIX,WARM_SAMPLE_PREFIX].includes(prefix)&&Array.isArray(rows)&&rows.length<=20&&int(cutoff));
 return rows.map(({k})=>{
   need(typeof k==='string'&&k.startsWith(prefix)&&/^\d{12}$/.test(k.slice(prefix.length))&&Number(k.slice(prefix.length))<cutoff);
   return k;
 });
}
async function openResource({testId,profile}={}){
 const combined=profile===COMBINED_PROFILE;
 const warm=profile===WARM_PROFILE;
 const prefix=warm?WARM_SAMPLE_PREFIX:combined?COMBINED_SAMPLE_PREFIX:SAMPLE_PREFIX;
 const {TypedValues:typed,TypedData,ExecuteQuerySettings}=require('ydb-sdk'),driver=await getDriver();
 const pool=cachedQueryPool(driver.tableClient,new ExecuteQuerySettings().withKeepInCache(true)),decode=set=>TypedData.createNativeObjects(set);
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 function read(r,max){
   const set=r?.resultSets?.[0];need(Array.isArray(set?.rows)&&set.rows.length<=max&&!set.truncated);
   const rows=decode(set);need(Array.isArray(rows)&&rows.length===set.rows.length);
   return rows;
 }
 return {repo:createRepository(pool,typed,decode,testId===undefined?{live:true,...(warm?{sampleProfile:WARM_PROFILE}:combined?{sampleProfile:COMBINED_PROFILE}:{})}:{testId}),
   async claimHelp(action,secret){
     need(testId===undefined);
     return createHelpClaim(pool,typed,decode,secret)(action);
   },
   async trialSamples(){
     need(typeof testId==='string'&&/^[a-f0-9]{32}$/.test(testId));
     const prefix='test:control:reserve:'+testId+':sample:';
     const rows=read(await query('DECLARE $a AS Utf8; DECLARE $b AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key >= $a AND event_key < $b ORDER BY event_key LIMIT 7;',{'$a':prefix,'$b':prefix.slice(0,-1)+';'}),6);
     return rows.map(({k,v})=>{need(typeof v==='string'&&v.length<=2048);const s=JSON.parse(v);need(int(s.slot)&&s.slot===Math.floor(s.at/MINUTE)&&k===prefix+String(s.slot).padStart(12,'0')&&['healthy','down','uncertain'].includes(s.main)&&typeof s.reserveReady==='boolean'&&int(s.durationMs)&&s.durationMs<=60000);const d=s.readiness;need(d&&Object.keys(d).sort().join(',')==='catalog,form,maintenance'&&Object.values(d).every(x=>typeof x==='boolean')&&Object.values(d).every(Boolean)===s.reserveReady);return {slot:s.slot,at:s.at,main:s.main,reserveReady:s.reserveReady,durationMs:s.durationMs,autoTarget:s.autoTarget,readiness:d,...(s.triggerId===undefined?{}:{triggerId:(need(typeof s.triggerId==='string'&&/^[a-z0-9]{20}$/.test(s.triggerId)),s.triggerId)})};});
   },
   async maintenance(){
     const rows=read(await query('DECLARE $h AS Utf8; DECLARE $t AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key IN ($h,$t);',{'$h':HB,'$t':TRACE}),2);
     need(new Set(rows.map(r=>r.k)).size===rows.length&&rows.every(r=>[HB,TRACE].includes(r.k)&&typeof r.v==='string'&&r.v.length<=2048));
     const found=new Map(rows.map(r=>[r.k,JSON.parse(r.v)]));
     return {heartbeat:found.get(HB),trace:found.get(TRACE)};
   },
   // Trial measures the same indexed retention read, but only within its
   // isolated namespace. Never delete any production record.
   async trialPruneCheck(now){
     need(warm&&typeof testId==='string'&&/^[a-f0-9]{32}$/.test(testId));
     const p='test:control:reserve:'+testId+':sample:';
     const cutoff=Math.max(0,Math.floor(now/MINUTE)-1440);
     const rows=read(await query('DECLARE $a AS Utf8; DECLARE $b AS Utf8; SELECT event_key AS k FROM reserve_events WHERE event_key >= $a AND event_key < $b ORDER BY event_key LIMIT 20;',{'$a':p,'$b':p+String(cutoff).padStart(12,'0')}),20);
     need(rows.length===0);
   },
   // Bounded exact-key deletion only for expired live sample rows. Never mode,
   // order, payment or maintenance rows. Retain at least 24 hours of samples.
   async prune(now){
     need(testId===undefined);
     const cutoff=Math.max(0,Math.floor(now/MINUTE)-1440);
     const rows=read(await query('DECLARE $a AS Utf8; DECLARE $b AS Utf8; SELECT event_key AS k FROM reserve_events WHERE event_key >= $a AND event_key < $b ORDER BY event_key LIMIT 20;',{'$a':prefix,'$b':prefix+String(cutoff).padStart(12,'0')}),20);
     await deleteExpiredSamples(query,rows,cutoff,prefix);
   }};
}
const TIMER_SHAPE=['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'];
const WORKER_FAILURES=['invalid_event','heartbeat_failed','poll_failed','outbox_failed','incomplete'];
function maintenanceCode(h,t,now){
 if(heartbeatReady(h,t,now))return 'ready';
 const valid=v=>v?.v===2&&v.release==='live-integrated-timer-r2'&&int(v.at)&&v.at<=now+5000;
 if(!t||!h)return 'missing';
 if(!valid(h)||!valid(t)||h.triggerId!=='a1siua5oijdgjfj32gga')return 'invalid';
 if(now-t.at>420000||now-h.at>420000)return 'stale';
 if(WORKER_FAILURES.includes(t.stage))return t.stage;
 if(WORKER_FAILURES.includes(h.stage))return h.stage;
 if(!TIMER_SHAPE.every(k=>t.shape?.[k]===true))return 'invalid';
 if(t.stage==='received'&&t.at>=h.at&&h.stage==='done'&&h.ok===true&&h.complete===true)return 'in_progress';
 if(t.stage==='done'&&t.at>h.at&&h.stage==='done'&&h.ok===true&&h.complete===true)return 'pair_transition';
 return 'unconfirmed';
}
async function readMaintenance(resource,{clock=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),retry=false}={}){
 async function once(){
   try{const m=await resource.maintenance();return maintenanceCode(m?.heartbeat,m?.trace,clock());}
   catch{return 'read_error';}
 }
 const first=await once();
 let final=first;
 // One additional read only for an inconclusive transition or read error.
 // A known worker failure is never retried away.
 const retried=retry&&['in_progress','pair_transition','read_error'].includes(first);
 if(retried){await sleep(350);final=await once();}
 return {first,final,retried,ready:final==='ready'};
}
async function readObservation(resource,context,at,{observeMain,load=resolveCatalog,clock=Date.now,includeDiagnostics=false,includeProbeCodes=false,serialReads=false,combinedReads=false,warmReads=false}={}){
 const [report,catalogFresh,maintenance]=await Promise.all([
   (observeMain??(warmReads?observeWarmFirst:combinedReads?observeCombined:observe))({serialReads,...(warmReads?{stopOnUncertain:true}:{})}),
   Promise.resolve().then(()=>load(context,true)).then(c=>validateRemoteCatalog(c,clock())).then(c=>{const age=clock()-Date.parse(c.createdAt);return Number.isFinite(age)&&age>=-60000&&age<=12*3600000;}).catch(()=>false),
   readMaintenance(resource,{clock,retry:warmReads})
 ]);
 const heartbeat=maintenance.ready;
 need(clock()-at<=MAX_AGE);
 const observation=classifyObservation(report,{heartbeat,catalogFresh},at);
 if(includeProbeCodes||combinedReads||warmReads)observation.probeCodes=probeSummary(report);
 if(warmReads){
   need(report.warmFirst===true&&typeof report.combinedFallback==='boolean');
   observation.warmFallback=report.combinedFallback;
   observation.maintenanceEvidence=maintenance;
   if(observation.main==='down'){
     need(OUTAGE_CLASSES.has(report.main_classification)&&report.main_classification===report.confirmation&&report.second);
     observation.outageClass=report.main_classification;
   }
 }
 if(combinedReads)observation.recovered=observation.main==='uncertain'&&observation.reserveReady&&report.combinedFallback===true&&report.confirmation==='healthy'&&recoveredTimeout(observation.probeCodes);
 if(!includeDiagnostics)return observation;
 return {...observation,readiness:{form:!!(report?.first?.reserve?.state==='ok'&&(!report.second||report.second.reserve?.state==='ok')),catalog:catalogFresh===true,maintenance:heartbeat===true}};
}
function statusOrigin(event){
 const entries=Object.entries(event.headers||{}).filter(([k])=>k.toLowerCase()==='origin');
 if(entries.length!==1||!ALLOWED_ORIGINS.has(entries[0][1]))return {};
 return {'Access-Control-Allow-Origin':entries[0][1],Vary:'Origin'};
}
function publicStatus(status,event,requestCheck=false){
 const headers=statusOrigin(event);
 // An instruction to use the exact QR gateway, not an assertion of health.
 if(requestCheck)return json(200,{ok:true,target:'check'},headers);
 if(!status.telemetryFresh)return status.target==='hold'?json(503,{ok:false,target:'hold'},headers):json(503,{ok:false},headers);
 return json(200,{ok:true,target:status.target},headers);
}
const mainCheckout=async()=>{const p=await probe(PROBES.find(x=>x[0]==='checkout'));return p.state==='ok';};
function chosen(checked,target){
 if(!['main','reserve'].includes(target))return hold();
 return manual.redirectTo(checked,target==='reserve'?'force_reserve':'force_main');
}
// Opt-in candidate: an individual NEW QR navigation can verify checkout
// between slow scheduled observations. Never mutate the mode, streak, order,
// or payment. Only explicit owner auto mode may use this path.
function requiresRequestProbe(status,now){
 return status?.mode==='auto'&&int(status.revision)&&status.revision>0&&status.target==='main'&&
   !(status.telemetryFresh&&status.mainHealthy&&int(status.sampleAt)&&status.sampleAt<=now+5000&&now-status.sampleAt<=REQUEST_SAMPLE_MS);
}
function createRequestProbe({clock=Date.now,verifyMain,inspect,waitMs=REQUEST_BUDGET_MS}){
 let cached=null,flight=null;
 const key=s=>s.revision+':'+(s.sampleAt??'none');
 return async(status,resource,context)=>{
   const started=clock(),id=key(status);
   if(cached?.key===id&&started>=cached.at&&started-cached.at<=REQUEST_CACHE_MS)return cached.target;
   // At most one actual probe per warm instance; a new revision never joins
   // or replaces an old revision's in-flight work.
   if(flight&&flight.key!==id)return 'hold';
   if(!flight){
     const pending={key:id};flight=pending;
     pending.promise=(async()=>{
       let target='hold';
       try{
         const ok=await Promise.resolve().then(()=>verifyMain()).catch(()=>false);
         if(ok===true)target='main';
         else if(clock()-started<waitMs){
           // The same strict two-scan classification plus fresh reserve
           // catalog/heartbeat is required; one checkout error isn't an outage.
           const result=await inspect(resource,context,started,{clock,serialReads:true});
           if(result?.at===started){
             if(result.main==='healthy')target='main';
             else if(result.main==='down'&&result.reserveReady===true)target='reserve';
           }
         }
       }catch{}
       const ended=clock();
       if(ended<started||ended-started>=waitMs)return 'hold';
       cached={key:id,at:ended,target};
       return target;
     })().finally(()=>{if(flight===pending)flight=null;});
   }
   let timer;
   try{return await Promise.race([flight.promise,new Promise(resolve=>{timer=setTimeout(()=>resolve('hold'),waitMs);})]);}
   finally{clearTimeout(timer);}
 };
}
// Shared by the actual timer and isolated trial. The trial substitutes
// its exact test namespace and a read-only retention query.
function routeNoticeText(change){
 need(change&&int(change.at)&&['main','reserve'].includes(change.from)&&['main','reserve'].includes(change.to)&&change.from!==change.to);
 const stamp=new Intl.DateTimeFormat('ru-RU',{timeZone:'Asia/Krasnoyarsk',dateStyle:'short',timeStyle:'short'}).format(new Date(change.at));
 return (change.to==='reserve'?'🟠 ХвостМаркет: QR-маршрутизатор переключился на резервную оплату.':'🟢 ХвостМаркет: QR-маршрутизатор вернул покупателей на основной сайт.')+
   '\nПодтверждённое решение автоматического мониторинга. Это не подтверждение успешной оплаты.\nВремя замера (Красноярск): '+stamp+'\n\nС уважением, команда ХвостМаркет';
}
async function runObservationCycle(resource,context,at,{clock=Date.now,started=clock(),inspect=readObservation,profile,cadenceMinutes,requirePrune=false,notifyTransition}={}){
 const controller=createController(resource.repo,{now:clock,cadenceMinutes});
 const previous=await resource.repo.getSample();
 if(previous&&previous.slot>=Math.floor(at/MINUTE))return {duplicate:true};
 const serial=profile===SERIAL_PROFILE,combined=profile===COMBINED_PROFILE,warm=profile===WARM_PROFILE;
 const observation=await inspect(resource,context,at,{clock,includeProbeCodes:[TEN_STEP,WARM_STEP].includes(cadenceMinutes),includeDiagnostics:serial||combined||warm,serialReads:serial,combinedReads:combined,warmReads:warm});
 const durationMs=clock()-started;
 need(int(durationMs)&&durationMs<=60000);
 let transition=null;
 const status=await controller.observe({...observation,durationMs,...(serial||combined||warm?{probeProfile:profile}:{})},
   {onCommitted:change=>{transition=change;}});
 try{
   if(requirePrune)need(typeof resource.prune==='function');
   if(resource.prune&&(requirePrune||pruneDue(at,profile)))await resource.prune(clock());
 }catch(e){if(requirePrune)throw e;console.log('reserve_auto_sample_prune_failed');}
 // Existing timer only; no extra state or retries after an ambiguous send.
 let notice;
 if(transition&&typeof notifyTransition==='function'){
   if(clock()-started>48000)notice='skipped_budget';
   else try{notice=await notifyTransition(transition)===true?'delivered':'unconfirmed';}
   catch{notice='unconfirmed';}
   console.info('reserve_route_notice',notice);
 }
 return {status,...(warm?{maintenanceEvidence:observation.maintenanceEvidence}:{}),...(notice?{notice}:{})};
}
function createHandler({env=process.env,clock=Date.now,open=openResource,inspect=readObservation,verifyMain=mainCheckout,verifyManual=manual.health,transportFactory=createPrivateTransport,helpTransportFactory=createHelpTransport}={}){
 const requestProbe=createRequestProbe({clock,verifyMain,inspect});
 return async(event,context)=>{
   let c;try{c=config(env);}catch{return json(503,{ok:false,stage:'configuration'});}
   const openProfile=()=>open({profile:c.profile});
   try{
     if(isHttp(event)){
       if(event.path===ROUTE){
         let resource;
         const get=async()=>resource||(resource=await openProfile());
         const control=async()=>createController((await get()).repo,{now:clock,cadenceMinutes:c.cadenceMinutes,verifyManual:async()=>verifyManual(await get(),context,{now:clock})});
         const controller={status:async()=>(await control()).status(),setMode:async(m,r)=>(await control()).setMode(m,r)};
         const max=transportFactory({token:c.token,reviewer:c.reviewer});
         const publicHelp=c.customerHelp?createPublicHelp({botId:c.reviewer.botId,now:clock,
           claim:async action=>(await get()).claimHelp(action,c.secret),
           status:controller.status,deliver:helpTransportFactory({token:c.token,botId:c.reviewer.botId})}):undefined;
         return createWebhook({enabled:true,active:true,manualOnly:false,secret:c.secret,reviewer:c.reviewer,controller,verify:max.verify,deliver:max.deliver,ack:max.ack,now:clock,publicHelp})(event);
       }
       const path=event.version==='2.0'?event.rawPath:event.url??event.path??event.rawPath;
       if(path==='/q/status'){
         if(event.httpMethod!=='GET'||Object.keys(event.queryStringParameters||{}).length||Object.keys(event.multiValueQueryStringParameters||{}).length||event.rawQueryString)return json(400,{ok:false},statusOrigin(event));
         try{const status=await createController((await openProfile()).repo,{now:clock,cadenceMinutes:c.cadenceMinutes}).status();
           return publicStatus(status,event,c.requestProbe&&requiresRequestProbe(status,clock()));}
         catch{return json(503,{ok:false},statusOrigin(event));}
       }
       const checked=manual.qrPath(event);
       if(checked?.statusCode!==302)return checked||json(404,{ok:false});
       try{
         const resource=await openProfile(),controller=createController(resource.repo,{now:clock,cadenceMinutes:c.cadenceMinutes});
         const status=await controller.status();
         if(c.requestProbe&&requiresRequestProbe(status,clock())){
           // This block is read-only and fail-closed. Do not fall through to
           // the ordinary unknown-state fallback after a failed recheck.
           try{
             const target=await requestProbe(status,resource,context);
             const latest=await controller.status();
             if(latest.revision!==status.revision||latest.mode!=='auto'||latest.target!=='main'||latest.sampleAt!==status.sampleAt){
               // A newer manual decision or confirmed scheduled target wins.
               if(latest.telemetryFresh&&!requiresRequestProbe(latest,clock()))return chosen(checked,latest.target);
               return hold();
             }
             return chosen(checked,target);
           }catch{return hold();}
         }
         // A stale reserved mode must not silently route to an unverified provider.
         if(!status.telemetryFresh&&status.target!=='main')return hold();
         if(!status.telemetryFresh&&status.target==='main')return await verifyMain()===true?chosen(checked,'main'):hold();
         return chosen(checked,status.target);
       }catch{
         // If routing state itself fails, independently check the main checkout.
         // Never assume an unavailable state store means reserve is ready.
         return await verifyMain()===true?chosen(checked,'main'):hold();
       }
     }
     if(Buffer.isBuffer(event)){need(event.length<=32768);event=event.toString('utf8');}
     if(typeof event==='string'){need(Buffer.byteLength(event)<=32768);event=JSON.parse(event);}
     need(!isHttp(event));
     // IAM-private release verification only. No DB or outbound calls.
     if(event?.action==='reserve-route-notice-status'&&Object.keys(event).length===1)
       return json(200,{ok:true,routeNoticesEnabled:c.routeNotices,customerHelpEnabled:c.customerHelp,sourceSha:c.sourceSha});
     if(event?.action==='reserve-customer-help-status'&&Object.keys(event).length===1)
       return json(200,{ok:true,customerHelpEnabled:c.customerHelp,sourceSha:c.sourceSha});
     // Exact IAM-private, positive-only incident preflight. No storage, timer,
     // payment, notification or owner-mode mutation; never reachable via HTTP.
     if(event?.action==='reserve-health-hotfix-probe'&&Object.keys(event).length===1&&c.routeNotices){
       const live=await probe(PROBES[0]);
       if(live.state!=='ok')return json(200,{ok:true,sourceSha:c.sourceSha,ready:false});
       const [pair,reserve]=await Promise.all([probeCombined(),probe(PROBES[3])]);
       return json(200,{ok:true,sourceSha:c.sourceSha,ready:pair.health.state==='ok'&&pair.checkout.state==='ok'&&reserve.state==='ok'});
     }
     if(event?.action==='reserve-auto-status'&&Object.keys(event).length===1){
       const status=await createController((await openProfile()).repo,{now:clock,cadenceMinutes:c.cadenceMinutes}).status();
       return json(200,{ok:true,status:{...status,...(c.profile?{probeProfile:c.profile}:{}),...([COMBINED_PROFILE,WARM_PROFILE].includes(c.profile)?{sourceSha:c.sourceSha}:{})}});
     }
     const started=clock(),at=timerEvent(event,c,started),resource=await openProfile();
     const result=await runObservationCycle(resource,context,at,{clock,started,inspect,profile:c.profile,cadenceMinutes:c.cadenceMinutes,
       notifyTransition:c.routeNotices?async change=>transportFactory({token:c.token,reviewer:c.reviewer}).deliver({text:routeNoticeText(change)}):undefined});
     return json(200,result.duplicate?{ok:true,duplicate:true}:{ok:true,status:result.status,...(result.notice?{notice:result.notice}:{})});
   }catch{return json(503,{ok:false,stage:'auto_router'});}
 };
}
module.exports={handler:createHandler(),createHandler,runObservationCycle,maintenanceCode,readMaintenance,config,timerEvent,openResource,readObservation,oldSampleKeys,pruneDue,deleteExpiredSamples,publicStatus,chosen,requiresRequestProbe,createRequestProbe,ALLOWED_ORIGINS,PAYLOAD,ECONOMY_PAYLOAD,TEN_PAYLOAD,SERIAL_PAYLOAD,SERIAL_PROFILE,COMBINED_PAYLOAD,COMBINED_PROFILE,WARM_PAYLOAD,WARM_PROFILE};
