'use strict';
// Compatibility only: no candidate scans, marketing sends or bonus awards.
// Keep an explicit authenticated retirement response for cached admin pages.
function registerWinbackRoutes(router) {
  const {sendJson}=require('./http-utils');
  const {requireAuth}=require('./routes-auth');
  const retired=(req,res,ctx)=>{
    if(!requireAuth(['admin'])(req,res,ctx))return;
    return sendJson(res,410,{code:'WINBACK_RETIRED',error:'Программа возврата неактивных клиентов отключена.'});
  };
  router.get('/api/admin/winback/candidates',retired);
  router.post('/api/admin/winback/run',retired);
}
module.exports={registerWinbackRoutes};
