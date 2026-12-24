'use strict';
const {sendJson}=require('./http-utils');
// Compatibility for cached pre-retirement pages only. No DB, validation
// lookup, worker, counter, provider request or financial side effect.
function registerQrAnalyticsRoutes(router){
  router.post('/api/qr-analytics/event',(req,res)=>sendJson(res,200,{ok:true,stored:false,retired:true}));
  router.get('/api/admin/qr-analytics',(req,res)=>sendJson(res,410,{error:'QR-аналитика отключена'}));
}
module.exports={registerQrAnalyticsRoutes};
