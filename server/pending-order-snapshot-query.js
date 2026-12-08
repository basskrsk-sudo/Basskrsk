'use strict';
// Pure SQL: the worker never imports db.js or runs migrations.
const ACTIVE_RESERVATION_DEADLINE_SQL = "SELECT MIN(reservation_expires_at) AS expiry FROM orders " +
  "WHERE reservation_status='active' AND status='pending' " +
  "AND reservation_expires_at IS NOT NULL";
const PENDING_ALERT_ROWS_SQL = "SELECT o.id, o.point_id, o.created_at, ml.order_id AS manager_logged, " +
    "al.target_chat_id AS admin_chat_id, al.status AS admin_status, " +
    "al.created_at AS admin_created_at, " +
    "al.created_at<=datetime('now','-30 seconds') AS admin_retry_due " +
    "FROM orders o " +
    "LEFT JOIN unpaid_order_alert_log ml " +
    "ON ml.order_id=o.id AND ml.alert_type='pending' " +
    "LEFT JOIN unpaid_order_admin_alert_log al " +
    "ON al.order_id=o.id AND al.alert_type='pending' " +
    "WHERE o.status='pending' AND o.reservation_status='active' " +
    "AND o.created_at>=datetime('now','-30 minutes') ORDER BY o.id";
module.exports={ACTIVE_RESERVATION_DEADLINE_SQL,PENDING_ALERT_ROWS_SQL};
