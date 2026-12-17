'use strict';
// Preserve schema initialization on bot startup, but do not parse feature
// handlers just to migrate their persisted drafts. Initialize each SQLite
// connection once; failed migration is never recorded as completed.
const mapsReady=new WeakSet(),editsReady=new WeakSet(),stockReady=new WeakSet();
function ensureMapDraftSchema(database) {
  if(mapsReady.has(database))return;
  database.exec("CREATE TABLE IF NOT EXISTS dgis_bot_pending ("+
    "channel TEXT NOT NULL,chat_id TEXT NOT NULL,stage TEXT NOT NULL,"+
    "url TEXT,firm_id TEXT,city_alias TEXT,category TEXT,"+
    "name TEXT,phone TEXT,address TEXT,nonce TEXT,"+
    "created_at TEXT NOT NULL DEFAULT (datetime('now')),"+
    "PRIMARY KEY(channel,chat_id))");
  // Existing installations may have the old link-only schema.
  const existing = new Set(database.prepare("PRAGMA table_info('dgis_bot_pending')")
    .all().map(row => row.name));
  for (const column of ['name','phone','address','nonce']) {
    if (!existing.has(column)) {
      database.exec('ALTER TABLE dgis_bot_pending ADD COLUMN '+column+' TEXT');
    }
  }
  mapsReady.add(database);
}
function ensureEditDraftSchema(database){
  if(editsReady.has(database))return;
database.exec(
  'CREATE TABLE IF NOT EXISTS telegram_message_edit_drafts (' +
    'editor_chat_id TEXT PRIMARY KEY,' +
    'target_chat_id TEXT NOT NULL,' +
    'target_message_id INTEGER NOT NULL,' +
    "target_kind TEXT NOT NULL CHECK(target_kind IN ('text','caption'))," +
    'created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP' +
  ');'
);
  editsReady.add(database);
}
function ensureStockApprovalSchema(database){
  if(stockReady.has(database))return;
database.exec(
  'CREATE TABLE IF NOT EXISTS max_point_stock_approvals (' +
  'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
  'chat_id TEXT NOT NULL,' +
  'selection TEXT NOT NULL,' +
  "status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','cancelled','failed'))," +
  "created_at TEXT NOT NULL DEFAULT (datetime('now'))," +
  "expires_at TEXT NOT NULL DEFAULT (datetime('now','+20 minutes'))" +
  ')'
);
database.exec('CREATE INDEX IF NOT EXISTS idx_max_point_stock_approval_chat ON max_point_stock_approvals(chat_id,status,id)');
  stockReady.add(database);
}
module.exports={ensureMapDraftSchema,ensureEditDraftSchema,ensureStockApprovalSchema};
