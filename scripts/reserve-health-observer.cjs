'use strict';
// Private, read-only observer. No DNS, IAM, payment or order writes.
// Fixed origins prevent caller-controlled URLs and redirect loops after cutover.
const MAIN='https://tajga-basskrsk.msk1.amvera.tech';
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
async function observe({fetchImpl=fetch,now=Date.now,sleep=ms=>new Promise(r=>setTimeout(r,ms)),serialReads=false}={}){
 const first=await scan({fetchImpl,now,serialReads});
 const a=classify(first);
 let second=null,decision=a==='healthy'?'keep_main':'hold';
 if(a!=='healthy'){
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
async function handler(){
 const result=await observe();
 // Fixed codes and timing only; no request payloads, HTML, tokens or contacts.
 console.log(JSON.stringify(result));
 return {statusCode:200,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(result)};
}
module.exports={handler,observe,probe,classify,PROBES};
