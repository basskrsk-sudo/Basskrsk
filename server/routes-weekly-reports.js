'use strict';
// Interactive comparison only. The GD generator and archive API are retired.
const {sendJson}=require('./http-utils');
const {requireActiveAdmin}=require('./routes-auth');
const readComparison=(...args)=>require('./week-over-week').readComparison(...args);
function registerWeeklyReportRoutes(router){
  // Live, read-only business comparison, unlike the PDF/Excel generator.
  // A limited time window and city filtering keep the API lightweight.
  router.get('/api/weekly-reports/comparison', (req, res, ctx) => {
    if (!requireActiveAdmin(req, res, ctx)) return;
    const query=ctx.query||{};
    const rawOffset=String(query.offset ?? '0');
    if (!/^(0|[1-9][0-9]?)$/.test(rawOffset) || Number(rawOffset)>52)
      return sendJson(res,400,{error:'Можно сравнивать не более 52 завершённых недель назад'});
    const city=String(query.city||'').trim();
    if (city && !/^[a-zA-Z0-9_-]{1,64}$/.test(city))
      return sendJson(res,400,{error:'Некорректный код города'});
    const fields=['current_start','current_end','previous_start','previous_end'];
    const provided=fields.filter(key=>Object.prototype.hasOwnProperty.call(query,key));
    if(provided.length && provided.length!==fields.length)
      return sendJson(res,400,{error:'Укажите начало и конец обоих периодов'});
    const custom=provided.length ? Object.fromEntries(fields.map(key=>[key,query[key]])) : null;
    try {
      const comparison=readComparison({offset:Number(rawOffset),city,custom});
      res.setHeader('Cache-Control','private, no-store');
      sendJson(res,200,comparison);
    } catch(error) {
      if (error instanceof RangeError) return sendJson(res,400,{error:error.message});
      throw error;
    }
  });

}
module.exports={registerWeeklyReportRoutes};
