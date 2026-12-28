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
    const {code,phone,point_id,partner_id,benefit}=ctx.body||{};
    const result=promo.selectCheckoutPromo(db,code,phone,point_id,validateFirstPurchasePromo,{benefit,partnerId:partner_id});
    if(!result||!result.valid)return sendJson(res,200,result||{valid:false,discount_percent:0});
    sendJson(res,200,{valid:true,personal:!!result.personal,promo_code:result.personal?null:result.promoCode,
      discount_percent:result.discountPercent,notice:result.notice,partner_name:result.reward?null:result.partnerName,point_name:result.reward?null:result.pointName,
      ...(result.reward?{reward:true}:{}),...(promo.rewardAvailable(db,phone,point_id,partner_id)?{reward_available:true}:{})});
  });
  router.get('/api/admin/personal-promos',(req,res,ctx)=>{
    if(!requireSuperAdmin(req,res,ctx))return;
    res.setHeader('Cache-Control','private, no-store');
    sendJson(res,200,{promos:promo.listPersonalPromos(db)});
  });
  router.put('/api/admin/personal-promos',(req,res,ctx)=>{
    const admin=requireSuperAdmin(req,res,ctx);if(!admin)return;
    res.setHeader('Cache-Control','private, no-store');
    const {phone,action,full_name}=ctx.body||{};
    if(!promo.phoneKey(phone)||!['activate','issue','revoke','save_name'].includes(action))
      return sendJson(res,400,{error:'Укажите российский мобильный номер и действие'});
    let name;
    if(action!=='revoke'){
      try{name=promo.normalizeManualFullName(full_name);}
      catch(error){return sendJson(res,400,{error:error.message});}
      if(action==='save_name'&&name===undefined)return sendJson(res,400,{error:'Укажите ФИО или пустую строку'});
    }
    const result=withImmediateTransaction(()=>{
      if(action==='revoke')return promo.revokePersonalPromo(db,phone,admin.id);
      if(action==='save_name')return promo.saveManualFullName(db,phone,admin.id,name);
      return promo.activatePersonalPhone(db,phone,admin.id,name);
    },'personal_promo_admin');
    if(!result)return sendJson(res,404,{error:'Номер не добавлен вручную. Сначала добавьте его в список скидок.'});
    sendJson(res,200,result);
  });
}
module.exports={registerPersonalPromoRoutes};
