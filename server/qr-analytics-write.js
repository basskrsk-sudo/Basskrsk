'use strict';

// Worker-only QR funnel statements. Business orders, stock, payments and
// commission ledgers are never modified here. All previous eligibility and
// order attribution checks remain in place, including on duplicate events.
function writeQrEvents(db,events){
  if(!Array.isArray(events)||events.length<1||events.length>8)
    throw Error('INVALID_QR_BATCH');
  const existing=db.prepare(
    'SELECT EXISTS(SELECT 1 FROM points WHERE id=? AND active=1) '+
    'AND EXISTS(SELECT 1 FROM products WHERE id=? AND active=1) AS available, '+
    'EXISTS(SELECT 1 FROM qr_funnel_events WHERE visit_id=? AND point_id=? '+
    'AND product_id=? AND event_type=?) AS duplicate');
  let order,insert;
  const results=[];
  for(const {pointId,productId,eventType,visitId,orderCode} of events){
    const row=existing.get(pointId,productId,visitId,pointId,productId,eventType);
    if(!row.available){results.push('unavailable');continue;}
    if(eventType==='payment_created'){
      if(!orderCode){results.push('order_required');continue;}
      order ||= db.prepare(
        'SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id=o.id '+
        'JOIN product_variants v ON v.id=oi.variant_id '+
        'WHERE o.order_code=? AND o.point_id=? AND v.product_id=? LIMIT 1');
      if(!order.get(orderCode,pointId,productId)){results.push('order_missing');continue;}
    }
    // Read before insert: duplicates must not advance AUTOINCREMENT.
    // No batch-wide write transaction: keep individual write locks short.
    // The unique index is the final guard against concurrent retries.
    if(row.duplicate){results.push('duplicate');continue;}
    insert ||= db.prepare(
      'INSERT OR IGNORE INTO qr_funnel_events (point_id,product_id,event_type,visit_id,order_code) VALUES (?,?,?,?,?)');
    const saved=insert.run(pointId,productId,eventType,visitId,orderCode);
    results.push(Number(saved.changes)>0?'inserted':'duplicate');
  }
  return results;
}
function writeSampleScans(db,events){
  if(!Array.isArray(events)||events.length<1||events.length>8)
    throw Error('INVALID_SAMPLE_BATCH');
  const lookup=db.prepare('SELECT id, city_id FROM points WHERE id = ? AND active = 1 AND COALESCE(is_hub, 0) = 0');
  let insert;
  const results=[];
  for(const {pointId} of events){
    const point=lookup.get(pointId);
    if(!point){results.push(null);continue;}
    insert ||= db.prepare('INSERT INTO sample_qr_scans (point_id) VALUES (?)');
    // Unlike a funnel event, each scan is counted separately.
    insert.run(point.id);
    results.push({id:point.id,city_id:point.city_id??null});
  }
  return results;
}
module.exports={writeQrEvents,writeSampleScans};
