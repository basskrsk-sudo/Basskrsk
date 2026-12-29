'use strict';
// A single on-demand read-only isolate for current MAX owner permissions.
// Timeout bounds the caller, not native filesystem I/O. Never start a
// second reader until the real worker exits, and never cache a permission.
const path=require('node:path');
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const {maxOwnerId,linkedMaxSuperAdmin}=require('./report-access');
const TIMEOUT_MS=2500;
function validSource(source){
 return typeof source==='string'&&path.isAbsolute(source)&&source!==path.parse(source).root&&!source.includes('\0');
}
function readCommittedOwner(source,chatId){
 if(!validSource(source)||!maxOwnerId(chatId))return null;
 let db,adminId=null;
 try{
  const {DatabaseSync}=require('node:sqlite');
  db=new DatabaseSync(source,{readOnly:true});
  // The exact existing SQL checks active role, chat binding and ambiguity.
  adminId=maxOwnerId(linkedMaxSuperAdmin(chatId,db));
 }catch{adminId=null;}
 finally{if(db)try{db.close();}catch{adminId=null;}}
 return adminId;
}
if(!isMainThread&&workerData?.kind==='max-owner-access-read'){
 parentPort.postMessage({adminId:readCommittedOwner(workerData.source,workerData.chatId)});
}
function createMaxOwnerReader({WorkerClass=Worker,timeoutMs=TIMEOUT_MS}={}){
 if(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>TIMEOUT_MS)throw Error('Invalid owner read deadline');
 let active=false;
 return function read(source,chatId){
  const id=maxOwnerId(chatId);
  if(active||!validSource(source)||!id)return Promise.resolve(null);
  active=true;
  return new Promise(resolve=>{
   let worker;
   try{
    worker=new WorkerClass(__filename,{
     workerData:{kind:'max-owner-access-read',source,chatId:id},
     // No provider secrets or app startup in the diagnostic isolate.
     env:{},execArgv:['--disable-warning=ExperimentalWarning'],
     resourceLimits:{maxOldGenerationSizeMb:16,maxYoungGenerationSizeMb:4,stackSizeMb:2},
    });
   }catch{active=false;resolve(null);return;}
   let settled=false,received=false,invalid=false,value=null,timer;
   const finish=result=>{
    if(settled)return;
    settled=true;clearTimeout(timer);resolve(result);
   };
   worker.on('message',message=>{
    if(received||!message||Object.keys(message).length!==1||
       !Object.prototype.hasOwnProperty.call(message,'adminId')||
       (message.adminId!==null&&(typeof message.adminId!=='string'||!maxOwnerId(message.adminId)))){
     invalid=true;return;
    }
    received=true;value=message.adminId;
   });
   worker.once('error',()=>{invalid=true;finish(null);});
   worker.once('exit',code=>{
    active=false;
    finish(code===0&&received&&!invalid?value:null);
   });
   // Do not terminate a possibly blocked native call and open another
   // connection. Ignore every late result; keep the single-flight slot
   // until the actual exit event (even after error or caller deadline).
   timer=setTimeout(()=>finish(null),timeoutMs);
   worker.unref?.();
  });
 };
}
const readMaxOwnerAdmin=createMaxOwnerReader();
module.exports={createMaxOwnerReader,readMaxOwnerAdmin,TIMEOUT_MS};
