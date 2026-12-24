'use strict';
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {openLedger}=require('./partner-deposit-ledger');
async function handle(message,command,send,database=require('./db')){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return false;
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
 if(!match[1]){await reply('Депозиты: /deposit ID_точки — статус и остатки. /deposit ID_точки on или off — включить или выключить режим.');return true;}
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
