'use strict';
// Background read-only candidate scan. Do not import ./db: it would run all
// startup migrations and potentially create extra writes on the slow volume.
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { PENDING_ALERT_ROWS_SQL } = require('./pending-order-snapshot-query');
let database;
try {
  if (!workerData || typeof workerData.source !== 'string' || !workerData.source)
    throw new Error('Missing database source');
  database = new DatabaseSync(workerData.source, { readOnly: true });
  database.exec('PRAGMA busy_timeout = 3000');
  const rows = database.prepare(PENDING_ALERT_ROWS_SQL).all();
  database.close();
  database = null;
  parentPort.postMessage({ ok: true, rows });
} catch (error) {
  try { database?.close(); } catch (_) {}
  // Do not leak SQL, filenames, personal information or payment details.
  parentPort.postMessage({ ok: false, code: error?.code || 'SQLITE_READ_ERROR' });
}
