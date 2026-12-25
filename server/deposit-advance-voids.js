'use strict';
// Accounting correction only, not a transfer or a repayment. Preserve
// the original advance, reason, actor and exact request.
const {createHash}=require('node:crypto');
const {poolState}=require('./partner-deposit-ledger');
const fail=(message,statusCode=409)=>Object.assign(Error(message),{statusCode,publicMessage:true});
function advances(db,point){
 return db.prepare("SELECT e.operation_id,e.role,e.account_id,e.amount_kopecks,e.created_at,e.amount_kopecks+COALESCE((SELECT SUM(v.amount_kopecks) FROM partner_deposit_voids a JOIN partner_deposit_entries v ON v.operation_id=a.operation_id WHERE a.source_id=e.operation_id),0) remaining_kopecks FROM partner_deposit_entries e WHERE e.point_id=? AND e.operation_id LIKE 'advance:%' AND e.amount_kopecks>0 ORDER BY e.rowid DESC").all(point).filter(x=>x.remaining_kopecks>0);
}
function input(body){
 const {point,role,recipient,source_id,kopecks}=body;
 const reason=typeof body.reason==='string'?body.reason.trim():'';
 if(typeof point!=='string'||!point||point.length>160||!['partner','owner'].includes(role)||!Number.isSafeInteger(recipient)||recipient<=0||typeof source_id!=='string'||!source_id.startsWith('advance:')||source_id.length>128||!Number.isSafeInteger(kopecks)||kopecks<=0||kopecks>999999999||reason.length<3||reason.length>500||/[\x00-\x1f\x7f]/.test(reason))throw fail('Выберите исходный аванс, сумму и укажите причину (3–500 символов).',400);
 return {point,role,recipient,source_id,kopecks,reason};
}
function snapshot(db,ledger,b,admin){
 const balance=ledger.balance(b.point,b.role,b.recipient),pool=poolState(db,b.point,b.role,b.recipient);
 const source=db.prepare("SELECT e.*,e.amount_kopecks+COALESCE((SELECT SUM(v.amount_kopecks) FROM partner_deposit_voids a JOIN partner_deposit_entries v ON v.operation_id=a.operation_id WHERE a.source_id=e.operation_id),0) remaining_kopecks FROM partner_deposit_entries e WHERE e.operation_id=? AND e.point_id=? AND e.amount_kopecks>0").get(b.source_id,b.point);
 if(!source||!pool.members.some(m=>m.role===source.role&&m.id===source.account_id))throw fail('Аванс не относится к выбранному получателю.',404);
 if(source.remaining_kopecks<b.kopecks)throw fail('Сумма превышает неаннулированную часть исходного аванса.');
 if(balance<b.kopecks)throw fail('Сумма превышает остаток аванса. Если комиссия уже зачтена, сначала отключите автозачёт и отмените соответствующие зачёты в истории. Реальный возврат денег аннулировать здесь нельзя.');
 const token=createHash('sha256').update(JSON.stringify([b,admin,pool.revision,pool.link_id,pool.members,balance,source.remaining_kopecks])).digest('hex');
 return {token,source,balance_kopecks:balance,remaining_kopecks:balance-b.kopecks,source_remaining_kopecks:source.remaining_kopecks-b.kopecks};
}
function execute(db,ledger,body,admin){
 const b=input(body);
 if(body.action==='void_preview') {
  const {source,...result}=snapshot(db,ledger,b,admin);
  return {...result,amount_kopecks:b.kopecks};
 }
 if(body.action!=='void_commit'||body.confirmed!==true||typeof body.token!=='string'||! /^[a-f0-9]{64}$/.test(body.token))throw fail('Сначала получите расчёт и подтвердите исправление учётной ошибки.',400);
 db.exec('BEGIN IMMEDIATE');
 try{
  const operation='void:'+body.token;
  const old=db.prepare('SELECT v.request_json,v.admin_id,e.* FROM partner_deposit_voids v JOIN partner_deposit_entries e ON e.operation_id=v.operation_id WHERE v.operation_id=?').get(operation);
  if(old){
   if(old.admin_id!==admin||old.request_json!==JSON.stringify(b))throw fail('Операция не соответствует исходному исправлению.');
   db.exec('COMMIT');return {ok:true,already:true,operation_id:operation};
  }
  const q=snapshot(db,ledger,b,admin);
  if(q.token!==body.token)throw fail('Состав депозита изменился. Получите новый расчёт.');
  db.prepare('INSERT INTO partner_deposit_entries(operation_id,point_id,role,account_id,amount_kopecks,actor_id) VALUES(?,?,?,?,?,?)').run(operation,b.point,q.source.role,q.source.account_id,-b.kopecks,admin);
  db.prepare('INSERT INTO partner_deposit_voids(operation_id,source_id,reason,admin_id,request_json) VALUES(?,?,?,?,?)').run(operation,b.source_id,b.reason,admin,JSON.stringify(b));
  db.exec('COMMIT');return {ok:true,already:false,operation_id:operation,remaining_kopecks:q.remaining_kopecks};
 }catch(e){db.exec('ROLLBACK');throw e;}
}
module.exports={advances,execute};
