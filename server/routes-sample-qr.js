'use strict';
// Existing printed sample QR links: read-only point validation and redirect.
const db = require('./db');
const { sendJson } = require('./http-utils');
const { requireAuth } = require('./routes-auth');

function getViewer(req, res, ctx) {
  const user = requireAuth(['admin', 'manager'])(req, res, ctx);
  if (!user) return null;
  if (user.role === 'manager' && !db.prepare('SELECT id FROM managers WHERE id = ? AND active = 1').get(user.id)) {
    sendJson(res, 403, { error: 'Менеджер больше не активен' });
    return null;
  }
  return user;
}
function viewerScope(viewer) {
  return viewer.role === 'manager' ? ['p.manager_id = ?', [viewer.id]] : ['1 = 1', []];
}
function registerSampleQrRoutes(router) {
  // Сохраняем адреса напечатанных QR, больше не записываем сканирования.
  router.get('/api/sample-qr/scan', async (req, res, ctx) => {
    const pointId = String(ctx.query.point || '');
    if (!/^[a-z0-9_-]{1,80}$/i.test(pointId)) {
      return sendJson(res, 400, { error: 'Некорректная точка пробника' });
    }
    let point;
    try{point=db.prepare('SELECT id, city_id FROM points WHERE id=? AND active=1 AND COALESCE(is_hub,0)=0').get(pointId);}
    catch(_){return sendJson(res,503,{error:'Точка временно недоступна'});}
    if (!point) return sendJson(res, 404, { error: 'Точка не найдена или отключена' });
    const query = new URLSearchParams({ ref: point.id, sample: '1' });
    if (point.city_id) query.set('city', point.city_id);
    res.writeHead(302, {
      Location: '/purchase-guide.html?' + query.toString(),
      'Cache-Control': 'no-store, private',
      'Pragma': 'no-cache',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    res.end();
  });

  router.get('/api/sample-qr/points', (req, res, ctx) => {
    const viewer = getViewer(req, res, ctx);
    if (!viewer) return;
    const [scope, params] = viewerScope(viewer);
    const points = db.prepare(`SELECT p.id, p.name, p.city_id
      FROM points p WHERE p.active = 1 AND COALESCE(p.is_hub, 0) = 0
      AND ${scope} ORDER BY p.name COLLATE NOCASE`).all(...params);
    sendJson(res, 200, { points });
  });

  router.get('/api/sample-qr/stats',(req,res)=>sendJson(res,410,{error:'Статистика сканирований отключена'}));
}
module.exports = { registerSampleQrRoutes };
