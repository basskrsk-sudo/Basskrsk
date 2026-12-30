'use strict';

// Live, read-only stock on retail shelves (stock), not central warehouses
// (warehouse_stock). A separate lightweight query runs only on an approved
// request from an account linked to this MAX chat.
const {createHash}=require('node:crypto');

const PAGE_SIZE = 8;
const MAX_VARIANTS = 120;
const MAX_MESSAGE = 2700;
const ZONE = 'Asia/Krasnoyarsk';

const {resolveStockAccess}=require('./max-stock-access.cjs');
function safe(value, maxLength = 110) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, maxLength);
}
function when(now) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: ZONE, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
}

function scope(access) {
  if (!access) throw Object.assign(new Error('Требуется привязанный MAX-аккаунт сотрудника.'),{code:'FORBIDDEN'});
  if (access.all) return { predicate: '', args: [] };
  const predicates = [], args = [];
  if (access.managerIds.length) {
    predicates.push('p.manager_id IN (' + access.managerIds.map(() => '?').join(',') + ')');
    args.push(...access.managerIds);
  }
  if (access.pointIds.length) {
    predicates.push('p.id IN (' + access.pointIds.map(() => '?').join(',') + ')');
    args.push(...access.pointIds);
  }
  return {
    predicate: ' AND (' + (predicates.length ? predicates.join(' OR ') : '0') + ')',
    args,
  };
}
function stockSummary(db, access, requestedPage = 1, now = new Date()) {
  const page = Number(requestedPage);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000)
    throw Object.assign(new Error('Номер страницы должен быть положительным целым числом.'),{code:'BAD_PAGE'});
  const filter = scope(access);
  const total = db.prepare(
    'SELECT COUNT(*) AS count FROM points p WHERE p.active=1' + filter.predicate
  ).get(...filter.args).count;
  const rows = db.prepare(
    'SELECT p.id,p.name,p.addr,p.icon,' +
      'COALESCE(SUM(s.qty),0) AS total_qty,' +
      'COALESCE(SUM(CASE WHEN s.qty>0 THEN 1 ELSE 0 END),0) AS in_stock_positions,' +
      'COALESCE(SUM(CASE WHEN s.qty<0 THEN 1 ELSE 0 END),0) AS negative_positions ' +
    'FROM points p LEFT JOIN stock s ON s.point_id=p.id ' +
    'WHERE p.active=1' + filter.predicate + ' ' +
    'GROUP BY p.id ORDER BY p.name COLLATE NOCASE,p.id LIMIT ? OFFSET ?'
  ).all(...filter.args,PAGE_SIZE,(page-1)*PAGE_SIZE);
  return {kind:'summary',page,pages:Math.max(1,Math.ceil(total/PAGE_SIZE)),
    count:total,points:rows,generatedAt:when(now)};
}
function stockDetail(db, access, pointId, now = new Date()) {
  const filter = scope(access);
  const id = String(pointId ?? '').trim().slice(0,130);
  const point = db.prepare(
    'SELECT p.id,p.name,p.addr,p.icon FROM points p WHERE p.id=? AND p.active=1' + filter.predicate
  ).get(id,...filter.args);
  if (!point) throw Object.assign(new Error('Точка не найдена или у вас нет к ней доступа.'),{code:'UNKNOWN_POINT'});
  const rows = db.prepare(
    'SELECT pr.name AS product_name,v.weight,v.sort_order,' +
      'pr.active AS product_active,v.active AS variant_active,' +
      'COALESCE(s.qty,0) AS qty ' +
    'FROM product_variants v JOIN products pr ON pr.id=v.product_id ' +
    'LEFT JOIN stock s ON s.variant_id=v.id AND s.point_id=? ' +
    'WHERE (pr.active=1 AND v.active=1) OR COALESCE(s.qty,0)<>0 ' +
    'ORDER BY pr.name COLLATE NOCASE,v.sort_order,v.weight,v.id LIMIT ?'
  ).all(point.id,MAX_VARIANTS+1);
  const truncated = rows.length > MAX_VARIANTS;
  const items = rows.slice(0,MAX_VARIANTS);
  const grandTotal = db.prepare(
    'SELECT COALESCE(SUM(qty),0) AS total_qty FROM stock WHERE point_id=?'
  ).get(point.id).total_qty;
  return {kind:'detail',point,items,truncated,totalQty:grandTotal,generatedAt:when(now)};
}

function formatSummary(data) {
  const lines = [
    '📦 ХвостМаркет · остатки на точках',
    '🕒 ' + data.generatedAt + ' · Красноярск',
    'Точек в доступе: ' + data.count + ' · страница ' + data.page + '/' + data.pages,
    '',
  ];
  if (!data.points.length) {
    lines.push(data.count ? 'На этой странице точек нет.' : 'Доступных действующих точек нет.');
  }
  for (const row of data.points) {
    const extra = Number(row.negative_positions) > 0 ? ' · ⚠️ минусовой остаток' : '';
    lines.push('🏪 ' + safe(row.name,75) + ' — ' +
      Number(row.total_qty).toLocaleString('ru-RU') + ' шт. (' +
      Number(row.in_stock_positions) + ' поз. в наличии)' + extra);
    lines.push('   /stock ' + safe(row.id,120));
  }
  if (data.page < data.pages) lines.push('', 'Следующие точки: /stock ' + (data.page+1));
  if (data.page > 1) lines.push('Предыдущая страница: /stock ' + (data.page-1));
  lines.push('', 'Для детализации нажмите /stock и код точки из списка.');
  return lines.join('\n');
}

