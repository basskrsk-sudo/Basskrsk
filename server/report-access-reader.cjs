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
function menuChatId(value){
 if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
 if(typeof value!=='string'&&typeof value!=='number')return null;
 const id=String(value);
 return /^\d{1,20}$/.test(id)?id:null;
}
function chatFor(mode,value){
 return mode==='owner'?maxOwnerId(value):mode==='menu'?menuChatId(value):null;
}
function validMenu(value){
 const keys=['hasTasks','hasStock','hasOwnerTools'];
 return !!value&&typeof value==='object'&&Object.keys(value).length===keys.length&&
  keys.every(k=>Object.prototype.hasOwnProperty.call(value,k)&&typeof value[k]==='boolean');
}
function readCommittedAccess(source,chatId,mode){
 if(!validSource(source)||!chatFor(mode,chatId))return null;
 let db,result=null;
 try{
  const {DatabaseSync}=require('node:sqlite');
  const resolveStock=mode==='menu'?require('./max-stock-access.cjs').resolveStockAccess:null;
  db=new DatabaseSync(source,{readOnly:true});
  // No schema initialization, credentials, or writes. Menu flags are
  // resolved together in a single committed read snapshot.
  if(mode==='menu'){
   db.exec('PRAGMA query_only=ON; BEGIN');
   const hasTasks=!!db.prepare('SELECT 1 FROM task_assignees WHERE active=1 AND max_chat_id=? LIMIT 1').get(chatId);
   const hasStock=!!resolveStock(chatId,db);
   const hasOwnerTools=!!linkedMaxSuperAdmin(chatId,db);
   db.exec('COMMIT');
   result={hasTasks,hasStock,hasOwnerTools};
  }else{
   // Exact existing active role, chat binding and ambiguity check.
   result=maxOwnerId(linkedMaxSuperAdmin(chatId,db));
  }
 }catch{result=null;}
 finally{if(db)try{db.close();}catch{result=null;}}
 return result;
}
if(!isMainThread&&workerData?.kind==='max-owner-access-read'){
 const mode=workerData.mode;
 const result=readCommittedAccess(workerData.source,workerData.chatId,mode);
 parentPort.postMessage(mode==='menu'?{menu:result}:{adminId:result});
}
function createMaxOwnerReader({WorkerClass=Worker,timeoutMs=TIMEOUT_MS}={}){
 if(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>TIMEOUT_MS)throw Error('Invalid owner read deadline');
 let active=false;
 return function read(source,chatId,mode='owner'){
  const id=chatFor(mode,chatId);
  if(active||!validSource(source)||!id)return Promise.resolve(null);
  active=true;
  return new Promise(resolve=>{
   let worker;
   try{
    worker=new WorkerClass(__filename,{
     workerData:{kind:'max-owner-access-read',source,chatId:id,mode},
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
    const key=mode==='menu'?'menu':'adminId';
    if(received||!message||Object.keys(message).length!==1||
       !Object.prototype.hasOwnProperty.call(message,key)){
     invalid=true;return;
    }
    const candidate=message[key];
    if(candidate!==null&&(mode==='menu'?!validMenu(candidate):
       typeof candidate!=='string'||!maxOwnerId(candidate))){
     invalid=true;return;
    }
    received=true;value=candidate;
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
const readMaxMenuAccess=(source,chatId)=>readMaxOwnerAdmin(source,chatId,'menu');
module.exports={createMaxOwnerReader,readMaxOwnerAdmin,readMaxMenuAccess,TIMEOUT_MS};
