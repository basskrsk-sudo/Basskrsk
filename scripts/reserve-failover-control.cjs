'use strict';
// A single shared routing decision. No DNS, payment or provider mutations.
// Minute observations and manual commands have separate immutable key spaces:
// health can never overwrite an operator's explicit mode.
const {route:qrRoute}=require('./reserve-qr-redirect.cjs');
const MINUTE=60000,MAX_AGE=150000,RECOVERY=6,FAILURES=3;
const ECONOMY_STEP=5,ECONOMY_MAX_AGE=375000;
const TEN_STEP=10,TEN_MAX_AGE=675000;
const COMBINED_PROFILE='combined-v5';
const WARM_PROFILE='warm-first-v6',WARM_STEP=3,WARM_MAX_AGE=315000,WARM_FAILURES=2;
const OUTAGE_CLASSES=new Set(['main_unavailable','main_storage_failure','main_unreachable']);
const validCadence=n=>[1,WARM_STEP,ECONOMY_STEP,TEN_STEP].includes(n);
const diagnosticProfile=p=>['serial-v4',COMBINED_PROFILE,WARM_PROFILE].includes(p);
const failureLimit=n=>n===WARM_STEP?WARM_FAILURES:FAILURES;
const PROBE_NAMES=['live','health','checkout','reserve'];
const PROBE_CODES=new Set(['ok','form_available','http_5xx','unexpected_http','unexpected_form','invalid_json','unexpected_live','database_or_storage','unexpected_health','unexpected_checkout','timeout','request_failed','no_stock','sample_changed','invalid_price','pricing_mismatch','receipt_mismatch','db_read_error','payment_not_configured','unknown']);
const summarizeScan=p=>Object.fromEntries(PROBE_NAMES.map(k=>[k,PROBE_CODES.has(p?.[k]?.code)?p[k].code:'unknown']));
function probeSummary(report){return {first:summarizeScan(report?.first),second:report?.second?summarizeScan(report.second):null};}
const validScan=p=>p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).length===4&&PROBE_NAMES.every(k=>PROBE_CODES.has(p[k]));
const validSummary=p=>p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).length===2&&validScan(p.first)&&(p.second===null||validScan(p.second));
// A recovered combined transport timeout is NOT a clean health sample.
const recoveredTimeout=p=>validSummary(p)&&p.first.live==='ok'&&p.first.health==='timeout'&&p.first.checkout==='timeout'&&p.first.reserve==='form_available'&&!!p.second&&p.second.live==='ok'&&p.second.health==='ok'&&p.second.checkout==='ok'&&p.second.reserve==='form_available';
const sampleCadence=s=>s?.cadenceMinutes??1;
const maxAge=n=>n===WARM_STEP?WARM_MAX_AGE:n===TEN_STEP?TEN_MAX_AGE:n===ECONOMY_STEP?ECONOMY_MAX_AGE:MAX_AGE;
const MODES=new Set(['auto','force_reserve','force_main']);
const HEALTH=new Set(['healthy','down','uncertain']);
const requireOK=ok=>{if(!ok)throw Error('reserve_control_invalid');};
const minute=ms=>Math.floor(ms/MINUTE);
const int=v=>Number.isSafeInteger(v)&&v>=0;
const padded=n=>{requireOK(int(n)&&n<1e12);return String(n).padStart(12,'0');};
const initial=()=>({rev:0,mode:'auto',at:0,actor:'initial'});
function validateMode(m){
 requireOK(m&&int(m.rev)&&m.rev<1e12&&MODES.has(m.mode)&&int(m.at)&&['initial','owner'].includes(m.actor));
 if(m.evidence!==undefined){
   const e=m.evidence;
   requireOK(m.actor==='owner'&&m.mode!=='auto'&&e&&int(e.at)&&e.at<=m.at&&m.at-e.at<=MAX_AGE&&HEALTH.has(e.main)&&typeof e.reserveReady==='boolean');
 }
 return m;
}
function validateSample(s){
 requireOK(s&&int(s.at)&&int(s.slot)&&s.slot===minute(s.at)&&HEALTH.has(s.main)&&typeof s.reserveReady==='boolean'&&['main','reserve'].includes(s.autoTarget)&&int(s.failures)&&s.failures<=failureLimit(sampleCadence(s))&&int(s.healthy)&&s.healthy<=RECOVERY);
 requireOK(validCadence(sampleCadence(s))&&(sampleCadence(s)===1||s.slot%sampleCadence(s)===0));
 if(s.durationMs!==undefined)requireOK(int(s.durationMs)&&s.durationMs<=60000);
 if(s.probeCodes!==undefined)requireOK([TEN_STEP,WARM_STEP].includes(sampleCadence(s))&&validSummary(s.probeCodes));
 if(sampleCadence(s)===WARM_STEP)requireOK(s.probeProfile===WARM_PROFILE);
 if(s.probeProfile!==undefined){const d=s.readiness;
   requireOK(diagnosticProfile(s.probeProfile)&&sampleCadence(s)===(s.probeProfile===WARM_PROFILE?WARM_STEP:TEN_STEP)&&validSummary(s.probeCodes)&&d&&typeof d==='object'&&Object.keys(d).sort().join(',')==='catalog,form,maintenance'&&Object.values(d).every(x=>typeof x==='boolean')&&Object.values(d).every(Boolean)===s.reserveReady);
 }
 if(s.probeProfile===COMBINED_PROFILE){
   requireOK(typeof s.recovered==='boolean'&&(!s.recovered||s.main==='uncertain'&&s.reserveReady&&recoveredTimeout(s.probeCodes)));
 }else requireOK(s.recovered===undefined);
 if(s.probeProfile===WARM_PROFILE){
   requireOK(int(s.durationMs)&&typeof s.warmFallback==='boolean');
   if(s.main==='down'){
     requireOK(s.warmFallback===true&&OUTAGE_CLASSES.has(s.outageClass)&&s.probeCodes.second!==null&&
       s.probeCodes.first.reserve==='form_available'&&s.probeCodes.second.reserve==='form_available');
   }else requireOK(s.outageClass===undefined);
   if(s.main==='healthy')requireOK(s.warmFallback===false&&s.probeCodes.second===null&&
     ['live','health','checkout'].every(k=>s.probeCodes.first[k]==='ok'));
   if(s.main==='uncertain')requireOK(s.warmFallback===true);
 }else requireOK(s.warmFallback===undefined&&s.outageClass===undefined);
 return s;
}
function observation(previous,{at,main,reserveReady,durationMs,probeCodes,probeProfile,readiness,recovered,warmFallback,outageClass},cadenceMinutes=1){
 requireOK(int(at)&&HEALTH.has(main)&&typeof reserveReady==='boolean'&&validCadence(cadenceMinutes));
 if(previous)validateSample(previous);
 const slot=minute(at);
 requireOK(cadenceMinutes===1||slot%cadenceMinutes===0);
 if(previous&&slot<=previous.slot)return null;
 const compatible=previous&&sampleCadence(previous)===cadenceMinutes&&previous.probeProfile===probeProfile;
 const contiguous=compatible&&slot===previous.slot+cadenceMinutes;
 const limit=failureLimit(cadenceMinutes);
 const failures=main==='down'&&reserveReady?Math.min(limit,(contiguous?previous.failures:0)+1):0;
 const healthy=main==='healthy'?Math.min(RECOVERY,(contiguous?previous.healthy:0)+1):0;
 let autoTarget=compatible?previous.autoTarget:'main';
 if(failures>=limit)autoTarget='reserve';
 if(healthy>=RECOVERY)autoTarget='main';
 return validateSample({at,slot,main,reserveReady,autoTarget,failures,healthy,...(cadenceMinutes===1?{}:{cadenceMinutes,...(durationMs===undefined?{}:{durationMs}),...(probeCodes===undefined?{}:{probeCodes}),...(probeProfile===undefined?{}:{probeProfile,readiness}),...(recovered===undefined?{}:{recovered}),...(warmFallback===undefined?{}:{warmFallback}),...(outageClass===undefined?{}:{outageClass})})});
}
function fresh(sample,now,cadenceMinutes=1){return !!sample&&sampleCadence(sample)===cadenceMinutes&&int(now)&&sample.at<=now+5000&&now-sample.at<=maxAge(cadenceMinutes);}
function decision(mode,sample,now,cadenceMinutes=1){
 validateMode(mode);requireOK(validCadence(cadenceMinutes));
 if(sample)validateSample(sample);
 const current=fresh(sample,now,cadenceMinutes);
 // A confirmed operator command performs an immediate health check.
 // A newer scheduled observation supersedes its evidence.
 const e=mode.evidence;
 const manualCurrent=cadenceMinutes!==1&&mode.mode!=='auto'&&!!e&&e.at<=now+5000&&now-e.at<=maxAge(cadenceMinutes)&&(!current||e.at>=sample.at);
 const evidence=manualCurrent?e:current?sample:null;
 const healthy=evidence?.main==='healthy',reserveReady=evidence?.reserveReady===true;
 const selected=mode.mode==='force_reserve'?'reserve':mode.mode==='force_main'||(cadenceMinutes===WARM_STEP&&mode.rev===0)?'main':sampleCadence(sample)===cadenceMinutes?(sample?.autoTarget||'main'):'main';
 // Stale telemetry must not be interpreted as a proven outage or healthy reserve.
 // Default to the existing main ingress if no confirmed failover exists.
 const target=selected==='reserve'?(reserveReady?'reserve':'hold'):'main';
 return {mode:mode.mode,revision:mode.rev,target,main:evidence?.main||'unknown',reserveReady,mainHealthy:healthy,telemetryFresh:!!evidence,failures:current?sample.failures:0,healthy:current?sample.healthy:0,
   ...(cadenceMinutes!==1?{cadenceMinutes,sampleAt:current?sample.at:null,observationMs:current?(sample.durationMs??null):null,...([TEN_STEP,WARM_STEP].includes(cadenceMinutes)&&current&&sample.probeCodes?{probeCodes:sample.probeCodes}:{}),...(current&&diagnosticProfile(sample.probeProfile)?{sampleProfile:sample.probeProfile,readiness:sample.readiness,...(sample.probeProfile===COMBINED_PROFILE?{recovered:sample.recovered,sampleMain:sample.main,sampleReserveReady:sample.reserveReady}:sample.probeProfile===WARM_PROFILE?{warmFallback:sample.warmFallback,sampleMain:sample.main,sampleReserveReady:sample.reserveReady,...(sample.outageClass?{outageClass:sample.outageClass}:{})}:{})}:{})}:{})};
}
function allowedMode(next,sample,now,cadenceMinutes=1){
 if(next==='auto')return true;
 if(!fresh(sample,now,cadenceMinutes))return false;
 if(next==='force_reserve')return sample.reserveReady===true;
 if(next==='force_main')return sample.main==='healthy';
 return false;
}
function routePlan(event,status){
 if(!status||!['main','reserve','hold'].includes(status.target))return {action:'main'};
 if(status.target==='main')return {action:'main'};
 // Never send cookies, arbitrary query data, POSTs or webhook traffic to the
 // reserve checkout. The existing strict QR allowlist is the only redirect.
 const result=qrRoute(event,true);
 if(status.target==='reserve'&&result.statusCode===302)return {action:'redirect',response:result};
 if(result.statusCode===302)return {action:'hold',response:{statusCode:503,headers:{'Cache-Control':'no-store','Content-Type':'text/plain; charset=utf-8','Retry-After':'60'},body:'Резервная оплата временно недоступна. Не повторяйте уже начатый платёж.'}};
 return {action:'main'};
}
function createRepository(pool,typed,decode,{testId,live=false,sampleProfile}={}){
 requireOK(pool&&typeof pool.withSessionRetry==='function'&&typeof typed?.utf8==='function'&&typeof decode==='function');
 requireOK((live===true&&testId===undefined)||(live===false&&typeof testId==='string'&&/^[a-f0-9]{32}$/.test(testId)));
 requireOK(sampleProfile===undefined||(live===true&&[COMBINED_PROFILE,WARM_PROFILE].includes(sampleProfile)));
 const prefix=live?'control:reserve:v1:':'test:control:reserve:'+testId+':';
 // Share owner revisions; keep v5/v6 scheduled observations separate.
 const kindPrefix=kind=>kind==='sample'&&sampleProfile===WARM_PROFILE?'control:reserve:v6:':kind==='sample'&&sampleProfile===COMBINED_PROFILE?'control:reserve:v5:':prefix;
 const checkProfile=(kind,v)=>{if(kind==='sample'&&sampleProfile===WARM_PROFILE)requireOK(v.probeProfile===WARM_PROFILE);return v;};
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 function read(result,max){
   const set=result?.resultSets?.[0];
   requireOK(Array.isArray(set?.rows)&&set.rows.length<=max&&!set.truncated);
   const rows=decode(set);requireOK(Array.isArray(rows)&&rows.length===set.rows.length);
   return rows;
 }
 function parse(row,kind){
   requireOK(typeof row?.k==='string'&&row.k.startsWith(kindPrefix(kind)+kind+':')&&typeof row.v==='string'&&row.v.length<=2048);
   const v=checkProfile(kind,kind==='mode'?validateMode(JSON.parse(row.v)):validateSample(JSON.parse(row.v)));
   requireOK(row.k===kindPrefix(kind)+kind+':'+padded(kind==='mode'?v.rev:v.slot));
   return v;
 }
 async function latest(kind){
   const start=kindPrefix(kind)+kind+':',end=kindPrefix(kind)+kind+';';
   const rows=read(await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key >= $start AND event_key < $end ORDER BY event_key DESC LIMIT 1;',{'$start':start,'$end':end}),1);
   return rows.length?parse(rows[0],kind):null;
 }
 async function insert(kind,value){
   const v=checkProfile(kind,kind==='mode'?validateMode(value):validateSample(value));
   const key=kindPrefix(kind)+kind+':'+padded(kind==='mode'?v.rev:v.slot),payload=JSON.stringify(v);
   try{
     await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':key,'$value':payload});
     return true;
   }catch(e){
     if(![e?.constructor?.status,e?.code,e?.status].includes(400120))throw e;
     const rows=read(await query('DECLARE $key AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key=$key;',{'$key':key}),1);
     if(rows.length!==1)throw e;
     parse(rows[0],kind);
     return false;
   }
 }
 // Test-only cleanup, bounded to this random namespace. No range DELETE.
 async function cleanup(){
   requireOK(!live);
   const rows=read(await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key >= $start AND event_key < $end ORDER BY event_key LIMIT 101;',{'$start':prefix,'$end':prefix.slice(0,-1)+';'}),100);
   for(const row of rows){
     const kind=row.k.startsWith(prefix+'mode:')?'mode':'sample';parse(row,kind);
     await query('DECLARE $key AS Utf8; DELETE FROM reserve_events WHERE event_key=$key;',{'$key':row.k});
   }
   requireOK(!await latest('mode')&&!await latest('sample'));
   return true;
 }
 return {getMode:async()=>await latest('mode')||initial(),getSample:()=>latest('sample'),insertMode:v=>insert('mode',v),insertSample:v=>insert('sample',v),cleanup};
}
function createController(repository,{now=Date.now,cadenceMinutes=1,verifyManual}={}){
 requireOK(validCadence(cadenceMinutes)&&(verifyManual===undefined||cadenceMinutes!==1&&typeof verifyManual==='function'));
 async function status(){const [mode,sample]=await Promise.all([repository.getMode(),repository.getSample()]);return decision(mode,sample,now(),cadenceMinutes);}
 return {
   status,
   async observe(input,{onCommitted}={}){
     requireOK(input&&int(input.at)&&input.at<=now()+5000&&now()-input.at<=MAX_AGE);
     const previous=await repository.getSample();
     const sample=observation(previous,input,cadenceMinutes);
     const inserted=sample?await repository.insertSample(sample):false;
     const current=await status();
     // Only the winner of the unique INSERT can notify, and only if the
     // committed scheduled observation still determines the automatic route.
     if(inserted===true&&typeof onCommitted==='function'&&previous&&
        previous.probeProfile===sample.probeProfile&&sample.probeProfile===WARM_PROFILE&&
        previous.autoTarget!==sample.autoTarget&&current.mode==='auto'&&
        current.telemetryFresh&&current.sampleAt===sample.at&&current.target===sample.autoTarget)
       onCommitted({from:previous.autoTarget,to:sample.autoTarget,at:sample.at});
     return current;
   },
   async setMode(next,expectedRevision){
     requireOK(MODES.has(next)&&int(expectedRevision));
     const [current,sample]=await Promise.all([repository.getMode(),repository.getSample()]);
     if(current.rev!==expectedRevision)return {changed:false,reason:'stale',status:await status()};
     let evidence;
     if(verifyManual&&next!=='auto'){
       // Only an authenticated and explicitly confirmed owner action reaches this.
       const at=now();
       let checked;try{checked=await verifyManual(next);}catch{}
       if(!checked||!HEALTH.has(checked.main)||typeof checked.reserveReady!=='boolean'||now()-at>MAX_AGE||
          !(next==='force_reserve'?checked.reserveReady:checked.main==='healthy'))return {changed:false,reason:'unverified',status:await status()};
       evidence={at,main:checked.main,reserveReady:checked.reserveReady};
       if((await repository.getMode()).rev!==expectedRevision)return {changed:false,reason:'stale',status:await status()};
     }else{
       if(!allowedMode(next,sample,now(),cadenceMinutes)||((verifyManual||cadenceMinutes===WARM_STEP)&&next==='auto'&&!fresh(sample,now(),cadenceMinutes)))return {changed:false,reason:'unverified',status:await status()};
       // v5 may enter auto only on fresh scheduled main and reserve evidence.
       // Manual evidence and recovered timeouts cannot authorize auto mode.
       if(next==='auto'&&(sample?.probeProfile===COMBINED_PROFILE||cadenceMinutes===WARM_STEP)&&!(sample?.main==='healthy'&&sample.reserveReady&&sample.healthy>=2&&sample.autoTarget==='main'))return {changed:false,reason:'unverified',status:await status()};
       if(current.mode===next)return {changed:false,reason:'already',status:await status()};
     }
     // Unique revision INSERT is the compare-and-set. An explicit fresh check
     // may renew an already forced mode without changing the automatic streak.
     const saved=await repository.insertMode({rev:current.rev+1,mode:next,at:now(),actor:'owner',...(evidence?{evidence}:{})});
     return {changed:saved,reason:saved?'saved':'stale',status:await status()};
   }
 };
}
function heartbeatReady(h,t,now){
 return !!(h?.v===2&&t?.v===2&&h.release==='live-integrated-timer-r2'&&t.release===h.release&&h.triggerId==='a1siua5oijdgjfj32gga'&&h.stage==='done'&&t.stage==='done'&&h.ok===true&&h.complete===true&&h.at===t.at&&int(h.at)&&h.at<=now+5000&&now-h.at<=420000&&t.shape&&['object','hasMessages','bounded','type','folder','trigger','payload','fresh','noOperatorAction'].every(k=>t.shape[k]===true));
}
function classifyObservation(report,{heartbeat,catalogFresh},now){
 const main=report?.decision==='keep_main'?'healthy':report?.decision==='candidate_reserve'?'down':'uncertain';
 const reserveReady=!!(report?.first?.reserve?.state==='ok'&&(!report.second||report.second.reserve?.state==='ok')&&heartbeat===true&&catalogFresh===true);
 return {at:now,main,reserveReady};
}
module.exports={MINUTE,MAX_AGE,ECONOMY_STEP,ECONOMY_MAX_AGE,TEN_STEP,TEN_MAX_AGE,COMBINED_PROFILE,WARM_STEP,WARM_MAX_AGE,WARM_PROFILE,OUTAGE_CLASSES,recoveredTimeout,probeSummary,observation,decision,allowedMode,routePlan,createRepository,createController,heartbeatReady,classifyObservation,initial};
