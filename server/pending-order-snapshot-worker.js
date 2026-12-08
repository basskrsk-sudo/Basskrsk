'use strict';
// A single short-lived, read-only connection supplies both independent
// order schedulers. Do not start migrations or send network notifications.
const {parentPort,workerData}=require('node:worker_threads');
const {DatabaseSync}=require('node:sqlite');
const {ACTIVE_RESERVATION_DEADLINE_SQL,PENDING_ALERT_ROWS_SQL}=require('./pending-order-snapshot-query');
let database;
function safeRead(fn){
  try{return {ok:true,...fn()};}
  catch(error){return {ok:false,code:error?.code||'SQLITE_READ_ERROR'};}
}
try{
  if(typeof workerData?.source!=='string'||!workerData.source)
    throw new Error('Missing database source');
  database=new DatabaseSync(workerData.source,{readOnly:true});
  database.exec('PRAGMA busy_timeout = 3000');
  // Independent results: a missing/failed alert ledger must not prevent
  // payment reservation reconciliation, or vice versa.
  const deadline=safeRead(()=>({expiry:database.prepare(ACTIVE_RESERVATION_DEADLINE_SQL).get()?.expiry??null}));
  const alerts=safeRead(()=>({rows:database.prepare(PENDING_ALERT_ROWS_SQL).all()}));
  database.close();database=null;
  parentPort.postMessage({ok:true,deadline,alerts});
}catch(error){
  try{database?.close();}catch(_){}
  parentPort.postMessage({ok:false,code:error?.code||'SQLITE_READ_ERROR'});
}
