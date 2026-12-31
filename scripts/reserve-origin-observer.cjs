'use strict';
// Candidate only: not wired into the serving QR controller, timer or release.
// Reuse the existing warm-first classification without changing its request
// cadence, retry policy or public customer redirects.
const https=require('node:https');
const {PROBES,COMBINED_ROUTE,observeWarmFirst,probe,probeCombined}=require('./reserve-health-observer.cjs');
const ORIGIN='tajga-basskrsk.msk1.amvera.tech';
const MAIN_HOST=new URL('https://хвостмаркет.рф').hostname;
const MAIN_IP='185.147.26.234';
const AUTHORITIES=['ns1.host67.com','ns2.host67.com','ns3.host67.com'];
const PRIMARY=new Map([...PROBES.slice(0,3).map(p=>p[1]),COMBINED_ROUTE].map(url=>[url,new URL(url).pathname]));
const RESERVE=PROBES[3][1];
const LIMIT=128*1024;
function directGet(path,options,request=https.request){
 return new Promise((resolve,reject)=>{
  const signal=options.signal;
  if(!signal||signal.aborted){reject(Object.assign(Error('aborted'),{name:'AbortError'}));return;}
  let req;
  // TLS identity is the provider's technical hostname. The HTTP Host is
  // separately pinned to the application's canonical virtual host.
  // Never follow Location or carry credentials/cookies from an event.
  const fail=()=>reject(Object.assign(Error('origin_request_failed'),{name:signal.aborted?'AbortError':'Error'}));
  try{
   req=request({hostname:ORIGIN,port:443,servername:ORIGIN,rejectUnauthorized:true,
     method:'GET',path,agent:false,signal,headers:{Host:MAIN_HOST,
       Accept:'application/json','Cache-Control':'no-cache','Accept-Encoding':'identity'}},res=>{
    const chunks=[];let size=0;
    res.on('error',fail);res.on('aborted',fail);
    res.on('data',chunk=>{
     size+=chunk.length;
     if(size>LIMIT){fail();res.destroy();req?.destroy();return;}
     chunks.push(Buffer.from(chunk));
    });
    res.on('end',()=>{
     const status=res.statusCode;
     // Keep the existing observer's redirect:error semantics, even on a
     // correctly authenticated technical endpoint.
     if(!Number.isInteger(status)||status<200||status>599||(status>=300&&status<400)||res.headers?.location){fail();return;}
     try{resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks),{status}));}catch{fail();}
    });
   });
   req.on('error',fail);
   req.end();
  }catch{fail();}
 });
}
function createOriginTransport({request=https.request,reserveFetch=fetch}={}){
 return async(url,options)=>{
  if(options?.method!=='GET'||options.redirect!=='error'||options.body!==undefined)
   throw Error('origin_transport_guard');
  if(url===RESERVE)return reserveFetch(url,options);
  const path=PRIMARY.get(url);
  if(!path)throw Error('origin_transport_guard');
  return directGet(path,options,request);
 };
}
async function observeIndependent({request,reserveFetch,now=Date.now,sleep}={}){
 const transport=createOriginTransport({request,reserveFetch});
 const report=await observeWarmFirst({fetchImpl:transport,now,sleep,stopOnUncertain:true});
 // Not customer-facing health, not a DNS or route authorization.
 return {...report,origin:ORIGIN,customerReachabilityVerified:false,activationAllowed:false};
}
// Pure candidate gate: a healthy origin alone never authorizes switching
// customer traffic. A production integration must supply authenticated,
// recent DNS/HTTP evidence; this function does not obtain that evidence.
function recoveryRelease({now,revision,originSamples,dns,publicCheckout}={}){
 const hold=reason=>({decision:'hold',reason,routeChanged:false,applyAllowed:false});
 const time=t=>Number.isSafeInteger(t)&&Number.isSafeInteger(now)&&t<=now&&now-t<=120000;
 if(!Number.isSafeInteger(revision)||revision<0||!Array.isArray(originSamples)||originSamples.length<3)
  return hold('origin_unconfirmed');
 const last=originSamples.slice(-3);
 if(last.some(s=>!s||s.origin!==ORIGIN||s.decision!=='keep_main'||s.main_classification!=='healthy'||
     s.combinedFallback!==false||!Number.isSafeInteger(s.at)||s.at>now||now-s.at>900000)||
    !time(last[2].at)||last.some((s,i)=>i>0&&(s.at-last[i-1].at<60000||s.at-last[i-1].at>360000)))
  return hold('origin_unconfirmed');
 const singleMain=a=>Array.isArray(a)&&a.length===1&&a[0]===MAIN_IP;
 if(dns?.revision!==revision||dns.publicationRevision!==revision||dns.state!=='active'||
    !time(dns.at)||dns.at<last[2].at||dns.protectedRecordsUnchanged!==true||
    dns.extraAddressingAbsent!==true||!singleMain(dns.recursiveA)||
    !dns.authorities||Object.keys(dns.authorities).sort().join(',')!==AUTHORITIES.join(',')||
    !AUTHORITIES.every(ns=>singleMain(dns.authorities[ns])))
  return hold('public_dns_unconfirmed');
 if(publicCheckout?.revision!==revision||!time(publicCheckout.at)||publicCheckout.at<dns.at||
    publicCheckout.host!==MAIN_HOST||publicCheckout.tls!==true||
    publicCheckout.http!==200||publicCheckout.redirect!==false||publicCheckout.checkoutReady!==true)
  return hold('public_checkout_unconfirmed');
 return {decision:'candidate_main',routeChanged:false,applyAllowed:false};
}
// One-shot diagnostic on the existing CI runner, not a periodic observation.
// Four serial GETs only, reusing actual candidate HTTPS transport and the
// existing production response classifiers. Reserve/Yandex never contacted.
async function inspectDirect({request}={}){
 const transport=createOriginTransport({request,reserveFetch:async()=>{throw Error('reserve_disabled_for_diagnostic');}});
 const checks={};
 for(const [name,entry,key] of [
  ['live',PROBES[0],'live'],['storage',PROBES[1],'storage_ready'],
  ['checkout',PROBES[2],'checkout_ready'],['combined',null,'combined_ready']
 ]){
  let http=null;
  const fetchImpl=async(url,options)=>{
   if(!PRIMARY.has(url))throw Error('direct_diagnostic_guard');
   const response=await transport(url,options);
   http=response.status;
   return response;
  };
  const verdict=entry?await probe(entry,{fetchImpl,serialReads:true}):
   await probeCombined({fetchImpl});
  const ready=http===200&&(entry?verdict.state==='ok':
   verdict.health.state==='ok'&&verdict.checkout.state==='ok');
  checks[name]={http,tls:http!==null,redirect:http===null?null:false,[key]:ready};
 }
 const independent=checks.live.live&&checks.storage.storage_ready&&checks.checkout.checkout_ready;
 return {origin:ORIGIN,canonical_host:MAIN_HOST,transport:'node_https_candidate',
  checks,all_routes_confirmed:independent&&checks.combined.combined_ready,
  independent_health_routes_confirmed:independent,warm_first_combined_confirmed:checks.combined.combined_ready,
  running_monitor_origin_changed:false,recovery_sample_verified:false,activation_allowed:false,
  dns_writes:0,yandex_requests:0};
}
module.exports={ORIGIN,MAIN_HOST,MAIN_IP,AUTHORITIES,createOriginTransport,observeIndependent,recoveryRelease,inspectDirect};
if(require.main===module){
 if(process.argv.slice(2).join(' ')!=='--inspect-direct'){process.exitCode=2;}
 else inspectDirect().then(result=>console.log(JSON.stringify(result))).catch(()=>{
  console.error('direct_origin_diagnostic_failed');process.exitCode=1;
 });
}
