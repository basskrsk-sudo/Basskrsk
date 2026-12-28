'use strict';
// Moderator-only edits of confirmed Partner Club MAX publications.
// Never modify the original publication receipt, shared Telegram draft,
// payment, or delivery state. No POST to a group, no delete and no retries.
const {randomBytes,createHash}=require('node:crypto');
const {midAllowed,textAllowed,chatId,definiteRefusal}=require('../cloud/club-max-delivery/protocol.cjs');
const WEEK=7*24*60*60*1000, TTL=15*60*1000, CHECK_DELAY=60000, PAGE=8;
const validId=v=>['string','number'].includes(typeof v)&&/^[1-9]\d{0,14}$/.test(String(v))&&Number.isSafeInteger(Number(v));
const safeActor=v=>['string','number'].includes(typeof v)&&/^[1-9]\d{0,18}$/.test(String(v))&&(typeof v!=='number'||Number.isSafeInteger(v));
const exactChat=v=>chatId(String(v??''))&&(typeof v!=='number'||Number.isSafeInteger(v));
const normalize=v=>String(v??'').replace(/\r\n?/g,'\n');
const reply=(ok,message,attachments)=>({ok,message,...(attachments?{attachments}:{})});
const keyboard=buttons=>[{type:'inline_keyboard',payload:{buttons}}];
const button=(text,payload)=>({type:'callback',text,payload});
const digest=(text,markup,at)=>createHash('sha256').update(JSON.stringify([text,markup??null,at])).digest('hex');
const isCommand=text=>/^\/(?:clubhistory|clubedit|clubeditcheck)(?:\s|$)/i.test(String(text||''));
const isCallback=payload=>/^clubedit:(?:open:[1-9]\d{0,14}|(?:apply|cancel):[a-f0-9]{32})$/.test(String(payload||''));

