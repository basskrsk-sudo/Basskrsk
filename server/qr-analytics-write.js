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
  let order;
  const results=[],pending=new Map();
  const keyOf=(visitId,pointId,productId,eventType)=>JSON.stringify([visitId,pointId,productId,eventType]);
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
    // Validate even repeated events and retain first-event attribution.
    // Exclude duplicates before INSERT so they do not advance AUTOINCREMENT.
    const key=keyOf(visitId,pointId,productId,eventType);
    if(row.duplicate||pending.has(key)){results.push('duplicate');continue;}
    pending.set(key,{index:results.length,values:[pointId,productId,eventType,visitId,orderCode]});
    results.push('duplicate'); // replaced only after a confirmed INSERT
  }
  if(pending.size===1){
    const entry=pending.values().next().value;
    const saved=db.prepare(
      'INSERT OR IGNORE INTO qr_funnel_events (point_id,product_id,event_type,visit_id,order_code) VALUES (?,?,?,?,?)'
    ).run(...entry.values);
    if(Number(saved.changes)>0)results[entry.index]='inserted';
  }else if(pending.size>1){
    // One bounded atomic SQL statement, no BEGIN around validation or
    // other work. Recheck dedup inside the statement under SQLite's lock.
    // At most eight rows, one commit instead of up to eight commits.
    const entries=[...pending.values()];
    const slots=entries.map(()=>'(?,?,?,?,?)').join(',');
    const saved=db.prepare(
      'WITH incoming(point_id,product_id,event_type,visit_id,order_code) AS (VALUES '+slots+') '+
      'INSERT OR IGNORE INTO qr_funnel_events (point_id,product_id,event_type,visit_id,order_code) '+
      'SELECT i.point_id,i.product_id,i.event_type,i.visit_id,i.order_code FROM incoming i '+
      'WHERE NOT EXISTS(SELECT 1 FROM qr_funnel_events e WHERE e.visit_id=i.visit_id '+
      'AND e.point_id=i.point_id AND e.product_id=i.product_id AND e.event_type=i.event_type) '+
      'RETURNING visit_id,point_id,product_id,event_type'
    ).all(...entries.flatMap(entry=>entry.values));
    for(const row of saved){
      const entry=pending.get(keyOf(row.visit_id,row.point_id,row.product_id,row.event_type));
      if(entry)results[entry.index]='inserted';
    }
  }
  return results;
}
function writeSampleScans(db,events){
  if(!Array.isArray(events)||events.length<1||events.length>8)
    throw Error('INVALID_SAMPLE_BATCH');
  const lookup=db.prepare('SELECT id, city_id FROM points WHERE id = ? AND active = 1 AND COALESCE(is_hub, 0) = 0');
  const results=[],ids=[];
  for(const {pointId} of events){
    const point=lookup.get(pointId);
    if(!point){results.push(null);continue;}
    // Unlike a funnel event, each scan is counted separately.
    ids.push(point.id);
    results.push({id:point.id,city_id:point.city_id??null});
  }
  if(ids.length){
    // Preserve every scan, but pay for a single atomic write/commit.
    const slots=ids.map(()=>'(?)').join(',');
    db.prepare('INSERT INTO sample_qr_scans (point_id) VALUES '+slots).run(...ids);
  }
  return results;
}
module.exports={writeQrEvents,writeSampleScans};
