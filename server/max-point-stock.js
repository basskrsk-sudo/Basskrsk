'use strict';
// Approval state remains in the existing writable database.
// Report projections are shared with the read-only worker.
const db=require('./db');
const {normalizePhone,resolveStockAccess}=require('./max-stock-access.cjs');
const {PAGE_SIZE,safe,formatSummary,formatDetail,stockSummary:readSummary,stockDetail:readDetail}=require('./max-stock-report-read.cjs');
function resolveMaxStockAccess(chatId){return resolveStockAccess(chatId,db);}
function stockSummary(access,page=1,now=new Date()){return readSummary(db,access,page,now);}
function stockDetail(access,pointId,now=new Date()){return readDetail(db,access,pointId,now);}

require('./bot-draft-schema').ensureStockApprovalSchema(db);

function parseStockCommand(input) {
  const command = String(input || '').trim();
  const match = command.match(/^\/stock(?:\s+(.+))?$/i);
  if (!match) return null;
  const argument = String(match[1] || '').trim();
  if (!argument) return {kind:'summary',page:1};
  if (/^\d{1,5}$/.test(argument)) {
    const page = Number(argument);
    if (page < 1 || page > 10000) return {error:'Страница должна быть от 1 до 10000.'};
    return {kind:'summary',page};
  }
  if (!/^[a-zа-яё0-9_-]{1,80}$/i.test(argument)) {
    return {error:'Используйте /stock, /stock 2 или /stock код_точки из списка.'};
  }
  return {kind:'detail',pointId:argument};
}

function requestStockApproval(chatId,selection) {
  const id = String(chatId || '');
  if (!resolveMaxStockAccess(id))
    return {ok:false,message:'🔒 Отчёт доступен только сотрудникам с подтверждённым MAX-аккаунтом. Подключите MAX в личном кабинете или попросите администратора привязать вас в разделе «Поручения».'};
  if (!selection || !['summary','detail'].includes(selection.kind))
    return {ok:false,message:'Неизвестный запрос. Используйте /stock.'};
  const parsed = parseStockCommand(selection.kind==='summary' ?
    '/stock ' + Number(selection.page) : '/stock ' + selection.pointId);
  if (!parsed || parsed.error) return {ok:false,message:parsed?.error || 'Некорректный запрос.'};
  // A new request supersedes any older unconfirmed stock request for this chat.
  db.prepare(
    "UPDATE max_point_stock_approvals SET status='cancelled' WHERE chat_id=? AND status='pending'"
  ).run(id);
  const serialized = JSON.stringify(parsed);
  const requestId = Number(db.prepare(
    'INSERT INTO max_point_stock_approvals(chat_id,selection) VALUES(?,?)'
  ).run(id,serialized).lastInsertRowid);
  const subject = parsed.kind==='detail' ?
    'Подробные остатки точки ' + safe(parsed.pointId,80) :
    'Остатки по точкам · страница ' + parsed.page;
  return {ok:true,id:requestId,message:
    '📦 ХвостМаркет · остатки\n' + subject +
    '\n\nСформировать отчёт по текущим остаткам? Подтверждение действительно 20 минут.',
    attachments:[{type:'inline_keyboard',payload:{buttons:[[
      {type:'callback',text:'✅ Показать остатки',payload:'stk:yes:'+requestId},
      {type:'callback',text:'❌ Отмена',payload:'stk:no:'+requestId}
    ]]}}]};
}
function decideStockApproval(chatId,action,rawId) {
  const id = String(chatId || ''), requestId = Number(rawId);
  if (!['yes','no'].includes(action) || !Number.isSafeInteger(requestId) || requestId<=0)
    return {ok:false,message:'Некорректное подтверждение.'};
  const record=db.prepare('SELECT * FROM max_point_stock_approvals WHERE id=?').get(requestId);
  if (!record || record.chat_id!==id || !resolveMaxStockAccess(id))
    return {ok:false,message:'Запрос недоступен. Проверьте привязку MAX-аккаунта.'};
  const status=action==='yes'?'running':'cancelled';
  const updated=db.prepare(
    "UPDATE max_point_stock_approvals SET status=? "+
    "WHERE id=? AND chat_id=? AND status='pending' AND expires_at>datetime('now')"
  ).run(status,requestId,id);
  if (!updated.changes)
    return {ok:false,message:'Запрос уже обработан или истёк. Отправьте /stock ещё раз.'};
  if (action==='no') return {ok:true,cancelled:true,message:'Отчёт отменён. Остатки не загружались.'};
  return {ok:true,id:requestId,selection:JSON.parse(record.selection),
    message:'Формирование согласовано.'};
}
function finishStockApproval(requestId,success) {
  db.prepare("UPDATE max_point_stock_approvals SET status=? WHERE id=? AND status='running'")
    .run(success?'done':'failed',requestId);
}

module.exports = {
  PAGE_SIZE, normalizePhone, resolveMaxStockAccess,
  stockSummary, stockDetail, formatSummary, formatDetail,
  parseStockCommand, requestStockApproval, decideStockApproval, finishStockApproval,
};