// The same bot must own the exact recorded message in the current group.
// Cloud relay is deliberately send-only; never broaden it or try a POST
// fallback when the existing authenticated MAX API is unavailable.
function createProvider(api){
 async function read(group,mid){
  if(!exactChat(group)||!midAllowed(mid))return null;
  try{
   const me=await api('/me',{redirect:'error'});
   if(me?.is_bot!==true||!safeActor(me.user_id))return null;
   const data=await api('/messages/'+encodeURIComponent(mid),{redirect:'error'});
   const message=data?.body?data:data?.message;
   if(!message||message.body?.mid!==mid||message.recipient?.chat_type!=='chat'||
      !exactChat(message.recipient.chat_id)||String(message.recipient.chat_id)!==String(group)||
      message.sender?.is_bot!==true||!safeActor(message.sender.user_id)||
      String(message.sender.user_id)!==String(me.user_id)||
      !Number.isSafeInteger(message.timestamp)||typeof message.body?.text!=='string')return null;
   const text=normalize(message.body.text);
   if(!text.trim()||text.length>4000)return null;
   return {text,at:message.timestamp,revision:digest(text,message.body.markup,message.timestamp)};
  }catch{return null;}
 }
 async function edit(mid,text){
  if(!midAllowed(mid)||!textAllowed(text)||text.length>3000)return {state:'failed'};
  try{
   // Omit attachments/link: preserve existing attachments. Plain text in
   // v1 is intentional; the exact text is shown before confirmation.
   const data=await api('/messages?message_id='+encodeURIComponent(mid),{
    method:'PUT',redirect:'error',body:JSON.stringify({text,notify:false})
   });
   return {state:data?.success===true?'applied':data?.success===false?'failed':'uncertain'};
  }catch(error){return {state:definiteRefusal(error?.statusCode)?'failed':'uncertain'};}
 }
 return {read,edit};
}
function createPublishedEditor({db,isModerator,currentGroup,provider,now=Date.now,token=()=>randomBytes(16).toString('hex')}){
 db.exec(
  "CREATE TABLE IF NOT EXISTS partner_club_max_edits("+
  "id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, event_id INTEGER NOT NULL, chat_id TEXT NOT NULL, mid TEXT NOT NULL,"+
  "moderator_chat TEXT NOT NULL, actor_id TEXT NOT NULL, old_text TEXT NOT NULL, old_revision TEXT NOT NULL, new_text TEXT NOT NULL,"+
  "state TEXT NOT NULL CHECK(state IN ('draft','cancelled','sending','applied','failed','uncertain')),"+
  "created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, claimed_at INTEGER, finished_at INTEGER);"+
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_club_max_edit_active ON partner_club_max_edits(chat_id,mid) WHERE state IN ('draft','sending','uncertain');"+
  "CREATE INDEX IF NOT EXISTS idx_club_max_edit_event ON partner_club_max_edits(event_id,id DESC);"+
  "CREATE INDEX IF NOT EXISTS idx_club_max_edit_claim ON partner_club_max_edits(chat_id,claimed_at DESC);"
 );
 function authorized(chat,actor){return exactChat(chat)&&safeActor(actor)&&isModerator(chat);}
 function group(){const value=currentGroup();return exactChat(value)?String(value):null;}
 function target(id){
  const g=group();
  if(!validId(id)||!g)return null;
  const row=db.prepare("SELECT event_id,chat_id,mid,message_html,updated_at FROM partner_club_max_delivery WHERE event_id=? AND chat_id=? AND state='sent'").get(Number(id),g);
  return row&&midAllowed(row.mid)?row:null;
 }
 function sameTarget(row){const t=target(row.event_id);return !!t&&t.chat_id===row.chat_id&&t.mid===row.mid;}
 function active(row){return db.prepare("SELECT * FROM partner_club_max_edits WHERE chat_id=? AND mid=? AND state IN ('draft','sending','uncertain') ORDER BY id DESC LIMIT 1").get(row.chat_id,row.mid);}
 function record(t){return db.prepare('SELECT * FROM partner_club_max_edits WHERE token=?').get(t);}
 function owned(row,chat,actor){return row&&row.moderator_chat===String(chat)&&row.actor_id===String(actor)&&authorized(chat,actor);}
 function transaction(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const result=fn();db.exec('COMMIT');return result;}catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}
 }
 function editable(message){const age=now()-message.at;return age>=0&&age<WEEK;}
 function history(chat,actor,page=1){
  if(!authorized(chat,actor))return reply(false,'Недостаточно прав.');
  const g=group();
  if(!g)return reply(false,'Партнёрская группа MAX не подключена.');
  if(!Number.isInteger(page)||page<1||page>50)return reply(false,'Формат: /clubhistory или /clubhistory 2 (до 50 страниц).');
  const rows=db.prepare("SELECT d.event_id,d.message_html,d.updated_at,(SELECT e.new_text FROM partner_club_max_edits e WHERE e.event_id=d.event_id AND e.chat_id=d.chat_id AND e.mid=d.mid AND e.state='applied' ORDER BY e.id DESC LIMIT 1) AS edited FROM partner_club_max_delivery d WHERE d.chat_id=? AND d.state='sent' AND d.mid IS NOT NULL AND d.mid!='' ORDER BY d.event_id DESC LIMIT ? OFFSET ?").all(g,PAGE+1,(page-1)*PAGE);
  if(!rows.length)return reply(true,'Нет сохранённых публикаций на этой странице.');
  const list=rows.slice(0,PAGE),lines=['📋 Опубликовано в партнёрской группе MAX · стр. '+page,'Редактирование доступно в течение 7 суток. Срок проверяется в MAX.',''];
  const buttons=[];
  for(const row of list){
   const text=String(row.edited??row.message_html).replace(/<[^>]*>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/\s+/g,' ').slice(0,160);
   lines.push('#'+row.event_id+' · '+String(row.updated_at||'')+' UTC',text,'');
   buttons.push([button('✏️ Изменить #'+row.event_id,'clubedit:open:'+row.event_id)]);
  }
  if(rows.length>PAGE&&page<50)lines.push('Следующая страница: /clubhistory '+(page+1));
  return reply(true,lines.join('\n'),keyboard(buttons));
 }
 async function open(chat,actor,id){
  const row=target(id);
  if(!row)return reply(false,'Подтверждённая публикация в текущей группе не найдена.');
  const message=await provider.read(row.chat_id,row.mid);
  if(!authorized(chat,actor)||!sameTarget(row))return reply(false,'Права или группа изменились.');
  if(!message)return reply(false,'Не удалось подтвердить исходное сообщение и владельца бота в MAX. Изменения не выполнялись.');
  if(!editable(message))return reply(false,'Срок редактирования публикации (7 суток) истёк.');
  const pending=active(row);
  if(pending&&['sending','uncertain'].includes(pending.state))return reply(false,'Есть неподтверждённое изменение. /clubeditcheck '+row.event_id+' — проверить состояние, без повторной отправки.');
  return reply(true,'✏️ Публикация #'+row.event_id+' · текущий текст MAX\n\n'+message.text.slice(0,3200)+(message.text.length>3200?'\n[Текст сокращён]':'')+
    '\n\nОтправьте /clubedit '+row.event_id+' и полный новый текст одним сообщением. Изменение только в MAX, после подтверждения.');
 }
 async function prepare(chat,actor,id,text){
  const next=normalize(text).trim();
  if(!textAllowed(next)||next.length>3000)return reply(false,'Укажите полный новый текст от 1 до 3000 символов.');
  const row=target(id);
  if(!row)return reply(false,'Подтверждённая публикация в текущей группе не найдена.');
  const message=await provider.read(row.chat_id,row.mid);
  if(!authorized(chat,actor)||!sameTarget(row))return reply(false,'Права или группа изменились.');
  if(!message)return reply(false,'Не удалось подтвердить исходное сообщение в MAX. Изменения не выполнялись.');
  if(!editable(message))return reply(false,'Срок редактирования публикации (7 суток) истёк.');
  if(message.text===next)return reply(false,'Текст не изменился.');
  const key=token(),at=now();
  if(!/^[a-f0-9]{32}$/.test(key))return reply(false,'Не удалось создать защищённое подтверждение.');
  const saved=transaction(()=>{
   if(!authorized(chat,actor)||!sameTarget(row))return false;
   const pending=active(row);
   if(pending&&pending.state!=='draft')return false;
   if(pending)db.prepare("UPDATE partner_club_max_edits SET state='cancelled',finished_at=? WHERE id=? AND state='draft'").run(at,pending.id);
   db.prepare("INSERT INTO partner_club_max_edits(token,event_id,chat_id,mid,moderator_chat,actor_id,old_text,old_revision,new_text,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?)")
    .run(key,row.event_id,row.chat_id,row.mid,String(chat),String(actor),message.text,message.revision,next,at,at+TTL);
   return true;
  });
  if(!saved)return reply(false,'Есть незавершённое изменение или изменились права. /clubeditcheck '+id);
  return reply(true,'📝 Новый текст публикации #'+id+' (только MAX)\n\n'+next+
    '\n\nЗаменить текст исходного сообщения? Telegram и расчёты не изменятся. Подтверждение действительно 15 минут.',
    keyboard([[button('✅ Применить','clubedit:apply:'+key)],[button('Отменить','clubedit:cancel:'+key)]]));
 }
 function finish(row,state){
  try{
   return db.prepare("UPDATE partner_club_max_edits SET state=?,finished_at=? WHERE id=? AND state IN ('sending','uncertain')").run(state,now(),row.id).changes===1;
  }catch{return false;}
 }
 async function apply(chat,actor,key){
  const row=record(key);
  if(!owned(row,chat,actor))return reply(false,'Недостаточно прав или подтверждение недействительно.');
  if(row.state==='applied')return reply(true,'Изменение уже подтверждено. Повтор не выполнялся.');
  if(row.state!=='draft')return reply(false,'Подтверждение уже обработано. /clubeditcheck '+row.event_id);
  if(row.expires_at<=now()||!sameTarget(row))return reply(false,'Предпросмотр устарел. Откройте /clubedit '+row.event_id+' заново.');
  // Re-read original before the durable claim. A competing callback cannot
  // win a second claim. Never hold the write lock across an API request.
  const before=await provider.read(row.chat_id,row.mid);
  if(!owned(row,chat,actor)||!sameTarget(row))return reply(false,'Права или группа изменились.');
  if(!before||before.revision!==row.old_revision||!editable(before))return reply(false,'Исходное сообщение изменилось, недоступно или старше 7 суток. Создайте свежий предпросмотр.');
  const at=now();
  const claimed=transaction(()=>{
   if(!owned(row,chat,actor)||!sameTarget(row)||row.expires_at<=at||!editable(before))return false;
   const recent=db.prepare('SELECT 1 FROM partner_club_max_edits WHERE chat_id=? AND claimed_at>? LIMIT 1').get(row.chat_id,at-1000);
   if(recent)return false;
   return db.prepare("UPDATE partner_club_max_edits SET state='sending',claimed_at=? WHERE id=? AND state='draft' AND expires_at>?").run(at,row.id,at).changes===1;
  });
  if(!claimed)return reply(false,'Подтверждение уже обработано или другое изменение выполняется. /clubeditcheck '+row.event_id);
  // From here the operation is claimed. On restart or ambiguous response
  // read-only reconciliation is the only allowed continuation.
  let outcome;
  try{outcome=await provider.edit(row.mid,row.new_text);}catch{outcome={state:'uncertain'};}
  if(outcome?.state==='failed'){
   return finish(row,'failed')?reply(false,'MAX отклонил изменение. Исходная публикация не отправлялась повторно. Создайте новый предпросмотр при необходимости.'):
     reply(false,'Результат не сохранён. /clubeditcheck '+row.event_id);
  }
  let after=null;
  try{after=await provider.read(row.chat_id,row.mid);}catch{}
  const confirmed=after?.text===row.new_text&&after.at===before.at;
  const stored=finish(row,confirmed?'applied':'uncertain');
  if(confirmed&&stored)return reply(true,'✅ Публикация #'+row.event_id+' изменена в MAX. Новое сообщение не создавалось.');
  return reply(false,'⚠️ Результат изменения не подтверждён. Повтор заблокирован. /clubeditcheck '+row.event_id);
 }
 function cancel(chat,actor,key){
  const row=record(key);
  if(!owned(row,chat,actor))return reply(false,'Недостаточно прав.');
  const changed=db.prepare("UPDATE partner_club_max_edits SET state='cancelled',finished_at=? WHERE id=? AND state='draft'").run(now(),row.id).changes;
  return reply(changed===1,changed?'Редактирование отменено. Публикация не изменена.':'Подтверждение уже обработано.');
 }
 async function check(chat,actor,id){
  const t=target(id);
  if(!t)return reply(false,'Публикация в текущей группе не найдена.');
  const row=db.prepare('SELECT * FROM partner_club_max_edits WHERE event_id=? AND chat_id=? AND mid=? ORDER BY id DESC LIMIT 1').get(t.event_id,t.chat_id,t.mid);
  if(!row)return reply(true,'Изменений для этой публикации нет.');
  if(!['sending','uncertain'].includes(row.state))return reply(true,'Последнее изменение #'+id+': '+({applied:'подтверждено',failed:'отклонено',draft:'ожидает подтверждения',cancelled:'отменено'}[row.state]||row.state)+'.');
  if(row.state==='sending'&&now()-(row.claimed_at||now())<CHECK_DELAY)return reply(false,'Изменение ещё обрабатывается. Проверьте состояние после завершения запроса.');
  const message=await provider.read(t.chat_id,t.mid);
  if(!authorized(chat,actor)||!sameTarget(t))return reply(false,'Права или группа изменились.');
  if(message?.text===row.new_text&&finish(row,'applied'))return reply(true,'✅ MAX подтвердил новый текст. Повторная отправка не выполнялась.');
  return reply(false,'⚠️ Новый текст не подтверждён. Повтор по-прежнему заблокирован. Проверьте исходную публикацию в группе; автоматически ничего не отправляется.');
 }
 async function command(chat,actor,text){
  if(!authorized(chat,actor))return reply(false,'Недостаточно прав.');
  try{
   const s=String(text||'').trim();
   if(/^\/clubhistory(?:\s|$)/i.test(s)){const m=s.match(/^\/clubhistory(?:\s+(\d{1,2}))?$/i);return m?history(chat,actor,Number(m[1]||1)):reply(false,'Формат: /clubhistory [страница]');}
   const status=s.match(/^\/clubeditcheck\s+([1-9]\d{0,14})$/i);
   if(status)return await check(chat,actor,status[1]);
   const edit=s.match(/^\/clubedit\s+([1-9]\d{0,14})(?:\s+([\s\S]+))?$/i);
   if(edit)return edit[2]?await prepare(chat,actor,edit[1],edit[2]):await open(chat,actor,edit[1]);
   return reply(false,'/clubhistory — история; /clubedit ID — текущий текст; /clubedit ID новый текст — предпросмотр; /clubeditcheck ID — статус.');
  }catch{return reply(false,'Не удалось обработать изменение. Проверьте состояние /clubeditcheck ID. Повторная публикация не выполняется.');}
 }
 async function callback(chat,actor,payload){
  if(!authorized(chat,actor)||!isCallback(payload))return reply(false,'Недостаточно прав или неверное подтверждение.');
  try{
   const [,action,value]=payload.split(':');
   if(action==='open')return await open(chat,actor,value);
   return action==='apply'?await apply(chat,actor,value):cancel(chat,actor,value);
  }catch{return reply(false,'Результат не подтверждён. Проверьте /clubeditcheck ID. Автоматический повтор отключён.');}
 }
 return {command,callback};
}
module.exports={createProvider,createPublishedEditor,isCommand,isCallback};
