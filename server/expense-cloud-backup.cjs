'use strict';
// On-demand staging of evidence already held by the live application.
// No public endpoint, no directory walk or timers. Local release is an
// explicit, separately verified and backed-up owner operation.
const fs=require('node:fs/promises'),path=require('node:path');
const {constants}=require('node:fs');
const {MAX_FILE,config,expenseAutoEnabled,expenseDownloadEnabled,validDocument,matches,createPrivateExpenseStorage}=require('./expense-cloud.cjs');
const {existingCloud}=require('./existing-cloud-storage.cjs');
const {createLocalRelease}=require('./expense-cloud-local-release.cjs');
const MAX_BATCH_FILES=10,MAX_BATCH_BYTES=6*1024*1024,MAX_ATTEMPTS=20,MAX_DAY_BYTES=20*1024*1024;
const BATCH_MS=25000,VERIFY_FILES=3;
function initializeExpenseCloudSchema(database){
 database.exec("CREATE TABLE IF NOT EXISTS expense_document_cloud_backups ("+
  "document_id INTEGER PRIMARY KEY REFERENCES expense_documents(id) ON DELETE CASCADE,"+
  "storage_name TEXT NOT NULL,sha256 TEXT NOT NULL,size_bytes INTEGER NOT NULL,"+
  "key_tag TEXT NOT NULL,verified_at TEXT NOT NULL,restored_at TEXT,local_state TEXT,local_plan_at TEXT)");
 // Existing verified copy markers remain valid; independent restore progress
 // is separate, nullable, and survives process restarts.
 const cols=new Set(database.prepare('PRAGMA table_info(expense_document_cloud_backups)').all().map(c=>c.name));
 for(const name of ['restored_at','local_state','local_plan_at'])
  if(!cols.has(name))database.exec('ALTER TABLE expense_document_cloud_backups ADD COLUMN '+name+' TEXT');
}
const MATCH="b.document_id=d.id AND b.storage_name=d.storage_name AND b.sha256=d.sha256 AND b.size_bytes=d.size_bytes AND b.key_tag=?";
const COLS="d.id,d.storage_name,d.sha256,d.size_bytes";
function same(a,b){
 return !!a&&!!b&&a.id===b.id&&a.storage_name===b.storage_name&&a.sha256===b.sha256&&a.size_bytes===b.size_bytes;
}
async function readLocal(directory,doc){
 if(!validDocument(doc))return null;
 const h=await fs.open(path.join(directory,doc.storage_name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=await h.stat();if(!stat.isFile()||stat.size!==doc.size_bytes)return null;
  const raw=Buffer.alloc(doc.size_bytes+1);let n=0;
  while(n<raw.length){const r=await h.read(raw,n,raw.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
  return n===doc.size_bytes?raw.subarray(0,n):null;
 }finally{await h.close();}
}
function createExpenseCloudBackup({database,directory,allow=()=>false,env=process.env,clock=Date.now,
 storage=createPrivateExpenseStorage({clock}),readFile=readLocal,shared=existingCloud,
 backupStatus=()=>require('./backup').getBackupRuntimeStatus('cached')}={}){
 let active=false,day='',attempts=0,bytes=0;
 const permitted=authorize=>{try{return typeof authorize==='function'&&authorize()===true&&allow()===true;}catch{return false;}};
 const getCurrent=id=>database.prepare('SELECT id,storage_name,sha256,size_bytes FROM expense_documents WHERE id=?').get(id);
 function refresh(){
  const today=new Date(clock()).toISOString().slice(0,10);
  if(day!==today){day=today;attempts=0;bytes=0;}
 }
 function totals(c){
  const r=database.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(d.size_bytes),0) AS bytes,'+
    'COALESCE(SUM(CASE WHEN b.document_id IS NOT NULL THEN 1 ELSE 0 END),0) AS verified,'+
    'COALESCE(SUM(CASE WHEN b.document_id IS NOT NULL THEN d.size_bytes ELSE 0 END),0) AS verifiedBytes,'+
    'COALESCE(SUM(CASE WHEN b.document_id IS NOT NULL AND b.restored_at IS NOT NULL THEN 1 ELSE 0 END),0) AS restored,'+
    'COALESCE(SUM(CASE WHEN b.document_id IS NOT NULL AND b.restored_at IS NULL THEN 1 ELSE 0 END),0) AS restorePending,'+
    "COALESCE(SUM(CASE WHEN b.local_state='planned' THEN 1 ELSE 0 END),0) AS planned,"+
    "COALESCE(SUM(CASE WHEN b.local_state='released' THEN 1 ELSE 0 END),0) AS released,"+
    'COALESCE(SUM(CASE WHEN d.size_bytes BETWEEN 1 AND ? AND b.document_id IS NULL THEN 1 ELSE 0 END),0) AS pending,'+
    'COALESCE(SUM(CASE WHEN d.size_bytes<1 OR d.size_bytes>? THEN 1 ELSE 0 END),0) AS outsidePilot '+
    'FROM expense_documents d LEFT JOIN expense_document_cloud_backups b ON '+MATCH).get(MAX_FILE,MAX_FILE,c?.keyTag||'');
  const keyBackupPending=!!c?.iam&&!shared.expenseKeyBackedUp(env);
  return {...r,configured:!!c,keyBackupPending,autoEnabled:!!c&&expenseAutoEnabled(env)&&!keyBackupPending};
 }
 function budget(doc){refresh();return attempts<MAX_ATTEMPTS&&bytes+doc.size_bytes<=MAX_DAY_BYTES;}
 function already(doc,c){
  const saved=database.prepare('SELECT storage_name,sha256,size_bytes,key_tag FROM expense_document_cloud_backups WHERE document_id=?').get(doc.id);
  return !!saved&&saved.storage_name===doc.storage_name&&saved.sha256===doc.sha256&&saved.size_bytes===doc.size_bytes&&saved.key_tag===c.keyTag;
 }
 async function copyOne(doc,c,authorize,{raw,signal}={}){
  if(!validDocument(doc))return 'skipped';
  const live=()=>!signal?.aborted&&permitted(authorize)&&same(getCurrent(doc.id),doc);
  if(!live())return 'blocked';
  if(already(doc,c))return 'already';
  // Never replace a recovery marker from a different key or bucket.
  const prior=database.prepare('SELECT key_tag FROM expense_document_cloud_backups WHERE document_id=?').get(doc.id);
  if(prior&&prior.key_tag!==c.keyTag)return 'key_changed';
  if(c.iam&&!shared.expenseKeyBackedUp(env))return 'key_backup_pending';
  if(!budget(doc))return 'limited';
  try{
   if(raw===undefined)raw=await readFile(directory,doc);
   if(!matches(doc,raw))return 'invalid_local';
  }catch{return 'invalid_local';}
  if(!live())return 'blocked';
  if(!budget(doc))return 'limited';
  attempts++;bytes+=doc.size_bytes;
  if(!await storage.copy(doc,raw,c,live,{signal}))return 'cloud_unconfirmed';
  if(!live())return 'blocked';
  // No transaction spans local or cloud I/O. Only mark an unchanged row.
  database.prepare('INSERT INTO expense_document_cloud_backups(document_id,storage_name,sha256,size_bytes,key_tag,verified_at) VALUES(?,?,?,?,?,?) '+
   'ON CONFLICT(document_id) DO UPDATE SET storage_name=excluded.storage_name,sha256=excluded.sha256,size_bytes=excluded.size_bytes,key_tag=excluded.key_tag,verified_at=excluded.verified_at,restored_at=NULL,local_state=NULL,local_plan_at=NULL')
   .run(doc.id,doc.storage_name,doc.sha256,doc.size_bytes,c.keyTag,new Date(clock()).toISOString());
  return 'copied';
 }
 function status(authorize){
  if(!permitted(authorize))return {state:'blocked'};
  try{return {state:'ok',...totals(config(env,shared))};}catch{return {state:'unconfirmed'};}
 }
 async function copyBatch(authorize){
  if(active)return {state:'busy'};
  if(!permitted(authorize))return {state:'blocked'};
  const c=config(env,shared);if(!c)return {state:'disabled'};
  active=true;
  const result={state:'ok',copied:0,bytes:0,invalidLocal:0,failed:0,already:0};
  const signal=AbortSignal.timeout(BATCH_MS);
  try{
   const rows=database.prepare('SELECT '+COLS+' FROM expense_documents d LEFT JOIN expense_document_cloud_backups b ON '+MATCH+
    ' WHERE b.document_id IS NULL AND d.size_bytes BETWEEN 1 AND ? ORDER BY d.id LIMIT '+MAX_BATCH_FILES).all(c.keyTag,MAX_FILE);
   let selectedBytes=0;
   for(const doc of rows){
    if(signal.aborted||!permitted(authorize)){result.state='blocked';break;}
    if(selectedBytes+doc.size_bytes>MAX_BATCH_BYTES){result.state='limited';break;}
    selectedBytes+=doc.size_bytes;
    const state=await copyOne(doc,c,authorize,{signal});
    if(state==='copied'){result.copied++;result.bytes+=doc.size_bytes;}
    else if(state==='already')result.already++;
    else if(state==='invalid_local'||state==='skipped')result.invalidLocal++;
    else{if(state==='cloud_unconfirmed')result.failed++;result.state=state;break;}
   }
   if(permitted(authorize))result.inventory=totals(c);
   return result;
  }catch{return {...result,state:'unconfirmed'};}
  finally{active=false;}
 }
 async function verifyBatch(authorize){
  if(active)return {state:'busy'};
  if(!permitted(authorize))return {state:'blocked'};
  const c=config(env,shared);if(!c)return {state:'disabled'};
  active=true;
  const result={state:'ok',checked:0,verified:0,failed:0};
  const signal=AbortSignal.timeout(BATCH_MS);
  try{
   const rows=database.prepare('SELECT '+COLS+' FROM expense_documents d JOIN expense_document_cloud_backups b ON '+MATCH+
    ' WHERE b.restored_at IS NULL ORDER BY d.id LIMIT '+VERIFY_FILES).all(c.keyTag);
   for(const doc of rows){
    const live=()=>!signal.aborted&&permitted(authorize)&&same(getCurrent(doc.id),doc);
    if(!live()){result.state='blocked';break;}
    result.checked++;
    if(!await storage.verify(doc,c,live,{signal})){
     result.failed++;result.state='cloud_unconfirmed';break;
    }
    if(!live()||!already(doc,c)){result.state='blocked';break;}
    const changed=database.prepare('UPDATE expense_document_cloud_backups SET restored_at=? WHERE document_id=? AND storage_name=? AND sha256=? AND size_bytes=? AND key_tag=? AND restored_at IS NULL')
     .run(new Date(clock()).toISOString(),doc.id,doc.storage_name,doc.sha256,doc.size_bytes,c.keyTag);
    if(Number(changed.changes)!==1){result.state='unconfirmed';break;}
    result.verified++;
   }
   if(permitted(authorize))result.inventory=totals(c);
   return result;
  }catch{return {...result,state:'unconfirmed'};}
  finally{active=false;}
 }
 async function mirrorNew(doc,raw,authorize){
  if(!expenseAutoEnabled(env)||active||!permitted(authorize))return false;
  const c=config(env,shared);if(!c)return false;
  active=true;
  try{return await copyOne(doc,c,authorize,{raw,signal:AbortSignal.timeout(BATCH_MS)})==='copied';}
  catch{return false;}
  finally{active=false;}
 }
 // Only for the existing authenticated download when its local file is
 // missing. Never return bytes for unverified metadata or a different key.
 async function readVerified(doc,authorize,{signal}={}){
  if(!expenseDownloadEnabled(env)||active||!validDocument(doc)||!permitted(authorize)||signal?.aborted)return null;
  const c=config(env,shared);if(!c)return null;
  active=true;
  try{
   const deadline=AbortSignal.timeout(12000);
   const scopedSignal=signal?AbortSignal.any([signal,deadline]):deadline;
   const live=()=>!scopedSignal.aborted&&permitted(authorize)&&expenseDownloadEnabled(env)&&config(env,shared)?.keyTag===c.keyTag&&same(getCurrent(doc.id),doc)&&already(doc,c);
   if(!live())return null;
   const raw=await storage.read(doc,c,live,{signal:scopedSignal});
   return matches(doc,raw)&&live()?raw:null;
  }catch{return null;}
  finally{active=false;}
 }
 const local=createLocalRelease({database,directory,clock,storage,getConfig:()=>config(env,shared),
  downloadEnabled:()=>expenseDownloadEnabled(env),keyBackedUp:()=>shared.expenseKeyBackedUp(env),
  backupStatus,permitted,totals});
 async function localAction(action,authorize){
  if(active)return {state:'busy'};
  if(!permitted(authorize))return {state:'blocked'};
  const c=config(env,shared);if(!c)return {state:'disabled'};
  active=true;
  try{return action==='prepare'?local.prepare(c,authorize):await local.run(action,c,authorize);}
  catch{return {state:'unconfirmed'};}
  finally{active=false;}
 }
 function localReleasePending(doc){
  try{return !!database.prepare('SELECT document_id FROM expense_document_cloud_backups WHERE document_id=? AND storage_name=? AND sha256=? AND size_bytes=? AND local_state IS NOT NULL')
   .get(doc.id,doc.storage_name,doc.sha256,doc.size_bytes);}catch{return false;}
 }
 return {status,copyBatch,verifyBatch,mirrorNew,readVerified,localReleasePending,
  prepareRelease:authorize=>localAction('prepare',authorize),releaseBatch:authorize=>localAction('release',authorize),
  restoreLocalBatch:authorize=>localAction('restore',authorize)};
}
module.exports={initializeExpenseCloudSchema,createExpenseCloudBackup,readLocal,MAX_BATCH_FILES,MAX_BATCH_BYTES,MAX_ATTEMPTS,MAX_DAY_BYTES};
