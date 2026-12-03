/* Load the same map module used by the administrator only when opened. */
(function(){
  'use strict';
  var widget=null,root=null,epoch=0,scriptPromise=null;
  function load(){
    if(window.HvostPartnerNetworkMap)return Promise.resolve(window.HvostPartnerNetworkMap);
    if(!scriptPromise){
      scriptPromise=new Promise(function(resolve,reject){
        var script=document.createElement('script');
        script.src='/partner-network-map.js?v=11-manager-overview';
        script.async=true;
        script.onload=function(){
          if(window.HvostPartnerNetworkMap)resolve(window.HvostPartnerNetworkMap);
          else {script.remove();reject(Error('Не удалось открыть карту'));}
        };
        script.onerror=function(){script.remove();reject(Error('Не удалось загрузить карту'));};
        document.head.appendChild(script);
      }).catch(function(error){scriptPromise=null;throw error;});
    }
    return scriptPromise;
  }
  function close(){
    ++epoch;
    if(widget)widget.destroy();
    widget=null;
    if(root)root.replaceChildren();
    root=null;
  }
  async function open(node,options){
    if(!node||!options||typeof options.token!=='function')return;
    if(widget&&root===node){widget.refresh();return;}
    close();
    root=node;
    var request=epoch;
    node.textContent='Загружаем карту развития сети…';
    try{
      var api=await load();
      if(request!==epoch||root!==node||!options.token())return;
      widget=api.mount(node,{token:options.token,scope:'network',
        maxInitialGeocode:40,onOpenLead:options.onOpenLead});
    }catch(error){
      if(request!==epoch||root!==node)return;
      node.textContent='';
      var button=document.createElement('button');
      button.type='button';button.className='hm-map-reload';
      button.textContent='Не удалось загрузить карту. Повторить';
      button.onclick=function(){open(node,options);};
      node.appendChild(button);
    }
  }
  window.HvostManagerNetworkMap={open:open,close:close};
})();