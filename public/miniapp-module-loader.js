// Optional local modules, declared as inert data in each Mini App shell.
// No fetches, timers or third-party scripts are started at bootstrap.
(function(){
  'use strict';
  var definitions=Object.freeze({
    'expense-evidence':['expense-evidence.js','HvostExpenseEvidence'],
    'founder':['miniapp-founder.js','HvostBusinessFounder'],
    'founder-admin':['miniapp-founder-admin.js','HvostBusinessFounderAdmin'],
    'warehouse':['miniapp-admin-warehouse.js','HvostAdminWarehouse'],
    'product-create':['miniapp-admin-product-create.js','HvostAdminProductCreate'],
    'manager-leads':['manager-leads.js','HvostManagerLeads'],
    'network-map':['partner-network-map.js','HvostPartnerNetworkMap'],
    'key-stock':['key-treat-stock.js','HvostKeyStock'],
    'max-rewards':['max-admin-reward-reports.js','HvostMaxRewardReports']
  });
  var flights=Object.create(null);
  function declaration(name){
    if(!Object.prototype.hasOwnProperty.call(definitions,name))return null;
    return document.querySelector('script[data-hm-lazy="'+name+'"]');
  }
  function load(name){
    var node=declaration(name);
    if(!node)return Promise.reject(new Error('Раздел недоступен в этом мини-приложении.'));
    var def=definitions[name],src=node.getAttribute('data-src')||'';
    var pieces=src.split('?');
    if(pieces[0]!=='/'+def[0]||pieces.length>2||
       (pieces.length===2&&!/^v=[A-Za-z0-9._-]+$/.test(pieces[1])))
      return Promise.reject(new Error('Некорректная версия модуля.'));
    if(window[def[1]])return Promise.resolve(window[def[1]]);
    if(flights[name])return flights[name];
    var job=new Promise(function(resolve,reject){
      var script=document.createElement('script');
      script.async=true;
      script.src=src;
      function fail(){
        script.onload=null;script.onerror=null;
        if(script.parentNode)script.parentNode.removeChild(script);
        reject(new Error('Не удалось загрузить раздел. Повторите попытку.'));
      }
      script.onload=function(){
        if(!window[def[1]])return fail();
        script.onload=null;script.onerror=null;
        resolve(window[def[1]]);
      };
      script.onerror=fail;
      try{document.head.appendChild(script);}catch(_){fail();}
    });
    flights[name]=job;
    function done(){if(flights[name]===job)delete flights[name];}
    job.then(done,done);
    return job;
  }
  window.HvostMiniAppModules={has:function(name){return !!declaration(name);},load:load};
})();