function formatDetail(data) {
  const point = data.point;
  const header = '📦 ' + safe(point.name,75) + '\n' +
    '📍 ' + safe(point.addr,110) + '\n' +
    '🕒 ' + data.generatedAt + ' · Красноярск\n';
  const lines = data.items.map(item => {
    const qty = Number(item.qty);
    const icon = qty < 0 ? '⚠️' : qty === 0 ? '⚪' : '🟢';
    const archived = !item.product_active || !item.variant_active ? ' [архив]' : '';
    return icon + ' ' + safe(item.product_name,90) + ' (' + safe(item.weight,35) +
      ') — ' + qty.toLocaleString('ru-RU') + ' шт.' + archived;
  });
  if (!lines.length) lines.push('На точке нет позиций в каталоге.');
  const tail = [
    '📊 Всего на точке: ' + Number(data.totalQty).toLocaleString('ru-RU') + ' шт.',
    ...(data.truncated ? ['⚠️ Показаны первые ' + MAX_VARIANTS + ' позиций.'] : []),
  ];
  const messages=[], base=header.length+30;
  let chunk=[], chars=0;
  function flush(){
    const suffix = messages.length ? ' (продолжение)' : '';
    messages.push(header + suffix + '\n' + chunk.join('\n'));
    chunk=[]; chars=0;
  }
  for (const line of lines) {
    if (chunk.length && base+chars+line.length+1>MAX_MESSAGE) flush();
    chunk.push(line);chars+=line.length+1;
  }
  if (base+chars+tail.join('\n').length+3>MAX_MESSAGE) flush();
  chunk.push('',...tail);
  flush();
  return messages;
}



function validSelection(s){
 return !!s&&(s.kind==='summary'?Number.isSafeInteger(s.page)&&s.page>=1&&s.page<=10000:
  s.kind==='detail'&&typeof s.pointId==='string'&&/^[a-zа-яё0-9_-]{1,80}$/i.test(s.pointId));
}
function scopeSignature(access){
 return createHash('sha256').update(JSON.stringify([access.all,
  [...access.managerIds].sort((a,b)=>a-b),[...access.pointIds].sort()])).digest('hex');
}
function validProof(proof,selection){
 if(!proof||typeof proof.signature!=='string'||!/^[a-f0-9]{64}$/.test(proof.signature)||
  !Array.isArray(proof.points)||proof.points.length>PAGE_SIZE||
  proof.points.some(id=>typeof id!=='string'||!id.length||id.length>512)||
  new Set(proof.points).size!==proof.points.length)return false;
 return selection.kind==='detail'?proof.count===null&&proof.points.length===1&&proof.points[0]===selection.pointId:
  Number.isSafeInteger(proof.count)&&proof.count>=proof.points.length;
}
function validRead(q){
 return !!q&&typeof q.chatId==='string'&&/^\d{1,20}$/.test(q.chatId)&&validSelection(q.selection)&&
  (q.kind==='report'||q.kind==='verify'&&validProof(q.proof,q.selection));
}
function decodeReport(text,selection){
 if(typeof text!=='string'||text.length>32768||!validSelection(selection))throw Error('Invalid stock report');
 const report=JSON.parse(text);
 if(!report||!validProof(report.proof,selection)||!Array.isArray(report.pages)||!report.pages.length||
  report.pages.length>16||report.pages.some(page=>typeof page!=='string'||!page.length||page.length>MAX_MESSAGE))
   throw Error('Invalid stock report');
 return report;
}
// Authorize and project inside the same read transaction. No writable
// singleton, approval initialization or network access on this path.
function readStock(db,query,now){
 if(!validRead(query))throw Error('Invalid stock query');
 const {chatId,selection}=query,access=resolveStockAccess(chatId,db);
 if(!access)throw Error('No stock access');
 const signature=scopeSignature(access);
 if(query.kind==='verify'){
  const proof=query.proof;
  if(signature!==proof.signature)return 'denied';
  const filter=scope(access);
  // A point can be reassigned without changing the manager's role. Verify
  // the actual displayed points as well as the current account scope.
  if(proof.points.length){
   const count=db.prepare('SELECT COUNT(*) AS count FROM points p WHERE p.active=1 AND p.id IN ('+
    proof.points.map(()=>'?').join(',')+')'+filter.predicate).get(...proof.points,...filter.args).count;
   if(count!==proof.points.length)return 'denied';
  }
  if(selection.kind==='summary'){
   const count=db.prepare('SELECT COUNT(*) AS count FROM points p WHERE p.active=1'+filter.predicate).get(...filter.args).count;
   if(count!==proof.count)return 'denied';
  }
  return 'authorized';
 }
 const data=selection.kind==='summary'?stockSummary(db,access,selection.page,now):stockDetail(db,access,selection.pointId,now);
 const pages=selection.kind==='summary'?[formatSummary(data)]:formatDetail(data);
 const proof={signature,points:selection.kind==='summary'?data.points.map(p=>String(p.id)):[String(data.point.id)],
  count:selection.kind==='summary'?data.count:null};
 const text=JSON.stringify({proof,pages});
 decodeReport(text,selection);
 return text;
}
module.exports={PAGE_SIZE,safe,stockSummary,stockDetail,formatSummary,formatDetail,validRead,decodeReport,readStock};
