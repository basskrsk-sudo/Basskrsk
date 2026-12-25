'use strict';
const db=require('./db');
const {sendJson}=require('./http-utils');
const {requireSuperAdmin}=require('./routes-auth');
const {withImmediateTransaction}=require('./reservations');
const promo=require('./personal-promo');
function registerPersonalPromoRoutes(router){
  router.post('/api/personal-promo/validate',(req,res,ctx)=>{
    res.setHeader('Cache-Control','private, no-store');
    const result=promo.validatePersonalPromo(db,ctx.body?.code,ctx.body?.phone);
    if(!result.valid)return sendJson(res,200,result);
    sendJson(res,200,{valid:true,promo_code:result.promoCode,discount_percent:result.discountPercent,notice:result.notice});
  });
  router.get('/api/admin/personal-promos',(req,res,ctx)=>{
    if(!requireSuperAdmin(req,res,ctx))return;
    res.setHeader('Cache-Control','private, no-store');
    sendJson(res,200,{promos:promo.listPersonalPromos(db)});
  });
  router.put('/api/admin/personal-promos',(req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);if(!admin)return;
    res.setHeader('Cache-Control','private, no-store');
    const {phone,action}=ctx.body||{};
    if(!promo.phoneKey(phone)||!['issue','revoke'].includes(action))
      return sendJson(res,400,{error:'Укажите российский мобильный номер и действие'});
    const result=withImmediateTransaction(()=>action==='issue'?promo.issuePersonalPromo(db,phone,admin.id):promo.revokePersonalPromo(db,phone,admin.id),'personal_promo_admin');
    sendJson(res,200,result);
  });
}
module.exports={registerPersonalPromoRoutes};
