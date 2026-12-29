'use strict';
const {maxOwnerIdentity,mayReadMaxOwnerReport,maxOwnerReadAccess}=require('./report-access');
const {openLedger,poolState}=require('./partner-deposit-ledger');
const HELP='Депозиты: /deposit ID_точки — статус и остатки. /deposit ID_точки on или off — включить или выключить режим. /deposit ID_точки history — история операций. Для уже переведённого аванса: /deposit ID credit partner|owner ID_получателя сумма ID_перевода confirmed. Команда не переводит деньги. Для расчёта зачёта: /deposit ID settle partner|owner ID_получателя.';
function parseRead(command){
 const history=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+history(?:\s+([1-9]\d{0,5}))?$/i);
 if(history)return {kind:'history',point:history[1],page:Number(history[2]||1)};
 const match=String(command).match(/^\/deposit(?:\s+([^\s]{1,160}))?$/i);
 return match?(match[1]?{kind:'status',point:match[1],page:1}:{kind:'help'}):null;
}
function validRead(query){
 return !!query&&['status','history'].includes(query.kind)&&typeof query.point==='string'&&
  /^[^\s\x00-\x1f\x7f]{1,160}$/u.test(query.point)&&Number.isSafeInteger(query.page)&&
  query.page>=1&&query.page<=999999&&(query.kind!=='status'||query.page===1);
}
function formatRead(database,query){
 if(!validRead(query))throw Error('Invalid deposit read');
 const {point,page,kind}=query;
 const row=kind==='status'?database.prepare('SELECT id,name FROM points WHERE id=?').get(point):null;
 if(kind==='status'&&!row)return 'Точка не найдена.';
 // Never initialize the ledger or hide a missing/incomplete schema on a
 // read-only request. The existing financial writers own initialization.
 const tables=new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('partner_deposit_points','partner_deposit_entries','partner_deposit_links')").all().map(r=>r.name));
 if(!tables.size)return 'Реестр депозитов ещё не инициализирован. Остатки не рассчитаны; данные не изменены.';
 if(kind==='history'){
  if(!tables.has('partner_deposit_entries'))throw Error('Incomplete deposit ledger');
  const rows=database.prepare('SELECT operation_id,role,account_id,amount_kopecks,actor_id,created_at FROM partner_deposit_entries WHERE point_id=? ORDER BY created_at DESC,operation_id DESC LIMIT 21 OFFSET ?').all(point,(page-1)*20);
  const lines=['История депозитов · точка '+point+' · стр. '+page];
  for(const entry of rows.slice(0,20))lines.push(entry.created_at+' UTC · '+entry.role+' #'+entry.account_id+' · '+(entry.amount_kopecks/100).toFixed(2)+' ₽ · '+entry.operation_id);
  if(!rows.length)lines.push('Нет операций.');
  if(rows.length>20)lines.push('Далее: /deposit '+point+' history '+(page+1));
  return lines.join('\n');
 }
 if(tables.size!==3)throw Error('Incomplete deposit ledger');
 const enabled=database.prepare('SELECT enabled FROM partner_deposit_points WHERE point_id=?').get(point)?.enabled===1;
 const rows=database.prepare('SELECT role,account_id,SUM(amount_kopecks) AS balance FROM partner_deposit_entries WHERE point_id=? GROUP BY role,account_id ORDER BY role,account_id LIMIT 51').all(point);
 const lines=['Депозиты · '+String(row.name).replace(/[\r\n]/g,' ').slice(0,100),'Режим: '+(enabled?'включён':'выключен')];
 const seen=new Set();for(const item of rows.slice(0,50)){const pool=poolState(database,point,item.role,item.account_id),key=pool.link_id?'link:'+pool.link_id:item.role+':'+item.account_id;if(seen.has(key))continue;seen.add(key);lines.push((pool.link_id?'Грумер + владелец':item.role==='partner'?'Грумер':'Владелец')+' #'+item.account_id+' — '+(pool.balance/100).toLocaleString('ru-RU',{minimumFractionDigits:2})+' ₽');}
 if(rows.length>50)lines.push('Показаны первые 50 счетов.');
 return lines.join('\n');
}
function splitReadText(text){
 if(typeof text!=='string'||!text.length||text.length>8192)throw Error('Invalid deposit report');
 const parts=[];let current='';
 for(const line of text.split('\n')){
  if(line.length>2800)throw Error('Invalid report line');
  if(current&&current.length+line.length+1>2800){parts.push(current);current='';}
  current+=(current?'\n':'')+line;
 }
 if(current)parts.push(current);
 return parts;
}
async function handleRead(message,query,send,database,options){
 const access=options.readAccess||maxOwnerReadAccess(database);
 const identity=await access.identify(message);if(!identity)return false;
 const reply=async text=>{
  for(const part of splitReadText(text)){
   if(!await access.recheck(message,identity))return;
   await send(identity.chatId,part);
  }
 };
 if(query.kind==='help'){await reply(HELP);return true;}
 const allow=options.allow||(()=>database!==undefined||require('./site-health').canInspectPersistentStorage());
 let text;
 try{
  if(!validRead(query))text='Некорректный запрос депозитов.';
  else if(!allow())text='Просмотр депозитов пока недоступен: защитный допуск SQLite /data закрыт. Проверьте /diskplan status. Новых замеров не запускали.';
  else{
   const read=options.read||(database!==undefined?async q=>({status:'ok',text:formatRead(database,q)}):
    q=>require('./max-payout-reader.cjs').readMaxDepositPage(require('node:path').resolve(require('./db').DB_PATH),q));
   const result=await read(query);
   if(result?.status==='ok'){splitReadText(result.text);text=result.text;}
   else if(result?.status==='busy')text='Другой финансовый отчёт ещё выполняется. Повторный запуск не нужен.';
   else if(result?.status==='timeout')text='Хранилище отвечает слишком долго. Остатки не рассчитаны. Повторите позже.';
   else text=query.kind==='history'?'Не удалось получить историю.':'Не удалось получить состояние депозитов.';
  }
 }catch{text=query.kind==='history'?'Не удалось получить историю.':'Не удалось получить состояние депозитов.';}
 await reply(text);
 return true;
}
async function handle(message,command,send,database,options={}){
 const query=parseRead(command);
 if(query)return handleRead(message,query,send,database,options);
 // Keep the existing synchronous authority and financial mutation path.
 database=database===undefined?require('./db'):database;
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
 const mode=String(command).match(/^\/deposit\s+([^\s]{1,160})\s+(on|off)$/i);
 if(mode){
  if(!mayReadMaxOwnerReport(identity.chatId,identity.userId,identity,database))return true;
  try{
   openLedger(database).setEnabled(mode[1],mode[2].toLowerCase()==='on');
   await send(identity.chatId,'Депозитный режим точки '+mode[1]+': '+(mode[2].toLowerCase()==='on'?'включён':'выключен')+'. Остатки сохранены.');
  }catch{await send(identity.chatId,'Не удалось изменить режим точки.');}
  return true;
 }
 return false;
}
module.exports={handle,parseRead,validRead,formatRead};
