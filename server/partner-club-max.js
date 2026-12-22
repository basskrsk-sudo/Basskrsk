'use strict';
// Opt-in text mirror. No background worker, no retrospective publication.
const db=require('./db');
db.exec(`CREATE TABLE IF NOT EXISTS partner_club_max_config(
 id INTEGER PRIMARY KEY CHECK(id=1), chat_id TEXT NOT NULL, title TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_club_max_delivery(
 event_id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, message_html TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','failed','uncertain')),
 mid TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
function configured(){return db.prepare('SELECT chat_id,title FROM partner_club_max_config WHERE id=1').get();}
function validId(id){
 if(!/^-?\d{1,19}$/.test(id))return false;
 try{const value=BigInt(id);return value!==0n&&value>=-(2n**63n)&&value<2n**63n&&String(value)===id;}catch(_){return false;}
}
function maxHtml(html){
 // Telegram-specific spoiler and expandable flags are not MAX markup.
 return String(html).replace(/<\/?tg-spoiler>/g,'').replace(/<blockquote expandable>/g,'<blockquote>');
}
function queue(id,html,photos=0){
 const cfg=configured();
 if(!cfg)return 'disabled';
 if(photos)return 'photos'; // Never silently drop pictures from the approved post.
 const created=db.prepare("INSERT OR IGNORE INTO partner_club_max_delivery(event_id,chat_id,message_html,state) VALUES(?,?,?,'pending')").run(id,cfg.chat_id,maxHtml(html));
 return created.changes?'queued':'existing';
}
async function deliver(id,{relay}={}){
 const entry=db.prepare('SELECT * FROM partner_club_max_delivery WHERE event_id=?').get(id);
 if(!entry)return {ok:false,message:'MAX: нет ожидающей отправки для #'+id+'.'};
 if(entry.state==='sent')return {ok:true,message:'✅ MAX: уже опубликовано.'};
 if(['sending','uncertain'].includes(entry.state))return {ok:false,message:'⚠️ MAX: результат неизвестен; повтор заблокирован, проверьте группу (#'+id+').'};
 if(configured()?.chat_id!==entry.chat_id)return {ok:false,message:'MAX: группа отключена или изменена. Повтор заблокирован.'};
 const claimed=db.prepare("UPDATE partner_club_max_delivery SET state='sending',updated_at=CURRENT_TIMESTAMP WHERE event_id=? AND state IN ('pending','failed')").run(id);
 if(!claimed.changes)return {ok:false,message:'MAX: отправка уже обрабатывается.'};
 let result;
 try{
   // Only the already approved and durably claimed text may use the relay.
   // null means no cloud request was attempted. Every other outcome, even
   // uncertain, must be finalized without a direct fallback or replay.
   const remote=await (relay||require('./cloud-club-max-delivery.cjs').deliverClubMax)(entry.chat_id,entry.message_html);
   result=remote??await require('./max-bot').postClubMaxMessage(entry.chat_id,entry.message_html);
 }
 catch(_){result={state:'uncertain'};}
 const state=result?.state==='sent'&&result.mid?'sent':result?.state==='failed'?'failed':'uncertain';
 try{await require('./partner-club-delivery-finalize').finalize('max',id,state,state==='sent'?result.mid:null);}
 catch{return {ok:false,message:'⚠️ MAX: результат не сохранён; проверьте группу, повтор заблокирован (#'+id+').'};}
 if(state==='sent')return {ok:true,message:'✅ MAX: опубликовано.'};
 if(state==='failed')return {ok:false,message:'❌ MAX: отправка отклонена. После устранения причины: /clubmax retry '+id+' (Telegram повторно не отправится).'};
 return {ok:false,message:'⚠️ MAX: результат не подтверждён. Проверьте группу; повтор заблокирован (#'+id+').'};
}
let binding=false;
async function control(text,authorized,{readOnlyBinding=false}={}){
 if(!authorized())return {ok:false,message:'Эта команда доступна только модератору Клуба партнёров.'};
 const arg=String(text).replace(/^\/clubmax(?:@\w+)?\s*/i,'').trim();
 if(!arg||arg==='status'){
   const cfg=configured();
   const pending=db.prepare("SELECT event_id,state FROM partner_club_max_delivery WHERE state!='sent' ORDER BY event_id DESC LIMIT 5").all();
   return {ok:true,message:(cfg?'MAX подключён: '+cfg.title+' ('+cfg.chat_id+')':'MAX пока не подключён.')+
    '\nВ группе MAX отправьте /chatid, затем здесь /clubmax ID.\n/clubmax off — отключить.\n/clubmax retry НОМЕР — повторить только отклонённую или ожидающую отправку MAX.'+
    (pending.length?'\nНезавершённые: '+pending.map(x=>'#'+x.event_id+' '+x.state).join(', '):'')};
 }
 if(binding)return {ok:false,message:'Проверка подключения уже выполняется.'};
 if(arg==='off'){
   db.prepare('DELETE FROM partner_club_max_config WHERE id=1').run();
   return {ok:true,message:'MAX отключён. Telegram продолжает работать.'};
 }
 const retry=arg.match(/^retry\s+(\d{1,12})$/);
 if(retry)return deliver(Number(retry[1]));
 if(!validId(arg))return {ok:false,message:'Введите /clubmax ID группы MAX из команды /chatid.'};
 if(configured()?.chat_id===arg)return {ok:true,message:'Эта группа MAX уже подключена.'};
 binding=true;
 try{
   const bot=require('./max-bot');
   const chat=await bot.getClubMaxChat(arg);
   if(chat?.type!=='chat'||chat.status!=='active'||String(chat.chat_id)!==arg)
     return {ok:false,message:'MAX не подтвердил активную группу с этим ID.'};
   if(!authorized())return {ok:false,message:'Права модератора изменились.'};
   const title=String(chat.title||'Клуб партнёров').slice(0,200);
   if(!readOnlyBinding){
     const tested=await bot.postClubMaxMessage(arg,'🐾 ХвостМаркет: проверка подключения Клуба партнёров.');
     if(tested?.state!=='sent'||!tested.mid)
       return {ok:false,message:'MAX не подтвердил тестовую публикацию. Привязка не изменена.'};
   }
   if(!authorized())return {ok:false,message:'Права модератора изменились. Привязка не изменена.'};
   db.prepare("INSERT INTO partner_club_max_config(id,chat_id,title) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET chat_id=excluded.chat_id,title=excluded.title").run(arg,title);
   return {ok:true,message:'✅ MAX подключён: '+title+'. Новые согласованные текстовые публикации будут отправляться в Telegram и MAX.'};
 }catch(_){
   return {ok:false,message:'Не удалось проверить MAX. Убедитесь, что бот добавлен в нужную группу. Привязка не изменена.'};
 }finally{binding=false;}
}
module.exports={configured,queue,deliver,control,maxHtml};
