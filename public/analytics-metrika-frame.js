(function(win){
  'use strict';
  // This script runs only in an opaque sandbox, never on a catalog, payment
  // or account page. The only input is a private transferred MessagePort.
  const ORIGIN='https://xn--80adktilqfjfx.xn--p1ai';
  const TAG='https://mc.yandex.ru/metrika/tag.js';
  const GOALS=new Set(['minimarket_selected','product_opened','add_to_cart','buy_now_clicked',
    'checkout_started','hm_qr_open','hm_qr_checkout']);
  const SAFE_INIT=Object.freeze({defer:true,clickmap:false,trackLinks:false,
    accurateTrackBounce:false,webvisor:false,trackHash:false,ecommerce:false,
    childIframe:false,sendTitle:false,disableYtm:true,triggerEvent:true});
  function exact(obj,keys){
    return obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
  }
  function validInit(data){
    return exact(data,['type','counterId','scenario'])&&data.type==='hm-analytics-init-v1'&&
      typeof data.counterId==='string'&&/^[1-9]\d{0,11}$/.test(data.counterId)&&['qr','catalog'].includes(data.scenario);
  }
  function goal(data,scenario){
    if(!exact(data,['type','name','params'])||data.type!=='goal'||!GOALS.has(data.name))return null;
    const p=data.params;
    if(!p||typeof p!=='object'||Array.isArray(p)||p.scenario!==scenario||
       Object.keys(p).some(k=>!['scenario','point_id','product_id'].includes(k)))return null;
    const out={scenario};
    if(Object.hasOwn(p,'point_id')){
      if(typeof p.point_id!=='string'||!/^[a-z0-9_-]{1,80}$/i.test(p.point_id)||/\d{10,}/.test(p.point_id))return null;
      out.point_id=p.point_id;
    }
    if(Object.hasOwn(p,'product_id')){
      if(typeof p.product_id!=='number'||!Number.isSafeInteger(p.product_id)||p.product_id<1||p.product_id>2147483647)return null;
      out.product_id=p.product_id;
    }
    return {name:data.name,params:out};
  }
  function attach(win){
    if(win.parent===win||win.origin!=='null'||win.location.pathname!=='/analytics-metrika-frame.html'||
      win.location.search||win.location.hash)return;
    const doc=win.document;
    function receive(event){
      if(event.source!==win.parent||event.origin!==ORIGIN||!validInit(event.data)||event.ports?.length!==1)return;
      win.removeEventListener('message',receive);
      const port=event.ports[0],id=Number(event.data.counterId),scenario=event.data.scenario;
      let ready=false,failed=false,initialized=false,count=0;
      const fail=()=>{
        if(failed)return;failed=true;ready=false;
        try{port.postMessage('failed');port.close();}catch{}
      };
      port.onmessage=e=>{
        if(!ready||failed||count>=256)return;
        const item=goal(e.data,scenario);
        if(!item)return;
        count++;
        try{win.ym(id,'reachGoal',item.name,item.params);}catch{fail();}
      };
      if(typeof win.ym==='function'){fail();return;}
      try{
        const stub=function(){(stub.a||=[]).push(arguments);};
        stub.l=Date.now();win.ym=stub;
        doc.addEventListener('yacounter'+id+'inited',()=>{
          if(failed||!initialized||ready)return;
          try{
            win.ym(id,'hit',ORIGIN+(scenario==='qr'?'/p':'/'),{title:'ХвостМаркет',referer:''});
            ready=true;port.postMessage('ready');
          }catch{fail();}
        },{once:true});
        const script=doc.createElement('script');
        script.async=true;script.src=TAG;script.referrerPolicy='no-referrer';
        script.onerror=fail;
        script.onload=()=>{
          if(failed)return;
          try{initialized=true;win.ym(id,'init',{...SAFE_INIT});}catch{fail();}
        };
        doc.head.appendChild(script);
      }catch{fail();}
    }
    win.addEventListener('message',receive);
  }
  if(typeof module==='object'&&module.exports)module.exports={validInit,goal,SAFE_INIT,attach};
  else attach(win);
})(typeof window!=='undefined'?window:globalThis);
