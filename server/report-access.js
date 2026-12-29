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
function maxOwnerMessageIdentity(message){
  const recipient=message?.recipient,sender=message?.sender;
  if(recipient?.chat_type!=='dialog'||!sender||sender.is_bot===true)return null;
  const chatId=maxOwnerId(recipient.chat_id),userId=maxOwnerId(sender.user_id);
  return chatId&&userId?{chatId,userId}:null;
}
function maxOwnerIdentity(message,database=require('./db')){
  const identity=maxOwnerMessageIdentity(message);
  if(!identity)return null;
  const adminId=linkedMaxSuperAdmin(identity.chatId,database);
  return adminId?{...identity,adminId}:null;
}
function mayReadMaxOwnerReport(chatId,userId,identity,database=require('./db')){
  return !!identity&&maxOwnerId(chatId)===identity.chatId&&maxOwnerId(userId)===identity.userId&&
    linkedMaxSuperAdmin(chatId,database)===identity.adminId;
}
// Read-only commands can verify current committed permissions without
// blocking the main Node event loop on /data. Do not use this helper as a
// substitute for the synchronous guards surrounding existing mutations.
function createMaxOwnerReadAccess(read){
  async function current(chatId){
    try{return maxOwnerId(await read(chatId));}catch{return null;}
  }
  return {
    async identify(message){
      const ids=maxOwnerMessageIdentity(message);
      if(!ids)return null;
      const adminId=await current(ids.chatId);
      return adminId?{...ids,adminId}:null;
    },
    async recheck(message,identity){
      const ids=maxOwnerMessageIdentity(message);
      if(!ids||!identity||ids.chatId!==identity.chatId||ids.userId!==identity.userId||
         !maxOwnerId(identity.adminId))return false;
      return await current(ids.chatId)===identity.adminId;
    },
  };
}
const liveReadAccess=createMaxOwnerReadAccess(chatId=>
  require('./report-access-reader.cjs').readMaxOwnerAdmin(
    require('node:path').resolve(require('./db').DB_PATH),chatId));
function maxOwnerReadAccess(database){
  // Explicit injected databases are retained for existing in-memory tests
  // and embedders. The live MAX handlers do not pass a database here.
  return database===undefined?liveReadAccess:
    createMaxOwnerReadAccess(chatId=>linkedMaxSuperAdmin(chatId,database));
}
function assigneeByTelegram(chatId){
  if(!chatId)return null;
  return require('./db').prepare(
    'SELECT id,full_name,telegram_chat_id,max_chat_id FROM task_assignees '+
    'WHERE active=1 AND telegram_chat_id=? LIMIT 1'
  ).get(String(chatId));
}

module.exports={adminCanReadSales,mayReadOwnerReport,maxOwnerId,linkedMaxSuperAdmin,maxOwnerIdentity,mayReadMaxOwnerReport,createMaxOwnerReadAccess,maxOwnerReadAccess,assigneeByTelegram};
