'use strict';
// Only final provider acknowledgements use a separate connection. Approval and
// pre-send claims remain durable on the original connection before network I/O.
const {Worker}=require('node:worker_threads');
const path=require('node:path');
const db=require('./db');
let tail=Promise.resolve(),pending=0;
function finalize(channel,id,state,mid=null){
 if(pending>=16)return Promise.reject(Error('CLUB_FINALIZE_QUEUE_FULL'));
 pending++;
 const task=tail.then(()=>new Promise((resolve,reject)=>{
  const worker=new Worker(path.join(__dirname,'partner-club-delivery-finalize-worker.js'),{workerData:{source:db.DB_PATH,channel,id,state,mid},resourceLimits:{maxOldGenerationSizeMb:16}});
  let result,failed=false;
  worker.on('message',value=>{result=value;});
  worker.on('error',()=>{failed=true;});
  worker.on('exit',code=>{if(!failed&&code===0&&result===true)resolve();else reject(Error('CLUB_FINALIZE_UNCONFIRMED'));});
 }));
 tail=task.catch(()=>{});
 return task.finally(()=>{pending--;});
}
module.exports={finalize};
