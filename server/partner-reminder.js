'use strict';
// Reuse the Telegram login long-poll loop and the existing SQLite settings table.
// No timer, polling query, report computation, new token or group broadcast.
const DAY=86400000, MSK=3*3600000, NINE=9*3600000;
const KEY='partner_reminder_last_attempt_msk';
const MESSAGE=[
  '🔔 ХвостМаркет — пора подвести итоги завершившегося отчётного дня и подготовить рассылку партнёрам.',
  '/partner10 — запросить статистику за последние 240 часов до момента запроса (после подтверждения).',
  'Добавьте новости, новинки и планы. /clubpost — подготовить публикацию.',
  'Расчёты и отправка партнёрам автоматически не выполняются.'
].join('\n');
const privateId=value=>/^[1-9]\d{0,19}$/.test(String(value||''))?String(value):null;
function windowFor(ms){
  const local=new Date(ms+MSK);
  const midnight=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate())-MSK;
  const previous=new Date(midnight+MSK-DAY);
  const day=previous.getUTCDate(),month=previous.getUTCMonth();
  const due=day===10||day===20||day===30||
    (month===1&&day===new Date(Date.UTC(previous.getUTCFullYear(),2,0)).getUTCDate());
  const cutoff=previous.toISOString().slice(0,10);
  return {cutoff,due,at:midnight+NINE,end:midnight+DAY};
}
function claim(database,cutoff){
  // Reserve BEFORE contacting Telegram. An ambiguous timeout or crash after
  // sending must never produce a second reminder after a restart/deploy.
  return database.prepare(`INSERT INTO site_settings(key,value,updated_at)
    VALUES(?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET
    value=excluded.value,updated_at=excluded.updated_at
    WHERE site_settings.value<excluded.value`).run(KEY,cutoff).changes===1;
}
function createPartnerReminderTick({database,recipient,send,now=Date.now,logger=console}){
  let nextCheckAt=0,busy=false;
  return async function tick(){
    const ms=now();
    if(busy||ms<nextCheckAt)return {status:'idle'};
    const w=windowFor(ms);
    nextCheckAt=w.due&&ms<w.at?w.at:w.end;
    if(!w.due||ms<w.at)return {status:'idle'};
    busy=true;
    let claimed=false;
    try{
      const chat=privateId(recipient());
      if(!chat){logger.warn('[partner-reminder] no private club moderator');return {status:'no_recipient'};}
      claimed=claim(database,w.cutoff);
      if(!claimed)return {status:'already_attempted'};
      const delivered=await send(chat,MESSAGE+'\nОтчётный день: '+w.cutoff+'.');
      if(delivered===true){logger.log('[partner-reminder] sent '+w.cutoff);return {status:'sent'};}
      logger.warn('[partner-reminder] delivery unconfirmed; not retried');
      return {status:'unconfirmed'};
    }catch(_){
      if(!claimed)nextCheckAt=Math.min(w.end,ms+15*60*1000);
      logger.warn('[partner-reminder] '+(claimed?'delivery unconfirmed; not retried':'pre-send error; retry later'));
      return {status:'failed'};
    }finally{busy=false;}
  };
}
async function testPrivateReminder({chatId,senderId,chatType,recipient,send}){
  const id=privateId(chatId);
  if(chatType!=='private'||!id||id!==String(senderId)||id!==privateId(recipient()))
    return {status:'forbidden'};
  try{
    const ok=await send(id,'🧪 Тест личного напоминания. Рассылка не запускается.\n'+MESSAGE);
    return {status:ok===true?'sent':'unconfirmed'};
  }catch(_){return {status:'unconfirmed'};}
}
module.exports={KEY,MESSAGE,windowFor,claim,createPartnerReminderTick,testPrivateReminder};
