'use strict';
// On-demand manager receipt UI. Scope is derived from the verified session,
// never from a client-supplied manager id. No central warehouse access.
const db=require('./db');
const {sendJson}=require('./http-utils');
const {requireAuth}=require('./routes-auth');
const {buildProductDirectory}=require('./product-catalog');
const {createPointReceipt}=require('./stock-inventory-transactions');
function registerPointReceiptRoutes(router){
  router.get('/api/point-receipts',(req,res,ctx)=>{
    const actor=requireAuth(['manager'])(req,res,ctx);
    if(!actor)return;
    const points=db.prepare('SELECT id,name,addr FROM points WHERE manager_id=? AND active=1 AND COALESCE(is_hub,0)=0 ORDER BY name COLLATE NOCASE,id').all(actor.id);
    const history=db.prepare(
      "SELECT sm.id,sm.point_id,p.name AS point_name,sm.reported_at,sm.source_type,sm.status,sm.comment, "+
      "(SELECT COALESCE(SUM(i.qty),0) FROM stock_movement_items i WHERE i.movement_id=sm.id) AS quantity "+
      "FROM stock_movements sm JOIN points p ON p.id=sm.point_id WHERE sm.manager_id=? ORDER BY sm.id DESC LIMIT 20"
    ).all(actor.id);
    res.setHeader('Cache-Control','private, no-store');
    return sendJson(res,200,{manager_id:actor.id,points,products:buildProductDirectory(db),history});
  });
  router.post('/api/point-receipts',(req,res,ctx)=>{
    const actor=requireAuth(['manager'])(req,res,ctx);
    if(!actor)return;
    res.setHeader('Cache-Control','private, no-store');
    const {point_id,items,comment,receipt_key,confirmed}=ctx.body||{};
    try{
      const result=createPointReceipt(db,{managerId:actor.id,pointId:point_id,items,comment,receiptKey:receipt_key,confirmed});
      if(!result.ok)return sendJson(res,result.status,{error:result.message,code:result.code});
      return sendJson(res,result.replayed?200:201,result);
    }catch(error){
      console.error('[point receipt] transaction failed',error.name);
      return sendJson(res,500,{error:'Не удалось провести приход. Повторите тот же отчёт.',code:'RECEIPT_FAILED'});
    }
  });
}
module.exports={registerPointReceiptRoutes};
