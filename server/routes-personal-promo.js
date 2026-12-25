'use strict';
const db=require('./db');
const {sendJson}=require('./http-utils');
const {requireSuperAdmin}=require('./routes-auth');
const {withImmediateTransaction}=require('./reservations');
const promo=require('./personal-promo');
const {validateFirstPurchasePromo}=require('./first-purchase-promo');
function registerPersonalPromoRoutes(router){
  router.post('/api/personal-promo/validate',(req,res,ctx)=>{
    res.setHeader('Cache-Control','private, no-store');
    const {code,phone,point_id}=ctx.body||{};
    const result=promo.selectCheckoutPromo(db,code,phone,point_id,validateFirstPurchasePromo);
    if(!result||!result.valid)return sendJson(res,200,result||{valid:false,discount_percent:0});
    sendJson(res,200,{valid:true,personal:!!result.personal,promo_code:result.personal?null:result.promoCode,
      discount_percent:result.discountPercent,notice:result.notice,partner_name:result.partnerName,point_name:result.pointName});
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
    if(!promo.phoneKey(phone)||!['activate','issue','revoke'].includes(action))
      return sendJson(res,400,{error:'Укажите российский мобильный номер и действие'});
    const result=withImmediateTransaction(()=>action==='revoke'?promo.revokePersonalPromo(db,phone,admin.id):promo.activatePersonalPhone(db,phone,admin.id),'personal_promo_admin');
    sendJson(res,200,result);
  });
}
module.exports={registerPersonalPromoRoutes};
