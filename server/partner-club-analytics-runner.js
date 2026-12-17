'use strict';
// On-demand optional analytics. Do not start a second isolate while native
// SQLite I/O may still be blocked after a caller timeout.
const path=require('node:path');
const {Worker}=require('node:worker_threads');
const {maintenanceGate}=require('./maintenance-gate');
const kinds=new Set(['analytics','top_products','top_message','report','records','validate','record_day']);
const unavailable=message=>Object.assign(new Error(message),{statusCode:503,publicMessage:true});
function createClubAnalyticsRunner({WorkerClass=Worker,timeoutMs=30000,
  acquire=()=>maintenanceGate.tryAcquire('club_analytics')}={}){
 let active=false;
 return function run(source,kind,value){
   if(typeof source!=='string'||!source||!kinds.has(kind))return Promise.reject(new TypeError('Invalid club analytics request'));
   if(active)return Promise.reject(unavailable('Аналитика Клуба партнёров уже выполняется. Повторите запрос позднее.'));
   const release=acquire();
   if(!release)return Promise.reject(unavailable('Выполняется обслуживание системы. Повторите запрос позднее.'));
   active=true;
   let worker;
   try{
     worker=new WorkerClass(path.join(__dirname,'partner-club-analytics-worker.js'),{
       workerData:{source,kind,value},resourceLimits:{maxOldGenerationSizeMb:32}
     });
   }catch(_){
     active=false;release();
     return Promise.reject(unavailable('Не удалось запустить аналитику. Повторите запрос позднее.'));
   }
   return new Promise((resolve,reject)=>{
     let received=null,failed=false,settled=false,released=false;
     const finish=(error,result)=>{
       if(settled)return;
       settled=true;
       if(error)reject(error);else resolve(result);
     };
     const releaseSlot=()=>{
       if(released)return;
       released=true;clearTimeout(timer);active=false;release();
     };
     const timer=setTimeout(()=>{
       finish(unavailable('Превышено время ожидания аналитики. Проверьте очередь перед повторным запросом.'));
       Promise.resolve().then(()=>worker.terminate()).then(releaseSlot,()=>{});
     },timeoutMs);
     worker.once('message',message=>{received=message;});
     worker.once('error',()=>{failed=true;});
     worker.once('exit',code=>{
       releaseSlot();
       if(!failed&&code===0&&received?.ok===true)finish(null,received.value);
       else finish(unavailable('Не удалось выполнить аналитику. Повторите запрос позднее.'));
     });
   });
 };
}
const runClubAnalytics=createClubAnalyticsRunner();
module.exports={createClubAnalyticsRunner,runClubAnalytics};
