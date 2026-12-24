'use strict';
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {openLedger}=require('./partner-deposit-ledger');
async function handle(message,command,send,database=require('./db')){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return false;
 const history=String(command).match(/^\/deposit\s+([1-9]\d{0,8})\s+history(?:\s+([1-9]\d{0,5}))?$/i);
 if(history){
  try{
   openLedger(database);
   const page=Number(history[2]||1);
   const rows=database.prepare('SELECT operation_id,role,account_id,amount_kopecks,actor_id,created_at FROM partner_deposit_entries WHERE point_id=? ORDER BY created_at DESC,operation_id DESC LIMIT 21 OFFSET ?').all(Number(history[1]),(page-1)*20);
   const lines=['История депозитов · точка '+history[1]+' · стр. '+page];
   for(const row of rows.slice(0,20))lines.push(row.created_at+' UTC · '+row.role+' #'+row.account_id+' · '+(row.amount_kopecks/100).toFixed(2)+' ₽ · '+row.operation_id);
   if(!rows.length)lines.push('Нет операций.');
   if(rows.length>20)lines.push('Далее: /deposit '+history[1]+' history '+(page+1));
   if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,lines.join('\n'));
  }catch{if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,'Не удалось получить историю.');}
  return true;
 }
 const mode=String(command).match(/^\/deposit\s+([1-9]\d{0,8})\s+(on|off)$/i);
 if(mode){
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return true;
  try{
   openLedger(database).setEnabled(Number(mode[1]),mode[2].toLowerCase()==='on');
   await send(identity.chatId,'Депозитный режим точки '+mode[1]+': '+(mode[2].toLowerCase()==='on'?'включён':'выключен')+'. Остатки сохранены.');
  }catch{await send(identity.chatId,'Не удалось изменить режим точки.');}
  return true;
 }
 const match=String(command).match(/^\/deposit(?:\s+([1-9]\d{0,8}))?$/i);
 if(!match)return false;
 const reply=async text=>{
  if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,text);
 };
 if(!match[1]){await reply('Депозиты: /deposit ID_точки — статус и остатки. /deposit ID_точки on или off — включить или выключить режим. /deposit ID_точки history — история операций.');return true;}
 try{
  const point=Number(match[1]);
  const row=database.prepare('SELECT id,name FROM points WHERE id=?').get(point);
  if(!row){await reply('Точка не найдена.');return true;}
  const ledger=openLedger(database);
  const rows=database.prepare('SELECT role,account_id,SUM(amount_kopecks) AS balance FROM partner_deposit_entries WHERE point_id=? GROUP BY role,account_id ORDER BY role,account_id LIMIT 51').all(point);
  const lines=['Депозиты · '+String(row.name).replace(/[\r\n]/g,' ').slice(0,100),'Режим: '+(ledger.enabled(point)?'включён':'выключен')];
  for(const item of rows.slice(0,50))lines.push((item.role==='partner'?'Грумер':'Владелец')+' #'+item.account_id+' — '+(item.balance/100).toLocaleString('ru-RU',{minimumFractionDigits:2})+' ₽');
  if(rows.length>50)lines.push('Показаны первые 50 счетов.');
  await reply(lines.join('\n'));
 }catch{await reply('Не удалось получить состояние депозитов.');}
 return true;
}
module.exports={handle};
