'use strict';
// On-demand advisory preflight; never cancels orders or triggers deployment.
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const MAX_BACKUP_AGE=24*60*60*1000;
const FIELDS=['pending','active_reservations','attached_pending','unattached_pending','expired_reservations'];
const SQL="SELECT COUNT(CASE WHEN status='pending' THEN 1 END) pending, "+
 "COUNT(CASE WHEN reservation_status='active' THEN 1 END) active_reservations, "+
 "COUNT(CASE WHEN status='pending' AND NULLIF(TRIM(yookassa_payment_id),'') IS NOT NULL THEN 1 END) attached_pending, "+
 "COUNT(CASE WHEN status='pending' AND NULLIF(TRIM(yookassa_payment_id),'') IS NULL THEN 1 END) unattached_pending, "+
 "COUNT(CASE WHEN reservation_status='active' AND (reservation_expires_at IS NULL OR reservation_expires_at<=datetime('now')) THEN 1 END) expired_reservations "+
 "FROM orders WHERE status='pending' OR reservation_status='active'";
function inspect(db){
 const row=db.prepare(SQL).get();
 return Object.fromEntries(FIELDS.map(k=>[k,row[k]]));
}
function validCounts(c){
 return !!c&&FIELDS.every(k=>Number.isSafeInteger(c[k])&&c[k]>=0)&&
 c.attached_pending+c.unattached_pending===c.pending&&c.expired_reservations<=c.active_reservations;
}
function readOrders(source){
 if(typeof source!=='string'||!source)return Promise.reject(Error('missing_database'));
 return new Promise((resolve,reject)=>{
  const w=new Worker(__filename,{workerData:{kind:'release-preflight',source},resourceLimits:{maxOldGenerationSizeMb:32}});
  let value=null,failed=false;
  w.once('message',v=>{value=v;});w.once('error',()=>{failed=true;});
  w.once('exit',code=>code===0&&!failed&&validCounts(value)?resolve(value):reject(Error('orders_unconfirmed')));
 });
}
if(!isMainThread&&workerData?.kind==='release-preflight'){
 let db,value=null;
 try{
  db=new (require('node:sqlite').DatabaseSync)(workerData.source,{readOnly:true});
  db.exec('PRAGMA busy_timeout=1500');value=inspect(db);
 }catch(_){}
 finally{try{db?.close();}catch(_){value=null;}}
 parentPort.postMessage(value);
}
function createActivity(){
 let count=0,revision=0;
 function begin(method,route){
  if(!['POST','PUT','PATCH','DELETE'].includes(method)&&
     !(method==='GET'&&['/api/payment-status/:id','/api/order-payment-status/:orderCode'].includes(route)))return ()=>{};
  count++;revision++;let ended=false;
  return ()=>{if(!ended){ended=true;count--;revision++;}};
 }
 return {begin,snapshot:()=>({count,revision})};
}
const activity=createActivity();
function evaluate({counts,before,after,health,checkout,backup,maintenance,fingerprint,started,now}){
 const blockers=[],known=validCounts(counts);
 if(!known)blockers.push('orders_unconfirmed');
 else{
  if(counts.pending>0)blockers.push('pending_orders');
  if(counts.active_reservations>0)blockers.push('active_reservations');
 }
 if(before?.count!==0||after?.count!==0||!Number.isSafeInteger(before?.revision)||before.revision!==after?.revision)blockers.push('api_activity');
 if(!Number.isFinite(started)||!Number.isFinite(now)||now<started||now-started>10000)blockers.push('stale_check');
 if(health?.status!=='ok'||health.checks?.database!=='ok'||health.checks?.storage!=='ok')blockers.push('main_unconfirmed');
 if(checkout?.status!=='ok'||checkout.code!=='ok')blockers.push('checkout_unconfirmed');
 const last=Date.parse(backup?.last_success_at_cached||''),attempt=Date.parse(backup?.last_attempt_at||'');
 const age=Number.isFinite(last)&&last<=now?now-last:null;
 if(backup?.configured!==true||backup.schedule_known!==true||age===null||age>MAX_BACKUP_AGE||(Number.isFinite(attempt)&&attempt>last))blockers.push('backup_unconfirmed');
 if(backup?.running!==false||maintenance?.backup_waiting!==false||maintenance?.render_active!==false||
  (maintenance.active&&maintenance.active.name!=='health_io'))blockers.push('maintenance_active_or_unknown');
 if(typeof fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(fingerprint))blockers.push('release_fingerprint_unknown');
 return {version:1,advisory_only:true,release_allowed:false,status:blockers.length?'blocked':'local_checks_clear',
  checked_at:Number.isFinite(now)?new Date(now).toISOString():null,
  counts:known?Object.fromEntries(FIELDS.map(k=>[k,counts[k]])):null,
  api_in_flight:Number.isSafeInteger(after?.count)?after.count:null,last_backup_age_ms:age,blockers,
  external_checks_required:['reserve_catalog_form_heartbeat','reserve_pending_payments','production_branch_binding','candidate_ci_and_release_lock','rollback_and_backup_restore']};
}
function createPreflight({read,health,checkout,backup,maintenance,snapshot=activity.snapshot,fingerprint,clock=Date.now}){
 const {createBoundedProbe}=require('./health-probe-runner');
 const orderProbe=createBoundedProbe(read,{timeoutMs:4000});
 let active=null;
 const attempt=fn=>Promise.resolve().then(fn).catch(()=>null);
 return function check(){
  if(active)return active;
  const started=clock(),before=snapshot();
  active=(async()=>{
   const [main,cash]=await Promise.all([attempt(health),attempt(checkout)]);
   const sampled=await orderProbe();
   const counts=sampled&&!sampled.failed&&!sampled.timedOut?sampled.value:null;
   const [copy,work]=await Promise.all([attempt(backup),attempt(maintenance)]);
   return evaluate({counts,before,after:snapshot(),health:main,checkout:cash,backup:copy,maintenance:work,fingerprint,started,now:clock()});
  })().finally(()=>{active=null;});
  return active;
 };
}
module.exports={inspect,readOrders,validCounts,createActivity,activity,evaluate,createPreflight,MAX_BACKUP_AGE};
