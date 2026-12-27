'use strict';
// Explicit release of verified private evidence. The plan must be included
// in a successful SQLite email snapshot before any local path is removed.
const fs=require('node:fs/promises'),path=require('node:path');
const {constants}=require('node:fs'),{randomUUID}=require('node:crypto');
const {validDocument,matches}=require('./expense-cloud.cjs');
const PLAN_MAX=20,MAX_BYTES=6*1024*1024,BATCH_MAX=10;
const IDENTITY='document_id=? AND storage_name=? AND sha256=? AND size_bytes=? AND key_tag=?';
const COLS='d.id,d.storage_name,d.sha256,d.size_bytes,b.restored_at,b.local_state,b.local_plan_at';
const JOIN=' FROM expense_documents d JOIN expense_document_cloud_backups b ON b.document_id=d.id AND b.storage_name=d.storage_name AND b.sha256=d.sha256 AND b.size_bytes=d.size_bytes AND b.key_tag=?';
const args=(d,c)=>[d.id,d.storage_name,d.sha256,d.size_bytes,c.keyTag];
function backupIncludesPlan(status,at){
 const planned=Date.parse(at||''),start=Date.parse(status?.started_at||''),sent=Date.parse(status?.last_success_at||'');
 // A later send timestamp alone does not prove a later snapshot.
 // If a restart loses start proof, make a fresh normal email backup.
 return status?.configured===true&&status.schedule_known===true&&status.running===false&&status.result==='success'&&
  Number.isFinite(planned)&&Number.isFinite(start)&&Number.isFinite(sent)&&start>planned&&sent>=start;
}
function sameStat(a,b){
 return !!a&&!!b&&a.isFile()&&b.isFile()&&!b.isSymbolicLink()&&a.dev===b.dev&&a.ino===b.ino&&a.nlink===b.nlink&&
  a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&a.mode===b.mode&&a.uid===b.uid&&a.gid===b.gid;
}
async function safeDirectory(dir){
 if(!path.isAbsolute(dir)||dir===path.parse(dir).root)throw Error('Unsafe evidence directory');
 const parent=await fs.lstat(path.dirname(dir)),st=await fs.lstat(dir);
 if(!parent.isDirectory()||parent.isSymbolicLink()||!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe evidence directory');
}
async function localStat(dir,doc,live){
 if(!validDocument(doc)||!live())throw Error('Evidence not admitted');
 const p=path.join(dir,doc.storage_name);
 let h;
 try{h=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
 catch(e){if(e.code==='ENOENT')return null;throw e;}
 try{
  const a=await h.stat();
  if(!a.isFile()||a.nlink!==1||a.size!==doc.size_bytes)throw Error('Evidence identity');
  const raw=Buffer.alloc(doc.size_bytes);let n=0;
  while(n<raw.length){
   if(!live())throw Error('Guard closed');
   const {bytesRead}=await h.read(raw,n,Math.min(65536,raw.length-n),n);
   if(bytesRead<=0)throw Error('Short read');n+=bytesRead;
  }
  if(!matches(doc,raw)||!sameStat(a,await h.stat())||!sameStat(a,await fs.lstat(p)))throw Error('Evidence changed');
  return a;
 }finally{await h.close();}
}
async function restoreOne(dir,doc,raw,live){
 if(!matches(doc,raw)||!live())return false;
 const target=path.join(dir,doc.storage_name),tmp=path.join(dir,'tmp-restore-'+randomUUID());
 let h,created=false;
 try{
  h=await fs.open(tmp,'wx',0o600);created=true;
  await h.writeFile(raw);await h.sync();await h.close();h=null;
  if(!live())return false;
  // Exclusive creation: never overwrite a new or changed document.
  await fs.link(tmp,target);
  await fs.unlink(tmp);created=false;
  return !!await localStat(dir,doc,live);
 }catch{return false;}
 finally{if(h)await h.close().catch(()=>{});if(created)await fs.unlink(tmp).catch(()=>{});}
}
function createLocalRelease({database,directory,clock,storage,getConfig,downloadEnabled,keyBackedUp,backupStatus,permitted,totals}){
 const get=(doc,c)=>database.prepare('SELECT '+COLS+JOIN+' WHERE d.id=?').get(c.keyTag,doc.id);
 const exact=(doc,c)=>{
  const d=get(doc,c);
  return !!d&&d.storage_name===doc.storage_name&&d.sha256===doc.sha256&&d.size_bytes===doc.size_bytes&&
    d.restored_at===doc.restored_at&&d.local_plan_at===doc.local_plan_at&&d.local_state===doc.local_state;
 };
 function ready(c,authorize){
  try{return !!c?.iam&&permitted(authorize)&&downloadEnabled()&&keyBackedUp()&&getConfig()?.keyTag===c.keyTag;}
  catch{return false;}
 }
 function update(doc,c,state,at){
  const r=database.prepare('UPDATE expense_document_cloud_backups SET local_state=?,local_plan_at=? WHERE '+IDENTITY+
   ' AND restored_at=? AND local_state IS ? AND local_plan_at IS ?')
   .run(state,at,...args(doc,c),doc.restored_at,doc.local_state,doc.local_plan_at);
  return Number(r.changes)===1;
 }
 function prepare(c,authorize){
  if(!ready(c,authorize))return {state:'release_disabled'};
  const info=totals(c);
  if(info.planned>0)return {state:'plan_existing',inventory:info};
  if(info.total===0||info.verified!==info.total||info.restored!==info.total||info.outsidePilot!==0)
   return {state:'restore_pending',inventory:info};
  const rows=database.prepare('SELECT '+COLS+JOIN+' WHERE b.restored_at IS NOT NULL AND b.local_state IS NULL ORDER BY d.id LIMIT '+(PLAN_MAX+1)).all(c.keyTag);
  if(rows.length>PLAN_MAX||rows.some(d=>!validDocument(d))||rows.reduce((n,d)=>n+d.size_bytes,0)>MAX_BYTES)return {state:'limited',inventory:info};
  if(!rows.length)return {state:'ok',planned:0,inventory:info};
  const at=new Date(clock()).toISOString();
  database.exec('BEGIN IMMEDIATE');
  try{
   for(const doc of rows){
    if(!ready(c,authorize)||!update(doc,c,'planned',at))throw Error('Plan changed');
   }
   database.exec('COMMIT');
  }catch{database.exec('ROLLBACK');return {state:'unconfirmed'};}
  return {state:'planned',planned:rows.length,inventory:totals(c)};
 }
 async function run(action,c,authorize){
  const result={state:'ok',removed:0,alreadyAbsent:0,restoredLocal:0,alreadyLocal:0,bytes:0};
  const signal=AbortSignal.timeout(25000);
  if(!ready(c,authorize))return {...result,state:'release_disabled'};
  try{
   await safeDirectory(directory);
   const rows=database.prepare('SELECT '+COLS+JOIN+
    (action==='release'?" WHERE b.local_state='planned'":" WHERE b.local_state IN ('planned','released')")+
    ' AND b.restored_at IS NOT NULL ORDER BY d.id LIMIT '+BATCH_MAX).all(c.keyTag);
   let selected=0;
   for(const doc of rows){
    const live=()=>!signal.aborted&&ready(c,authorize)&&exact(doc,c)&&
     (action!=='release'||backupIncludesPlan(backupStatus(),doc.local_plan_at));
    if(action==='release'&&!backupIncludesPlan(backupStatus(),doc.local_plan_at)){
     result.state='plan_backup_pending';break;
    }
    if(!validDocument(doc)||!live()){result.state='blocked';break;}
    if(selected+doc.size_bytes>MAX_BYTES){result.state='limited';break;}
    selected+=doc.size_bytes;
    let stat;
    try{stat=await localStat(directory,doc,live);}catch{result.state='local_unconfirmed';break;}
    if(action==='release'){
     // Fresh read from encrypted cloud object, not just an old marker.
     const raw=await storage.read(doc,c,live,{signal});
     if(!matches(doc,raw)||!live()){result.state='cloud_unconfirmed';break;}
     const p=path.join(directory,doc.storage_name);
     if(stat){
      if(!sameStat(stat,await fs.lstat(p))||!live()){result.state='local_unconfirmed';break;}
      await fs.unlink(p);result.removed++;result.bytes+=doc.size_bytes;
     }else result.alreadyAbsent++;
     try{await fs.lstat(p);result.state='local_unconfirmed';break;}
     catch(e){if(e.code!=='ENOENT')throw e;}
     // The plan was already backed up before removal. A retry after
     // interruption sees the absent name and still-valid planned row.
     if(!live()||!update(doc,c,'released',doc.local_plan_at)){result.state='unconfirmed';break;}
    }else{
     if(!stat){
      const raw=await storage.read(doc,c,live,{signal});
      if(!matches(doc,raw)||!live()){result.state='cloud_unconfirmed';break;}
      if(!await restoreOne(directory,doc,raw,live)){result.state='local_unconfirmed';break;}
      result.restoredLocal++;result.bytes+=doc.size_bytes;
     }else result.alreadyLocal++;
     if(!live()||!update(doc,c,null,null)){result.state='unconfirmed';break;}
    }
   }
   if(permitted(authorize))result.inventory=totals(c);
   return result;
  }catch{return {...result,state:'unconfirmed'};}
 }
 return {prepare,run};
}
module.exports={backupIncludesPlan,createLocalRelease,localStat,restoreOne};
