'use strict';
// Private, read-only observer. No DNS, IAM, payment or order writes.
// Fixed origins prevent caller-controlled URLs and redirect loops after cutover.
// Monitor the actual customer-facing primary origin, not the provider DNS alias.
const MAIN=new URL('https://хвостмаркет.рф').origin;
const RESERVE=new URL('https://pay.хвостмаркет.рф').origin;
const CHECKOUT_CODES=new Set(['invalid_price','pricing_mismatch','receipt_mismatch','db_read_error','timeout','payment_not_configured']);
const PROBES=[
 ['live',MAIN+'/api/live','json'],
 ['health',MAIN+'/api/health','json'],
 ['checkout',MAIN+'/api/checkout-health','json'],
 ['reserve',RESERVE+'/','html']
];
const MAX_BODY=128*1024;
async function boundedBody(response){
 const reader=response.body?.getReader();
 if(!reader)throw Error('missing-body');
 const chunks=[];let size=0;
 try{
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.byteLength;
   if(size>MAX_BODY)throw Error('body-limit');
   chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
 }finally{try{await reader.cancel();}catch{}}
}
async function probe([name,url,kind],{fetchImpl=fetch,now=Date.now,serialReads=false}={}){
 const start=now();
 const result=(state,code)=>({state,code,ms:Math.max(0,now()-start)});
 try{
  const response=await fetchImpl(url,{method:'GET',redirect:'error',cache:'no-store',
   headers:{Accept:kind==='json'?'application/json':'text/html','Cache-Control':'no-cache'},
   signal:AbortSignal.timeout(serialReads&&['health','checkout'].includes(name)?9000:6000)});
  if(response.status>=500&&response.status<=599){
   // Parse explicit diagnostic codes even for 503.
   if(kind==='html'||name==='live')return result('down','http_5xx');
  }else if(!response.ok)return result('unknown','unexpected_http');
  if(kind==='html'){
   const body=await boundedBody(response);
   const usable=/<html/i.test(body)&&body.includes('Резервная оплата')&&
    body.includes('action="/pay"')&&body.includes('name="point"')&&
    !body.includes('ТЕСТОВЫЙ МАГАЗИН');
   return result(usable?'ok':'unknown',usable?'form_available':'unexpected_form');
  }
  let data;
  try{data=JSON.parse(await boundedBody(response));}catch{
   return result(response.status>=500?'down':'unknown',response.status>=500?'http_5xx':'invalid_json');
  }
  if(name==='live')return result(response.ok&&data?.status==='ok'?'ok':'unknown',response.ok&&data?.status==='ok'?'ok':'unexpected_live');
  if(name==='health'){
   if(response.ok&&data?.status==='ok'&&data.checks?.database==='ok'&&data.checks?.storage==='ok')return result('ok','ok');
   if(data?.checks?.database==='error'||data?.checks?.storage==='error')return result('down','database_or_storage');
   return result(response.status>=500?'down':'unknown',response.status>=500?'http_5xx':'unexpected_health');
  }
  if(response.ok&&data?.status==='ok'&&data.code==='ok')return result('ok','ok');
  if(['no_stock','sample_changed'].includes(data?.code))return result('unknown',data.code);
  if(data?.status==='degraded'&&CHECKOUT_CODES.has(data.code))return result('down',data.code);
  return result(response.status>=500?'down':'unknown',response.status>=500?'http_5xx':'unexpected_checkout');
 }catch(e){return result('unknown',e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'request_failed');}
}
function classify(p){
 if(['live','health','checkout'].every(k=>p[k].state==='ok'))return 'healthy';
 // A single failed synthetic test does not establish a site outage.
 if(p.live.state==='down'&&p.health.state==='down')return 'main_unavailable';
 if(p.health.state==='down'&&p.health.code==='database_or_storage'&&p.checkout.state==='down')return 'main_storage_failure';
 if(p.live.state!=='ok'&&p.health.state!=='ok'&&p.checkout.state!=='ok'&&
    ['live','health','checkout'].every(k=>p[k].state==='down'||['timeout','request_failed'].includes(p[k].code)))return 'main_unreachable';
 return 'uncertain';
}
async function scan(options){
 if(!options.serialReads)return Object.fromEntries(await Promise.all(PROBES.map(async entry=>[entry[0],await probe(entry,options)])));
 // Do not start the two SQLite-backed requests concurrently on the small
 // Amvera container. Liveness and the independent reserve remain parallel.
 const [live,storage, reserve]=await Promise.all([
   probe(PROBES[0],options),
   (async()=>{const health=await probe(PROBES[1],options);const checkout=await probe(PROBES[2],options);return {health,checkout};})(),
   probe(PROBES[3],options)
 ]);
 return {live,...storage,reserve};
}
async function observe({fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),serialReads=false,stopOnUncertain=false}={}){
 const first=await scan({fetchImpl,now,serialReads});
 const a=classify(first);
 let second=null,decision=a==='healthy'?'keep_main':'hold';
 // An uncertain independent scan cannot establish an outage even if the
 // next scan is down. Warm-first may stop in this already-safe hold state.
 if(a!=='healthy'&&!(stopOnUncertain&&a==='uncertain')){
  await sleep(3000);
  second=await scan({fetchImpl,now,serialReads});
  const b=classify(second);
  if(a===b&&['main_unavailable','main_storage_failure','main_unreachable'].includes(a)&&
   first.reserve.state==='ok'&&second.reserve.state==='ok')decision='candidate_reserve';
  if(a==='uncertain'||b!==a)decision='hold';
 }
 // A visible reserve form is not evidence that YooKassa can take payments.
 return {mode:'observe_only',at:new Date(now()).toISOString(),decision,
  main_classification:a,confirmation:second?classify(second):null,
  reserve_form_only:true,first,second,dns_changed:false};
}
// Diagnostic candidate only: the running observer still uses its pinned
// independent routes. A shared HTTP transport failure must never be treated
// as two independent failed probes or as proof of an outage.
const COMBINED_ROUTE=MAIN+'/api/qr-readiness';
async function probeCombined({fetchImpl=fetch,now=Date.now}={}){
 const started=now();
 const pair=(state,code)=>({health:{state,code,ms:Math.max(0,now()-started)},checkout:{state,code,ms:Math.max(0,now()-started)}});
 try{
  const response=await fetchImpl(COMBINED_ROUTE,{method:'GET',redirect:'error',cache:'no-store',
   headers:{Accept:'application/json','Cache-Control':'no-cache'},signal:AbortSignal.timeout(9000)});
  if(![200,503].includes(response.status))return pair('unknown','unexpected_http');
  let body;
  try{body=JSON.parse(await boundedBody(response));}catch{return pair('unknown','invalid_json');}
  const h=body?.health,c=body?.checkout;
  if(body?.version!==1||!['ok','degraded'].includes(h?.status)||!['ok','error'].includes(h?.checks?.database)||
     !['ok','error'].includes(h?.checks?.storage)||!['ok','degraded','unverified'].includes(c?.status)||
     !(c.code==='ok'||CHECKOUT_CODES.has(c.code)||['no_stock','sample_changed'].includes(c.code)))
    return pair('unknown','unexpected_health');
  const healthOK=h.status==='ok'&&h.checks.database==='ok'&&h.checks.storage==='ok';
  const healthBad=h.status==='degraded'&&(h.checks.database==='error'||h.checks.storage==='error');
  const checkoutOK=c.status==='ok'&&c.code==='ok';
  const checkoutBad=c.status==='degraded'&&CHECKOUT_CODES.has(c.code);
  const checkoutUnknown=c.status==='unverified'&&['no_stock','sample_changed'].includes(c.code);
  if(!(healthOK||healthBad)||!(checkoutOK||checkoutBad||checkoutUnknown)||
     (body.status==='ok')!==(healthOK&&checkoutOK)||
     (body.status!=='ok'&&body.status!=='degraded')||
     (response.status===200)!==(healthOK&&checkoutOK))
    return pair('unknown','unexpected_health');
  const ms=Math.max(0,now()-started);
  return {health:{state:healthOK?'ok':'down',code:healthOK?'ok':'database_or_storage',ms},
    checkout:{state:checkoutOK?'ok':checkoutBad?'down':'unknown',code:c.code,ms}};
 }catch(e){return pair('unknown',e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'request_failed');}
}


