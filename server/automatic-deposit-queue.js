'use strict';
// A durable, non-PII job for internal advance settlement. The paid order
// transaction owns insertion; the payout transaction owns job completion.
// Never replay historical orders, initiate transfers or poll when idle.
const settlement=require('./automatic-deposit-settlement');
function initialize(db){
 db.exec("CREATE TABLE IF NOT EXISTS partner_deposit_auto_jobs ("+
   "order_id INTEGER PRIMARY KEY,point_id TEXT NOT NULL,context_json TEXT,"+
   "state TEXT NOT NULL CHECK(state IN ('pending','review','reviewed')),"+
   "reason TEXT,reviewed_by INTEGER,reviewed_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);"+
   "CREATE INDEX IF NOT EXISTS partner_deposit_auto_jobs_state_idx ON partner_deposit_auto_jobs(state,order_id);"+
   "CREATE INDEX IF NOT EXISTS partner_deposit_auto_jobs_point_idx ON partner_deposit_auto_jobs(point_id,state,order_id)");
}
function hasTable(db){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_deposit_auto_jobs'").get();}
function enqueue(db,order){
 if(!db.isTransaction)throw Error('Paid transaction required');
 if(!order||order.status!=='paid'||!order.point_id||!Number.isSafeInteger(order.id))return false;
 let context,state='pending',reason=null;
 try{context=settlement.capture(db,order);}
 catch(e){if(e.code!=='DEPOSIT_REVIEW_REQUIRED')throw e;state='review';reason='recipient_review';}
 if(!context&&state==='pending')return false;
 return db.prepare("INSERT INTO partner_deposit_auto_jobs(order_id,point_id,context_json,state,reason) VALUES(?,?,?,?,?) ON CONFLICT(order_id) DO NOTHING")
  .run(order.id,order.point_id,context?JSON.stringify(context):null,state,reason).changes>0&&state==='pending';
}
function storageFailure(e){
 const n=Number(e?.errcode);
 return (Number.isInteger(n)&&[5,6,8,10,11,13,14,26].includes(n&255))||
   /SQLITE_(BUSY|LOCKED|IOERR|FULL|CORRUPT|READONLY|CANTOPEN)|database (?:table )?is locked/i.test(String(e?.message||'')+' '+String(e?.code||''));
}
function processOne(db){
 // A read-only fast path keeps the idle server free of writer locks.
 const candidate=db.prepare("SELECT order_id FROM partner_deposit_auto_jobs WHERE state='pending' ORDER BY order_id LIMIT 1").get();
 if(!candidate)return {status:'idle'};
 db.exec('BEGIN IMMEDIATE');
 try{
  const job=db.prepare("SELECT * FROM partner_deposit_auto_jobs WHERE order_id=? AND state='pending'").get(candidate.order_id);
  if(!job){db.exec('COMMIT');return {status:'skipped'};}
  const remove=()=>db.prepare('DELETE FROM partner_deposit_auto_jobs WHERE order_id=?').run(job.order_id);
  const review=reason=>{
   db.prepare("UPDATE partner_deposit_auto_jobs SET state='review',reason=? WHERE order_id=? AND state='pending'").run(reason,job.order_id);
   db.exec('COMMIT');return {status:'review',reason};
  };
  if(db.prepare("SELECT 1 FROM partner_deposit_auto_orders WHERE order_id=?").get(job.order_id)){
   remove();db.exec('COMMIT');return {status:'duplicate'};
  }
  const order=db.prepare('SELECT * FROM orders WHERE id=?').get(job.order_id);
  let snapshot;
  try{snapshot=settlement.capture(db,order);}
  catch(e){if(e.code!=='DEPOSIT_REVIEW_REQUIRED')throw e;return review('recipient_review');}
  // Conservative by design: a new credit, reversal, changed rate, role,
  // config, refund or even another queued settlement can require review.
  // Never apply money under different authorization/advance conditions.
  if(!snapshot||order.point_id!==job.point_id||JSON.stringify(snapshot)!==job.context_json)return review('context_changed');
  db.exec('SAVEPOINT hm_auto_deposit');
  let result;
  try{
   result=settlement.onPaidInTransaction(db,order);
   if(!['settled','duplicate'].includes(result.status))throw Error('Deposit policy changed');
   remove();
   db.exec('RELEASE hm_auto_deposit');
  }catch(e){
   db.exec('ROLLBACK TO hm_auto_deposit');db.exec('RELEASE hm_auto_deposit');
   if(storageFailure(e))throw e;
   return review('settlement_review');
  }
  db.exec('COMMIT');return result;
 }catch(e){try{db.exec('ROLLBACK');}catch(_){}throw e;}
}
function summary(db,point){
 if(!hasTable(db))return {pending:0,review:0,rows:[]};
 const counts=db.prepare("SELECT COUNT(CASE WHEN state='pending' THEN 1 END) pending,COUNT(CASE WHEN state='review' THEN 1 END) review FROM partner_deposit_auto_jobs WHERE point_id=? AND state IN ('pending','review')").get(point);
 const rows=db.prepare("SELECT j.order_id,j.state,j.reason,j.created_at,o.display_number FROM partner_deposit_auto_jobs j LEFT JOIN orders o ON o.id=j.order_id WHERE j.point_id=? AND j.state IN ('pending','review') ORDER BY CASE WHEN j.state='review' THEN 0 ELSE 1 END,j.order_id LIMIT 20").all(point);
 return {...counts,rows};
}
function acknowledge(db,point,orderId,adminId){
 if(!hasTable(db)||!Number.isSafeInteger(orderId)||!Number.isSafeInteger(adminId))return false;
 if(!db.prepare("SELECT 1 FROM admins WHERE id=? AND active=1 AND role='super'").get(adminId))return false;
 return db.prepare("UPDATE partner_deposit_auto_jobs SET state='reviewed',reviewed_by=?,reviewed_at=CURRENT_TIMESTAMP WHERE order_id=? AND point_id=? AND state='review'").run(adminId,orderId,point).changes===1;
}
// Startup and paid-commit wakeups only. One small transaction per turn;
// bounded retry on unavailable storage, no recurring work in an idle shop.
function createWorker({run,setTimer=setTimeout,clearTimer=clearTimeout,onError=()=>console.warn('[deposit-auto] Recovery deferred; jobs remain durable')}){
 let started=false,timer=null,failures=0;
 function schedule(delay){
  if(!started||timer!==null)return;
  timer=setTimer(()=>{
   timer=null;if(!started)return;
   try{const r=run();failures=0;if(r.status!=='idle')schedule(100);}
   catch(_){failures++;onError();if(failures<5)schedule(30000);}
  },delay);
  timer?.unref?.();
 }
 return {start(){if(started)return;started=true;failures=0;schedule(0);},
  wake(){if(!started)return;failures=0;schedule(0);},
  stop(){started=false;failures=0;if(timer!==null)clearTimer(timer);timer=null;}};
}
let worker=null;
function start(db){if(worker)return;worker=createWorker({run:()=>processOne(db)});worker.start();}
function wake(){worker?.wake();}
function stop(){worker?.stop();worker=null;}
module.exports={initialize,enqueue,processOne,summary,acknowledge,createWorker,start,wake,stop};
