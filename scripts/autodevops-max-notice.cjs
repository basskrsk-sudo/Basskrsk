'use strict';
// Send only a fixed signed result to Amvera. GitHub runners have no verified
// connection to the MAX API. Do not retry an uncertain relay request.
const fs=require('node:fs');
const {ROUTE,sign}=require('../server/autodevops-max-relay.cjs');
const {DELAYS}=require('./verify-amvera-release.cjs');
const REPO='basskrsk-sudo/Basskrsk',ORIGIN=new URL('https://хвостмаркет.рф').origin;
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const safeId=(v,positive=false)=>typeof v==='string'&&/^-?[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v))&&(!positive||Number(v)>0);
function binding(raw){
 const b=JSON.parse(raw);
 if(!b||Object.keys(b).sort().join(',')!=='groups,reviewer'||
    !b.reviewer||Object.keys(b.reviewer).sort().join(',')!=='botId,chatId,userId'||
    !b.groups||Object.keys(b.groups).sort().join(',')!=='max,telegram')throw Error('binding');
 const r=b.reviewer;
 if(!safeId(r.chatId)||!safeId(r.userId,true)||!safeId(r.botId,true)||r.userId===r.botId||
    !safeId(b.groups.max)||!safeId(b.groups.telegram)||Number(b.groups.max)>=0||Number(b.groups.telegram)>=0||
    r.chatId===b.groups.max)throw Error('binding');
 return r;
}
// Empty preserves the existing main integration. An explicit production
// cutover accepts only the exact production workflow ref. Unknown values
// never authorize notification; no new HMAC key or relay destination.
function releaseBranch(env){
 const branch=env.HM_AMVERA_RELEASE_BRANCH;
 return branch===undefined||branch===''?'main':branch==='main'||branch==='production'?branch:null;
}
function allowed(env){
 const branch=releaseBranch(env);
 return !!branch&&env.GITHUB_REPOSITORY===REPO&&env.GITHUB_REF==='refs/heads/'+branch&&
  env.GITHUB_WORKFLOW_REF===REPO+'/.github/workflows/amvera-release-confirmation.yml@refs/heads/'+branch&&
  env.GITHUB_EVENT_NAME==='push'&&env.GITHUB_RUN_ATTEMPT==='1'&&sha(env.GITHUB_SHA)&&
  typeof env.GITHUB_RUN_ID==='string'&&/^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID);
}
function reportState(r){
 if(!r||typeof r!=='object'||Array.isArray(r)||typeof r.expectedFingerprint!=='string'||
    !/^[a-f0-9]{64}$/.test(r.expectedFingerprint)||typeof r.deployed!=='boolean'||typeof r.ready!=='boolean'||
    !Number.isInteger(r.liveRequests)||r.liveRequests<1||r.liveRequests>DELAYS.length||
    r.paymentsCreated!==0||r.actualPaymentVerified!==false||r.readinessRequests!==(r.deployed?1:0)||
    (r.ready&&(!r.deployed||r.reason!=='confirmed')))return 'unknown';
 return r.ready?'ready':r.deployed?'readiness_unconfirmed':'revision_unconfirmed';
}
async function notify(env,r,{fetchImpl=fetch,now=Date.now}={}){
 if(!allowed(env))return {status:'skipped',reason:'untrusted_or_retry'};
 let p,sig;
 try{
  p={version:1,runId:env.GITHUB_RUN_ID,sha:env.GITHUB_SHA,state:reportState(r),issuedAt:now(),reviewer:binding(env.RESERVE_CLUB_BINDING)};
  sig=sign(p,env.RESERVE_MAIN_MAX_WEBHOOK_SECRET);
 }catch{return {status:'unconfirmed',reason:'configuration_unconfirmed'};}
 try{
  const res=await fetchImpl(ORIGIN+ROUTE,{method:'POST',redirect:'error',
   headers:{'Content-Type':'application/json','X-HM-AutoDevOps-Signature':sig},
   body:JSON.stringify(p),signal:AbortSignal.timeout(18000)});
  if(res.status!==200){
   const code=res.status;
   return {status:'unconfirmed',reason:'relay_http_'+([401,403,404,409,429].includes(code)?code:code>=500&&code<600?'5xx':'other')};
  }
  const b=await res.json();
  return b?.ok===true&&b.delivery==='confirmed'&&Object.keys(b).length===2?
   {status:'confirmed',reason:'private_receipt_confirmed'}:{status:'unconfirmed',reason:'relay_receipt_unconfirmed'};
 }catch(e){return {status:'unconfirmed',reason:e?.name==='TimeoutError'||e?.name==='AbortError'?'relay_timeout':'relay_network'};}
}
async function main(){
 let r=null;
 try{
  const file=process.env.HM_RELEASE_REPORT;
  if(file&&fs.statSync(file).size<=4096)r=JSON.parse(fs.readFileSync(file,'utf8'));
 }catch{}
 const result=await notify(process.env,r);
 console.log('AutoDevOps private MAX notice: '+result.status);
 console.log('AutoDevOps MAX relay diagnostic: '+result.reason);
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '\nPrivate MAX notification: '+result.status+' ('+result.reason+'). No retry on ambiguous delivery.\n');
 if(result.status==='unconfirmed')process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('AutoDevOps private notification unavailable');process.exitCode=1;});
module.exports={releaseBranch,allowed,binding,reportState,notify};
