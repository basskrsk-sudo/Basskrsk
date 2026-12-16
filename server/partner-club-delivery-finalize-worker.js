'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {DatabaseSync}=require('node:sqlite');
let db;
try{
 const {source,channel,id,state,mid}=workerData;
 if(!['max','tg'].includes(channel)||!['sent','failed','uncertain'].includes(state)||!Number.isSafeInteger(id))throw Error('Invalid acknowledgement');
 db=new DatabaseSync(source);
 db.exec('PRAGMA busy_timeout=1000');
 const result=channel==='max'
  ?db.prepare("UPDATE partner_club_max_delivery SET state=?,mid=?,updated_at=CURRENT_TIMESTAMP WHERE event_id=? AND state='sending'").run(state,state==='sent'?mid:null,id)
  :db.prepare("UPDATE partner_club_tg_delivery SET state=?,updated_at=CURRENT_TIMESTAMP WHERE event_id=? AND state='sending'").run(state,id);
 db.close();db=null;
 parentPort.postMessage(result.changes===1);
}catch{try{db?.close();}catch{}parentPort.postMessage(false);}
