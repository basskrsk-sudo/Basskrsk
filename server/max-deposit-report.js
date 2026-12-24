'use strict';
const {maxOwnerIdentity,mayReadMaxOwnerReport}=require('./report-access');
const {openLedger,poolState}=require('./partner-deposit-ledger');
async function handle(message,command,send,database=require('./db')){
 const identity=maxOwnerIdentity(message,database);
 if(!identity)return false;
 const settlement=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+settle\s+(partner|owner)\s+([1-9]\d{0,8})(?:\s+([a-f0-9]{64})\s+confirmed)?$/i);
 if(settlement){
  const [,point,rawRole,rawId,confirmation]=settlement;
  const role=rawRole.toLowerCase(),id=Number(rawId);
  const reply=async t=>{if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,t);};
  try{
   const ledger=openLedger(database),balance=ledger.balance(point,role,id);
   const plan=require('./deposit-settlement-plan').preview(database,role,id,point);
   if(!confirmation){
    await reply('Зачёт депозита · '+point+' · '+role+' #'+id+'\nОстаток аванса: '+(balance/100).toFixed(2)+' ₽\nНачислено после возвратов: '+plan.pending_amount+' ₽\nК зачёту: '+plan.amount+' ₽ · заказов: '+plan.orders_count+'\nПосле зачёта останется к выплате: '+plan.remaining_due+' ₽'+(plan.token?'\nДля зачёта: /deposit '+point+' settle '+role+' '+id+' '+plan.token+' confirmed':'\nНет доступного зачёта по целым заказам.')+'\nНовый перевод денег не выполняется.');
   }else{
    if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return true;
    if(database!==require('./db'))throw new Error('Invalid settlement database');
    const api=require(role==='partner'?'./partner-payouts':'./owner-payouts');
    const settle=role==='partner'?api.settlePartnerDeposit:api.settleOwnerDeposit;
    const payout=settle(id,{id:Number(identity.adminId)},point,confirmation);
    await reply('Зачтено '+payout.amount+' ₽ · запись #'+payout.id+'. Остаток: '+(ledger.balance(point,role,id)/100).toFixed(2)+' ₽. Новый перевод не выполнялся.');
   }
  }catch{await reply('Не удалось подтвердить зачёт. Проверьте сумму, возвраты и историю перед повтором.');}
  return true;
 }
 // Record an advance already transferred outside MAX; never initiate a bank transfer.
 const advance=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+credit\s+(partner|owner)\s+([1-9]\d{0,8})\s+([1-9]\d{0,6})(?:[.,](\d{1,2}))?\s+([a-zA-Z0-9:_-]{1,80})\s+confirmed$/i);
 if(advance){
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return true;
  try{
   const point=advance[1],role=advance[2].toLowerCase(),recipient=Number(advance[3]);
   const kopecks=Number(advance[4])*100+Number((advance[5]||'').padEnd(2,'0'));
   const ledger=openLedger(database);
   const inserted=ledger.recordAdvance({operationId:'advance:'+advance[6],point,role,recipient,kopecks,actor:Number(identity.adminId)});
   await send(identity.chatId,(inserted?'Аванс зарегистрирован.':'Операция уже зарегистрирована.')+' Остаток: '+(ledger.balance(point,role,recipient)/100).toFixed(2)+' ₽. Перевод денег не выполнялся.');
  }catch{await send(identity.chatId,'Аванс не зарегистрирован или ответ не доставлен. Проверьте историю перед повтором; используйте тот же идентификатор перевода.');}
  return true;
 }
 const history=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+history(?:\s+([1-9]\d{0,5}))?$/i);
 if(history){
  try{
   openLedger(database);
   const page=Number(history[2]||1);
   const rows=database.prepare('SELECT operation_id,role,account_id,amount_kopecks,actor_id,created_at FROM partner_deposit_entries WHERE point_id=? ORDER BY created_at DESC,operation_id DESC LIMIT 21 OFFSET ?').all(history[1],(page-1)*20);
   const lines=['История депозитов · точка '+history[1]+' · стр. '+page];
   for(const row of rows.slice(0,20))lines.push(row.created_at+' UTC · '+row.role+' #'+row.account_id+' · '+(row.amount_kopecks/100).toFixed(2)+' ₽ · '+row.operation_id);
   if(!rows.length)lines.push('Нет операций.');
   if(rows.length>20)lines.push('Далее: /deposit '+history[1]+' history '+(page+1));
   if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,lines.join('\n'));
  }catch{if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,'Не удалось получить историю.');}
  return true;
 }
 const mode=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+(on|off)$/i);
 if(mode){
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return true;
  try{
   openLedger(database).setEnabled(mode[1],mode[2].toLowerCase()==='on');
   await send(identity.chatId,'Депозитный режим точки '+mode[1]+': '+(mode[2].toLowerCase()==='on'?'включён':'выключен')+'. Остатки сохранены.');
  }catch{await send(identity.chatId,'Не удалось изменить режим точки.');}
  return true;
 }
 const match=String(command).match(/^\/deposit(?:\s+([^\s]{1,160}))?$/i);
 if(!match)return false;
 const reply=async text=>{
  if(mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))await send(identity.chatId,text);
 };
 if(!match[1]){await reply('Депозиты: /deposit ID_точки — статус и остатки. /deposit ID_точки on или off — включить или выключить режим. /deposit ID_точки history — история операций. Для уже переведённого аванса: /deposit ID credit partner|owner ID_получателя сумма ID_перевода confirmed. Команда не переводит деньги. Для расчёта зачёта: /deposit ID settle partner|owner ID_получателя.');return true;}
 try{
  const point=match[1];
  const row=database.prepare('SELECT id,name FROM points WHERE id=?').get(point);
  if(!row){await reply('Точка не найдена.');return true;}
  const ledger=openLedger(database);
  const rows=database.prepare('SELECT role,account_id,SUM(amount_kopecks) AS balance FROM partner_deposit_entries WHERE point_id=? GROUP BY role,account_id ORDER BY role,account_id LIMIT 51').all(point);
  const lines=['Депозиты · '+String(row.name).replace(/[\r\n]/g,' ').slice(0,100),'Режим: '+(ledger.enabled(point)?'включён':'выключен')];
  const seen=new Set();for(const item of rows.slice(0,50)){const pool=poolState(database,point,item.role,item.account_id),key=pool.link_id?'link:'+pool.link_id:item.role+':'+item.account_id;if(seen.has(key))continue;seen.add(key);lines.push((pool.link_id?'Грумер + владелец':item.role==='partner'?'Грумер':'Владелец')+' #'+item.account_id+' — '+(pool.balance/100).toLocaleString('ru-RU',{minimumFractionDigits:2})+' ₽');}
  if(rows.length>50)lines.push('Показаны первые 50 счетов.');
  await reply(lines.join('\n'));
 }catch{await reply('Не удалось получить состояние депозитов.');}
 return true;
}
module.exports={handle};
