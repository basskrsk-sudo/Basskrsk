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

function assigneeByTelegram(chatId){
  if(!chatId)return null;
  return require('./db').prepare(
    'SELECT id,full_name,telegram_chat_id,max_chat_id FROM task_assignees '+
    'WHERE active=1 AND telegram_chat_id=? LIMIT 1'
  ).get(String(chatId));
}

module.exports={adminCanReadSales,mayReadOwnerReport,assigneeByTelegram};
