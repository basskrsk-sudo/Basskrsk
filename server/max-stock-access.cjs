'use strict';
// Shared fixed stock scope resolver. No database initialization, writes or app imports.
function normalizePhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

// Prefer a directly confirmed MAX administrator link; legacy verified
// task-assignee links remain supported. Never accept arbitrary chat IDs.
function resolveStockAccess(chatId,db) {
  const chat = String(chatId ?? '');
  if (!/^\d{1,20}$/.test(chat)) return null;

  const directlyLinkedAdmin = db.prepare(
    'SELECT id FROM admins WHERE active=1 AND max_chat_id=? LIMIT 1'
  ).get(chat);
  if (directlyLinkedAdmin) return { all: true, managerIds: [], pointIds: [] };

  const linkedAssignees = db.prepare(
    'SELECT phone FROM task_assignees WHERE active=1 AND max_chat_id=?'
  ).all(chat);
  const verifiedPhones = new Set(linkedAssignees.map(row => normalizePhone(row.phone)).filter(Boolean));

  const admin = db.prepare(
    "SELECT id,phone FROM admins WHERE active=1 AND max_phone IS NULL AND phone IS NOT NULL AND phone<>''"
  ).all().some(row => verifiedPhones.has(normalizePhone(row.phone)));
  if (admin) return { all: true, managerIds: [], pointIds: [] };

  const managerIds = db.prepare(
    'SELECT id,COALESCE(max_phone,phone) AS phone,max_chat_id FROM managers WHERE active=1'
  ).all().filter(row => String(row.max_chat_id ?? '') === chat ||
    (verifiedPhones.size > 0 && verifiedPhones.has(normalizePhone(row.phone))))
    .map(row => Number(row.id));

  const pointIds = new Set();
  for (const table of ['salon_owners', 'partners']) {
    const rows = db.prepare(
      'SELECT point_id FROM ' + table + ' WHERE active=1 AND max_chat_id=? AND point_id IS NOT NULL'
    ).all(chat);
    for (const row of rows) pointIds.add(String(row.point_id));
  }
  if (!managerIds.length && !pointIds.size) return null;
  return { all: false, managerIds, pointIds: [...pointIds] };
}

module.exports={normalizePhone,resolveStockAccess};
