'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {DatabaseSync}=require('node:sqlite');
const {createDailySalesRecords}=require('./partner-club-daily-records');
const {createClubAnalytics}=require('./partner-club-analytics-query');
function configForReviewer(db,chatId){
 const raw=db.prepare('SELECT config_json FROM partner_club_settings WHERE id=1').get();
 let saved={};
 try{saved=JSON.parse(raw?.config_json||'{}');}catch(_){}
 const config={record_day:true,...saved};
 const reviewer=db.prepare('SELECT telegram_chat_id,role,active FROM admins WHERE id=?')
   .get(config.reviewer_admin_id??null);
 if(!/^[1-9][0-9]{0,19}$/.test(chatId)||!reviewer||reviewer.role!=='super'||!reviewer.active||
   String(reviewer.telegram_chat_id)!==chatId)throw Error('Reviewer changed');
 return config;
}
function manualRecord(db,records,value){
 const now=new Date(value?.now),chatId=String(value?.chatId||'');
 if(!Number.isFinite(now.getTime()))throw Error('Invalid day');
 const config=configForReviewer(db,chatId);
 const plan=records.planYesterday(now,config);
 if(!plan)return {created:false};
 // No write lock during historical aggregation.
 db.exec('BEGIN IMMEDIATE');
 try{
   const fresh=configForReviewer(db,chatId);
   if(!fresh.enabled||!fresh.record_day||String(fresh.chat_id)!==String(config.chat_id)||
      String(fresh.club_started_at)!==String(config.club_started_at)||
      String(fresh.reviewer_admin_id)!==String(config.reviewer_admin_id))throw Error('Club configuration changed');
   let created=false;
   const seen=db.prepare('SELECT 1 FROM partner_club_daily_record_checks WHERE local_day=?').get(plan.day);
   if(!seen){
     const c=plan.candidate;
     if(c)created=db.prepare("INSERT OR IGNORE INTO partner_club_events(event_key,event_type,message,status) VALUES(?,?,?,'draft')")
       .run(c.key,c.type,c.message).changes>0;
     db.prepare('INSERT OR IGNORE INTO partner_club_daily_record_checks(local_day) VALUES(?)').run(plan.day);
   }
   db.exec('COMMIT');
   return {created};
 }catch(error){try{db.exec('ROLLBACK');}catch(_){}throw error;}
}
let db,answer={ok:false};
try{
 const {source,kind,value}=workerData;
 db=new DatabaseSync(source,{readOnly:kind!=='record_day'});
 db.exec('PRAGMA busy_timeout=1000');
 const records=createDailySalesRecords(db,{readOnly:true});
 const queries=createClubAnalytics(db,records);
 let result;
 switch(kind){
   case 'analytics':
     if(!['today','yesterday','week'].includes(value))throw Error('Invalid period');
     result=queries.analytics(value);break;
   case 'top_products':
   case 'top_message':
     if(!['week','all'].includes(value))throw Error('Invalid period');
     result=kind==='top_products'?queries.topProducts(value):queries.topProductsMessage(value);break;
   case 'report':
     if(!['daily','weekly'].includes(value))throw Error('Invalid report');
     result=queries.report(value);break;
   case 'records':result=records.metrics();break;
   case 'validate':result=records.validate(value);break;
   case 'record_day':result=manualRecord(db,records,value);break;
   default:throw Error('Unknown club analytics operation');
 }
 db.close();db=null;
 answer={ok:true,value:result};
}catch(_){try{db?.close();}catch(_){}}
parentPort.postMessage(answer);