// Unpublished candidate. Combined transport is a positive-only shortcut.
// Never turn one failed HTTP request into two independent outage signals.
// On any main failure, execute the original bounded two-scan observer.
// Preserve the failed shortcut even if the independent first scan recovers:
// a recovery within this slot is uncertain, not a clean healthy observation.
async function observeCombined({fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 const options={fetchImpl,now,serialReads:true};
 const [live,pair,reserve]=await Promise.all([
  probe(PROBES[0],options),probeCombined({fetchImpl,now}),probe(PROBES[3],options)
 ]);
 return finishCombined({live,...pair,reserve},options,sleep,now);
}

// Unpublished alternative: let the inexpensive liveness request finish
// before starting the SQLite-backed combined request to the same origin.
// The reserve form is checked independently in parallel. Do not spend a
// combined request at all when liveness is already unconfirmed.
// A positive shortcut has the same evidence as v5. Negative evidence still
// requires the unchanged independent serial observer, never an inferred outage.
async function observeWarmFirst({fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),stopOnUncertain=false}={}){
 const options={fetchImpl,now,serialReads:true,stopOnUncertain};
 const reservePromise=probe(PROBES[3],options);
 const live=await probe(PROBES[0],options);
 if(live.state!=='ok'){
  const reserve=await reservePromise;
  const checked=await observe({...options,sleep});
  if(checked.decision==='keep_main'||reserve.state!=='ok'){
   return {...checked,decision:'hold',main_classification:'uncertain',
    first:{...checked.first,reserve:reserve.state==='ok'?checked.first.reserve:reserve},
    combinedFallback:true,warmFirst:true,combinedSkipped:true};
  }
  return {...checked,combinedFallback:true,warmFirst:true,combinedSkipped:true};
 }
 let [pair,reserve]=await Promise.all([probeCombined({fetchImpl,now}),reservePromise]);
 if(pair.health.state==='ok'&&pair.checkout.state==='ok'&&['timeout','request_failed'].includes(reserve.code)){
  const initial=reserve;
  reserve=await probe(PROBES[3],options);
  reserve={...reserve,initialCode:initial.code};
 }
 const checked=await finishCombined({live,...pair,reserve},options,sleep,now);
 return {...checked,warmFirst:true,combinedSkipped:false};
}

