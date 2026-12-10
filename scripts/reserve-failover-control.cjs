'use strict';
// A single shared routing decision. No DNS, payment or provider mutations.
// Minute observations and manual commands have separate immutable key spaces:
// health can never overwrite an operator's explicit mode.
const {route:qrRoute}=require('./reserve-qr-redirect.cjs');
const MINUTE=60000,MAX_AGE=150000,RECOVERY=6,FAILURES=3;
const MODES=new Set(['auto','force_reserve','force_main']);
const HEALTH=new Set(['healthy','down','uncertain']);
const requireOK=ok=>{if(!ok)throw Error('reserve_control_invalid');};
const minute=ms=>Math.floor(ms/MINUTE);
const int=v=>Number.isSafeInteger(v)&&v>=0;
const padded=n=>{requireOK(int(n)&&n<1e12);return String(n).padStart(12,'0');};
const initial=()=>({rev:0,mode:'auto',at:0,actor:'initial'});
function validateMode(m){
 requireOK(m&&int(m.rev)&&m.rev<1e12&&MODES.has(m.mode)&&int(m.at)&&['initial','owner'].includes(m.actor));
 return m;
}
function validateSample(s){
 requireOK(s&&int(s.at)&&int(s.slot)&&s.slot===minute(s.at)&&HEALTH.has(s.main)&&typeof s.reserveReady==='boolean'&&['main','reserve'].includes(s.autoTarget)&&int(s.failures)&&s.failures<=FAILURES&&int(s.healthy)&&s.healthy<=RECOVERY);
 return s;
}
function observation(previous,{at,main,reserveReady}){
 requireOK(int(at)&&HEALTH.has(main)&&typeof reserveReady==='boolean');
 if(previous)validateSample(previous);
 const slot=minute(at);
 if(previous&&slot<=previous.slot)return null;
 const contiguous=previous&&slot===previous.slot+1;
 const failures=main==='down'&&reserveReady?Math.min(FAILURES,(contiguous?previous.failures:0)+1):0;
 const healthy=main==='healthy'?Math.min(RECOVERY,(contiguous?previous.healthy:0)+1):0;
 let autoTarget=previous?.autoTarget||'main';
 if(failures>=FAILURES)autoTarget='reserve';
 if(healthy>=RECOVERY)autoTarget='main';
 return validateSample({at,slot,main,reserveReady,autoTarget,failures,healthy});
}
function fresh(sample,now){return !!sample&&int(now)&&sample.at<=now+5000&&now-sample.at<=MAX_AGE;}
function decision(mode,sample,now){
 validateMode(mode);
 if(sample)validateSample(sample);
 const current=fresh(sample,now),healthy=current&&sample.main==='healthy',reserveReady=current&&sample.reserveReady;
 const selected=mode.mode==='force_reserve'?'reserve':mode.mode==='force_main'?'main':sample?.autoTarget||'main';
 // Stale telemetry must not be interpreted as a proven outage or healthy reserve.
 // Default to the existing main ingress if no confirmed failover exists.
 const target=selected==='reserve'?(reserveReady?'reserve':'hold'):'main';
 return {mode:mode.mode,revision:mode.rev,target,main:current?sample.main:'unknown',reserveReady:!!reserveReady,mainHealthy:!!healthy,telemetryFresh:!!current,failures:current?sample.failures:0,healthy:current?sample.healthy:0};
}
function allowedMode(next,sample,now){
 if(next==='auto')return true;
 if(!fresh(sample,now))return false;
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
function createRepository(pool,typed,decode,{testId,live=false}={}){
 requireOK(pool&&typeof pool.withSessionRetry==='function'&&typeof typed?.utf8==='function'&&typeof decode==='function');
 requireOK((live===true&&testId===undefined)||(live===false&&typeof testId==='string'&&/^[a-f0-9]{32}$/.test(testId)));
 const prefix=live?'control:reserve:v1:':'test:control:reserve:'+testId+':';
 const query=(sql,params)=>pool.withSessionRetry(s=>s.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 function read(result,max){
   const set=result?.resultSets?.[0];
   requireOK(Array.isArray(set?.rows)&&set.rows.length<=max&&!set.truncated);
   const rows=decode(set);requireOK(Array.isArray(rows)&&rows.length===set.rows.length);
   return rows;
 }
 function parse(row,kind){
   requireOK(typeof row?.k==='string'&&row.k.startsWith(prefix+kind+':')&&typeof row.v==='string'&&row.v.length<=2048);
   const v=kind==='mode'?validateMode(JSON.parse(row.v)):validateSample(JSON.parse(row.v));
   requireOK(row.k===prefix+kind+':'+padded(kind==='mode'?v.rev:v.slot));
   return v;
 }
 async function latest(kind){
   const start=prefix+kind+':',end=prefix+kind+';';
   const rows=read(await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key >= $start AND event_key < $end ORDER BY event_key DESC LIMIT 1;',{'$start':start,'$end':end}),1);
   return rows.length?parse(rows[0],kind):null;
 }
 async function insert(kind,value){
   const v=kind==='mode'?validateMode(value):validateSample(value);
   const key=prefix+kind+':'+padded(kind==='mode'?v.rev:v.slot),payload=JSON.stringify(v);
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
function createController(repository,{now=Date.now}={}){
 async function status(){const [mode,sample]=await Promise.all([repository.getMode(),repository.getSample()]);return decision(mode,sample,now());}
 return {
   status,
   async observe(input){
     requireOK(input&&int(input.at)&&input.at<=now()+5000&&now()-input.at<=MAX_AGE);
     const sample=observation(await repository.getSample(),input);
     if(sample)await repository.insertSample(sample);
     return status();
   },
   async setMode(next,expectedRevision){
     requireOK(MODES.has(next)&&int(expectedRevision));
     const [current,sample]=await Promise.all([repository.getMode(),repository.getSample()]);
     if(current.rev!==expectedRevision)return {changed:false,reason:'stale',status:await status()};
     if(!allowedMode(next,sample,now()))return {changed:false,reason:'unverified',status:await status()};
     if(current.mode===next)return {changed:false,reason:'already',status:await status()};
     // Unique revision INSERT is the compare-and-set. Two competing commands
     // cannot both commit the same revision. Old confirmations cannot undo a new one.
     const saved=await repository.insertMode({rev:current.rev+1,mode:next,at:now(),actor:'owner'});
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
module.exports={MINUTE,MAX_AGE,observation,decision,allowedMode,routePlan,createRepository,createController,heartbeatReady,classifyObservation,initial};
