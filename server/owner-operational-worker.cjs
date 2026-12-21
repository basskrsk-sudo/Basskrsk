'use strict';
// A single read-only snapshot; no initialization of the writable database.
const {parentPort,workerData}=require('node:worker_threads');
const {DatabaseSync}=require('node:sqlite');
const {collectOperationalReport,collectOperationalDetail}=require('./owner-operational-data.cjs');
const {getUnitEconomicsSettings}=require('./unit-economics');
let db,result={ok:false};
try{
  db=new DatabaseSync(workerData.source,{readOnly:true});
  db.exec('PRAGMA busy_timeout=1000; BEGIN');
  const report=(workerData.detail===true?collectOperationalDetail:collectOperationalReport)(db,new Date(workerData.at),getUnitEconomicsSettings(db).assumptions);
  db.exec('ROLLBACK');db.close();db=null;result={ok:true,report};
}catch{try{db?.close();}catch{}}
parentPort.postMessage(result);
