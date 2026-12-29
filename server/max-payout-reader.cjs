'use strict';
// A single on-demand, read-only MAX administrative report. No app startup,
// migration, environment credentials, payment actions or cached report.
// The caller deadline is NOT cancellation of native filesystem I/O.
const path=require('node:path');
const {performance}=require('node:perf_hooks');
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
const TIMEOUT_MS=8000,MAX_PAGE=999999,MAX_TEXT=2800,MAX_DEPOSIT_TEXT=8192,MAX_STOCK_TEXT=32768;
function validSource(source){
 return typeof source==='string'&&path.isAbsolute(source)&&source!==path.parse(source).root&&!source.includes('\0');
}
function validPage(page){return Number.isSafeInteger(page)&&page>=1&&page<=MAX_PAGE;}
function validDeposit(deposit){return deposit===null||require('./max-deposit-report').validRead(deposit);}
function validStock(stock){return stock===null||require('./max-stock-report-read.cjs').validRead(stock);}
function readCommittedPage({source,at,monthly,page,deposit=null,stock=null}){
 if(!validSource(source)||typeof at!=='string'||!Number.isFinite(Date.parse(at))||typeof monthly!=='boolean'||!validPage(page)||!validDeposit(deposit)||!validStock(stock)||(deposit&&stock))return null;
 let db,text=null;
 try{
  const {DatabaseSync}=require('node:sqlite');
  db=new DatabaseSync(source,{readOnly:true});
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
  if(deposit)text=require('./max-deposit-report').formatRead(db,deposit);
  else if(stock)text=require('./max-stock-report-read.cjs').readStock(db,stock,new Date(at));
  else{
   const {collectPayoutPointSummary}=require('./payout-brief');
   const {formatPage}=require('./max-payout-report');
   text=formatPage(collectPayoutPointSummary(db,new Date(at),{monthly}),monthly?'payouts':'debts',page);
  }
  db.exec('COMMIT');
 }catch{text=null;}
 finally{if(db)try{db.close();}catch{text=null;}}
 return typeof text==='string'&&text.length>0&&text.length<=(stock?MAX_STOCK_TEXT:deposit?MAX_DEPOSIT_TEXT:MAX_TEXT)?text:null;
}
if(!isMainThread&&workerData?.kind==='max-payout-read'){
 parentPort.postMessage({text:readCommittedPage(workerData)});
}
function createMaxPayoutReader({WorkerClass=Worker,timeoutMs=TIMEOUT_MS,record=require('./runtime-diagnostics').recordOperation}={}){
 if(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>TIMEOUT_MS)throw Error('Invalid payout read deadline');
 let active=false;
 return function read(source,now,{monthly=false,page=1,deposit=null,stock=null}={}){
  if(active)return Promise.resolve({status:'busy'});
  if(!validSource(source)||!(now instanceof Date)||!Number.isFinite(now.getTime())||typeof monthly!=='boolean'||!validPage(page)||!validDeposit(deposit)||!validStock(stock)||(deposit&&stock))return Promise.resolve({status:'error'});
  const maxText=stock?MAX_STOCK_TEXT:deposit?MAX_DEPOSIT_TEXT:MAX_TEXT,metric=stock?'max_stock_read':deposit?'max_deposit_read':'max_payout_read';
  active=true;
  const started=performance.now();
  function result(status,text){
   const elapsed=performance.now()-started;
   // Fixed names and durations only, never amounts, names or paths.
   try{record(metric,elapsed);record(metric+'_'+status,elapsed);}catch{}
   return status==='ok'?{status,text}:{status};
  }
  return new Promise(resolve=>{
   let worker;
   try{
    worker=new WorkerClass(__filename,{
     workerData:{kind:'max-payout-read',source,at:now.toISOString(),monthly,page,deposit,stock},
     env:{},execArgv:['--disable-warning=ExperimentalWarning'],
     resourceLimits:{maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:8,stackSizeMb:2},
    });
   }catch{active=false;resolve(result('error'));return;}
   let settled=false,received=false,invalid=false,text=null,timer;
   function finish(status){
    if(settled)return;
    settled=true;clearTimeout(timer);resolve(result(status,text));
   }
   worker.on('message',message=>{
    if(received||!message||Object.keys(message).length!==1||
       !Object.prototype.hasOwnProperty.call(message,'text')||
       (message.text!==null&&(typeof message.text!=='string'||!message.text.length||message.text.length>maxText))){
     invalid=true;return;
    }
    received=true;text=message.text;
   });
   worker.once('error',()=>{invalid=true;finish('error');});
   worker.once('exit',code=>{
    active=false;
    finish(code===0&&received&&!invalid&&text!==null?'ok':'error');
   });
   // Never release the slot on timeout/error while native I/O might still
   // be running; discard every late result until real worker exit.
   timer=setTimeout(()=>finish('timeout'),timeoutMs);
   worker.unref?.();
  });
 };
}
const readMaxPayoutPage=createMaxPayoutReader();
const readMaxDepositPage=(source,deposit)=>readMaxPayoutPage(source,new Date(),{deposit});
const readMaxStockPage=(source,stock,now=new Date())=>readMaxPayoutPage(source,now,{stock});
module.exports={createMaxPayoutReader,readMaxPayoutPage,readMaxDepositPage,readMaxStockPage,TIMEOUT_MS};