async function finishCombined(first,options,sleep,now){
 if(['live','health','checkout'].every(k=>first[k].state==='ok')){
  return {mode:'observe_only',at:new Date(now()).toISOString(),decision:'keep_main',
   main_classification:'healthy',confirmation:null,reserve_form_only:true,first,second:null,
   dns_changed:false,combinedFallback:false};
 }
 // A failed combined request is not passed to classify() as an outage.
 // The original observer independently verifies live, storage, checkout
 // and reserve, and requires two agreeing down scans before recommending
 // any switch. Worst-case HTTP requests: 3 + 8, no additional retries.
 const checked=await observe({...options,sleep});
 if(checked.decision==='keep_main'){
  return {...checked,decision:'hold',main_classification:'uncertain',confirmation:'healthy',
   first,second:checked.first,combinedFallback:true};
 }
 // The shortcut also checked the reserve. Do not lose that negative
 // evidence when the independent scans are returned to the caller.
 if(first.reserve.state!=='ok'){
  return {...checked,decision:'hold',main_classification:'uncertain',
   first:{...checked.first,reserve:first.reserve},combinedFirst:first,combinedFallback:true};
 }
 return {...checked,combinedFirst:first,combinedFallback:true};
}

async function handler(){
 const result=await observe();
 // Fixed codes and timing only; no request payloads, HTML, tokens or contacts.
 console.log(JSON.stringify(result));
 return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(result)};
}
module.exports={handler,observe,probe,classify,PROBES,probeCombined,COMBINED_ROUTE,observeCombined,observeWarmFirst};
