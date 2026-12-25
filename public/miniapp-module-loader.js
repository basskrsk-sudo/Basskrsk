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
    'key-stock':['key-treat-stock.js','HvostKeyStock','key-treat-stock.css'],
    'max-rewards':['max-admin-reward-reports.js','HvostMaxRewardReports'],
    'manual-bonuses':['manual-bonus-admin.js','HvostManualBonuses'],
    'personal-discounts':['personal-promo-admin.js','HvostPersonalDiscountAdmin'],
    'manager-sale-qr':['manager-sale-qr.js','HvostManagerSaleQr']
  });
  var flights=Object.create(null);
  var readyStyles=Object.create(null);
  function declaration(name){
    if(!Object.prototype.hasOwnProperty.call(definitions,name))return null;
    return document.querySelector('script[data-hm-lazy="'+name+'"]');
  }
  function validAsset(url,file){
    var pieces=url.split('?');
    return pieces[0]==='/'+file&&pieces.length<=2&&
      (pieces.length===1||/^v=[A-Za-z0-9._-]+$/.test(pieces[1]));
  }
  function loadStyle(name,node,def){
    if(!def[2]||readyStyles[name])return Promise.resolve();
    var href=node.getAttribute('data-css')||'';
    if(!validAsset(href,def[2]))return Promise.reject(new Error('Некорректная версия стилей.'));
    return new Promise(function(resolve,reject){
      var link=document.createElement('link');
      link.rel='stylesheet';link.href=href;
      function fail(){
        link.onload=null;link.onerror=null;
        if(link.parentNode)link.parentNode.removeChild(link);
        reject(new Error('Не удалось загрузить стили. Повторите попытку.'));
      }
      link.onload=function(){
        link.onload=null;link.onerror=null;
        readyStyles[name]=true;resolve();
      };
      link.onerror=fail;
      try{document.head.appendChild(link);}catch(_){fail();}
    });
  }
  function load(name){
    var node=declaration(name);
    if(!node)return Promise.reject(new Error('Раздел недоступен в этом мини-приложении.'));
    var def=definitions[name],src=node.getAttribute('data-src')||'';
    if(!validAsset(src,def[0]))
      return Promise.reject(new Error('Некорректная версия модуля.'));
    if(flights[name])return flights[name];
    if(window[def[1]]&&(!def[2]||readyStyles[name]))return Promise.resolve(window[def[1]]);
    // Style and script are both requested only when the staff section is opened.
    var scriptJob=window[def[1]]?Promise.resolve(window[def[1]]):new Promise(function(resolve,reject){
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
    var job=def[2]?Promise.all([scriptJob,loadStyle(name,node,def)]).then(function(values){return values[0];}):scriptJob;
    flights[name]=job;
    function done(){if(flights[name]===job)delete flights[name];}
    job.then(done,done);
    return job;
  }
  window.HvostMiniAppModules={has:function(name){return !!declaration(name);},load:load};
})();
