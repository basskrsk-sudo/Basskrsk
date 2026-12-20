'use strict';
// Menu and approval access checks must not load report builders or renderers.
// Resolve the database only when called (monthly read workers stay isolated).
function adminCanReadSales(chatId) {
  const id = String(chatId || '');
  if (!/^\d+$/.test(id)) return false;
  const admin = require('./db').prepare('SELECT id FROM admins WHERE active=1 AND telegram_chat_id=? LIMIT 1').get(id);
  if (admin) return true;
  // The existing internal notification chat may be the owner's private chat.
  return !!(process.env.TG_CHAT_ID && id === String(process.env.TG_CHAT_ID));
}

function mayReadOwnerReport(chatId,senderId) {
  const chat=String(chatId||''),sender=String(senderId||'');
  if(!/^[1-9]\d{0,19}$/.test(chat)||chat!==sender)return false;
  return !!require('./db').prepare(
    "SELECT id FROM admins WHERE active=1 AND role='super' AND CAST(telegram_chat_id AS TEXT)=? LIMIT 1"
  ).get(chat);
}

// The existing verified MAX login links the personal dialog to admins.max_chat_id.
// Never infer that a MAX chat ID equals its user ID.
function maxOwnerId(value){
  if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
  if(typeof value!=='string'&&typeof value!=='number')return null;
  const id=String(value);
  return /^[1-9]\d{0,19}$/.test(id)?id:null;
}
function linkedMaxSuperAdmin(chatId,database=require('./db')){
  const id=maxOwnerId(chatId);
  if(!id)return null;
  const rows=database.prepare(
    "SELECT id,role FROM admins WHERE active=1 AND CAST(max_chat_id AS TEXT)=? LIMIT 2"
  ).all(id);
  return rows.length===1&&rows[0].role==='super'?String(rows[0].id):null;
}
function maxOwnerIdentity(message,database=require('./db')){
  const recipient=message?.recipient,sender=message?.sender;
  if(recipient?.chat_type!=='dialog'||!sender||sender.is_bot===true)return null;
  const chatId=maxOwnerId(recipient.chat_id),userId=maxOwnerId(sender.user_id);
  if(!chatId||!userId)return null;
  const adminId=linkedMaxSuperAdmin(chatId,database);
  return adminId?{chatId,userId,adminId}:null;
}
function mayReadMaxOwnerReport(chatId,userId,identity,database=require('./db')){
  return !!identity&&maxOwnerId(chatId)===identity.chatId&&maxOwnerId(userId)===identity.userId&&
    linkedMaxSuperAdmin(chatId,database)===identity.adminId;
}
function assigneeByTelegram(chatId){
  if(!chatId)return null;
  return require('./db').prepare(
    'SELECT id,full_name,telegram_chat_id,max_chat_id FROM task_assignees '+
    'WHERE active=1 AND telegram_chat_id=? LIMIT 1'
  ).get(String(chatId));
}

module.exports={adminCanReadSales,mayReadOwnerReport,linkedMaxSuperAdmin,maxOwnerIdentity,mayReadMaxOwnerReport,assigneeByTelegram};
