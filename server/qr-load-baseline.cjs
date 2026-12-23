'use strict';
// Constant-size, process-local observations of existing valid QR requests.
// Durations include the shared worker queue, not CPU or disk I/O alone.
const TYPES=['open','checkout','payment_created'];
const OUTCOMES=['inserted','duplicate','invalid','failed','cutover'];
function createQrBaseline({now=Date.now}={}){
 const since=now();
 const rows=Object.fromEntries(TYPES.map(type=>[type,{requests:0,inserted:0,duplicate:0,invalid:0,failed:0,cutover:0,total_ms:0,max_ms:0}]));
 function record(type,result,elapsed){
  if(!TYPES.includes(type)||!OUTCOMES.includes(result)||!Number.isFinite(elapsed)||elapsed<0)return;
  const r=rows[type];r.requests++;r[result]++;r.total_ms+=elapsed;r.max_ms=Math.max(r.max_ms,elapsed);
 }
 function snapshot(){
  return {since,at:now(),rows:Object.fromEntries(TYPES.map(type=>{
   const r=rows[type];return [type,{requests:r.requests,inserted:r.inserted,duplicate:r.duplicate,invalid:r.invalid,
    failed:r.failed,cutover:r.cutover,avg_ms:r.requests?Math.round(r.total_ms/r.requests):null,
    max_ms:r.requests?Math.round(r.max_ms):null}];
  }))};
 }
 return {record,snapshot};
}
const baseline=createQrBaseline();
module.exports={createQrBaseline,baseline};
