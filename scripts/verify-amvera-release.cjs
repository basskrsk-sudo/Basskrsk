'use strict';
// Bounded positive-only release confirmation; never create orders or payments.
const fs=require('node:fs'),path=require('node:path');
const {fingerprint,valid}=require('./release-fingerprint.cjs');
const ORIGIN=new URL('https://хвостмаркет.рф').origin;
// A cold Amvera image rebuild can take longer than the old 325-second
// window. Poll liveness cheaply, roughly once a minute, for 15 minutes.
// Keep the combined storage/checkout readiness read limited to one call.
const DELAYS=Object.freeze([15,...Array(14).fill(60),45]);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function get(route,fetchImpl=fetch){
 if(!['/api/live','/api/qr-readiness'].includes(route))throw Error('Unexpected release check route');
 try{
  const res=await fetchImpl(ORIGIN+route,{method:'GET',redirect:'error',cache:'no-store',
   headers:{Accept:'application/json','Cache-Control':'no-cache'},signal:AbortSignal.timeout(10000)});
  const header=res.headers.get('x-hm-release-fingerprint');
  const noStore=/(?:^|,)\s*no-store\s*(?:,|$)/i.test(res.headers.get('cache-control')||'');
  if(res.status!==200||!noStore||!res.headers.get('content-type')?.toLowerCase().startsWith('application/json')){
   await res.body?.cancel().catch(()=>{});
   return {ok:false,code:'http_or_cache_unconfirmed'};
  }
  const reader=res.body?.getReader();if(!reader)return {ok:false,code:'missing_body'};
  const chunks=[];let size=0;
  try{
   for(;;){const {done,value}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>131072)return {ok:false,code:'body_limit'};
    chunks.push(Buffer.from(value));}
  }finally{await reader.cancel().catch(()=>{});}
  let data;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return {ok:false,code:'invalid_json'};}
  return {ok:true,code:'ok',fingerprint:valid(header)?header:null,data};
 }catch{return {ok:false,code:'transport_unconfirmed'};}
}
function healthy(data){
 return data?.version===1&&data.status==='ok'&&data.health?.status==='ok'&&
  data.health.checks?.database==='ok'&&data.health.checks?.storage==='ok'&&
  data.checkout?.status==='ok'&&data.checkout.code==='ok';
}
async function verify(expected,{read=get,wait=sleep,delays=DELAYS}={}){
 if(!valid(expected))throw Error('Invalid expected fingerprint');
 const result={expectedFingerprint:expected,liveRequests:0,readinessRequests:0,
  deployed:false,ready:false,paymentsCreated:0,actualPaymentVerified:false,
  healthyPreviousRevisionRequests:0,unconfirmedLiveRequests:0};
 for(const delay of delays){
  await wait(delay*1000);result.liveRequests++;
  const live=await read('/api/live');
  if(!live.ok||live.data?.status!=='ok'||live.fingerprint!==expected){
   if(live.ok&&live.data?.status==='ok'&&valid(live.fingerprint)&&live.fingerprint!==expected)
    result.healthyPreviousRevisionRequests++;
   else result.unconfirmedLiveRequests++;
   result.reason=!live.ok?live.code:live.fingerprint!==expected?'revision_unconfirmed':'liveness_unconfirmed';
   continue;
  }
  result.deployed=true;result.readinessRequests++;
  const ready=await read('/api/qr-readiness');
  result.ready=ready.ok===true&&ready.fingerprint===expected&&healthy(ready.data);
  result.reason=result.ready?'confirmed':ready.fingerprint!==expected?'readiness_revision_unconfirmed':'checkout_or_storage_unconfirmed';
  return result;
 }
 return result;
}
async function main(){
 const result=await verify(fingerprint(path.resolve(__dirname,'..')));
 console.log(JSON.stringify(result));
 if(process.env.HM_RELEASE_REPORT)fs.writeFileSync(process.env.HM_RELEASE_REPORT,JSON.stringify(result),{mode:0o600});
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '## Amvera release confirmation\n\n'+
  (result.ready?'Deployed application fingerprint and checkout readiness confirmed.':
   result.deployed?'Application fingerprint confirmed; checkout/storage readiness not confirmed.':
   'Expected application fingerprint not confirmed. This is not proof of an outage.')+
  '\n\nLive requests: '+result.liveRequests+'; healthy non-target revision responses: '+result.healthyPreviousRevisionRequests+'; unconfirmed liveness responses: '+result.unconfirmedLiveRequests+'; combined readiness requests: '+result.readinessRequests+
  '. No orders or payments created. Actual payment provider transaction not verified.\n');
 if(!result.ready)process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('Release confirmation unavailable');process.exitCode=1;});
module.exports={verify,healthy,get,DELAYS};
