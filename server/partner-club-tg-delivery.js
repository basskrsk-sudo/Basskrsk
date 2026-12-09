'use strict';
// A separate durable delivery claim for each approved text. Never re-send an
// uncertain Telegram result or change the approved destination/content.
const db=require('./db');
db.exec("CREATE TABLE IF NOT EXISTS partner_club_tg_delivery(event_id INTEGER PRIMARY KEY,chat_id TEXT NOT NULL,message_html TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','failed','uncertain')),updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
function queue(id,chat,html){
 const result=db.prepare("INSERT OR IGNORE INTO partner_club_tg_delivery(event_id,chat_id,message_html,state) VALUES(?,?,?,'pending')").run(id,String(chat),html);
 return result.changes?'queued':'existing';
}
async function deliver(id,destination){
 const row=db.prepare("SELECT * FROM partner_club_tg_delivery WHERE event_id=?").get(id);
 if(!row)return {ok:false,message:'Telegram: нет ожидающей отправки #'+id+'.'};
 if(row.state==='sent')return {ok:true,message:'✅ Telegram: уже опубликовано.'};
 if(row.state==='sending'||row.state==='uncertain')return {ok:false,message:'⚠️ Telegram: результат неизвестен. Проверьте группу; повтор заблокирован (#'+id+').'};
 if(String(destination()||'')!==row.chat_id)return {ok:false,message:'Telegram: группа отключена или изменена. Повтор заблокирован.'};
 const claimed=db.prepare("UPDATE partner_club_tg_delivery SET state='sending',updated_at=CURRENT_TIMESTAMP WHERE event_id=? AND state IN ('pending','failed')").run(id);
 if(!claimed.changes)return {ok:false,message:'Telegram: отправка уже обрабатывается.'};
 let result;
 try{result=await require('./telegram').sendToChat(row.chat_id,row.message_html,{noRetry:true});}
 catch{result={};}
 const status=result?.status;
 const state=result?.ok&&result?.data?.ok===true?'sent':result?.skipped||(!result?.ok&&Number.isInteger(status)&&status>=400&&status<500&&status!==408&&result?.data?.ok===false)?'failed':'uncertain';
 db.prepare("UPDATE partner_club_tg_delivery SET state=?,updated_at=CURRENT_TIMESTAMP WHERE event_id=?").run(state,id);
 if(state==='sent')return {ok:true,message:'✅ Telegram: опубликовано.'};
 if(state==='failed')return {ok:false,message:'❌ Telegram: отклонено. Повтор после устранения причины: /clubtg retry '+id};
 return {ok:false,message:'⚠️ Telegram: результат не подтверждён. Проверьте группу (#'+id+'); повтор заблокирован.'};
}
async function control(text,authorized,destination){
 if(!authorized())return {ok:false,message:'Недостаточно прав'};
 const arg=String(text).replace(/^\/clubtg(?:@\w+)?\s*/i,'').trim();
 if(!arg||arg==='status'){
  const rows=db.prepare("SELECT event_id,state FROM partner_club_tg_delivery WHERE state!='sent' ORDER BY event_id DESC LIMIT 5").all();
  return {ok:true,message:'Telegram: '+(rows.length?rows.map(r=>'#'+r.event_id+' '+r.state).join(', '):'нет незавершённых отправок')+'\n/clubtg retry ID — повтор только ожидающей или отклонённой отправки.'};
 }
 const m=arg.match(/^retry\s+(\d{1,12})$/);
 if(!m)return {ok:false,message:'Формат: /clubtg retry ID'};
 const id=Number(m[1]);
 const result=await deliver(id,destination);
 if(result.ok)db.prepare("INSERT OR IGNORE INTO partner_club_delivery_log(event_id) VALUES(?)").run(id);
 return result;
}
module.exports={queue,deliver,control};
