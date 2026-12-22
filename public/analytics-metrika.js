(function(root){
  'use strict';
  // This pilot deliberately ignores payment, account and notification goals.
  const GOALS=new Set(['minimarket_selected','product_opened','add_to_cart','buy_now_clicked',
    'checkout_started','hm_qr_open','hm_qr_checkout']);
  const TAG='https://mc.yandex.ru/metrika/tag.js';
  const SAFE_INIT=Object.freeze({defer:true,clickmap:false,trackLinks:false,
    accurateTrackBounce:false,webvisor:false,trackHash:false,ecommerce:false,
    sendTitle:false,disableYtm:true,triggerEvent:true});
  function configured(settings){
    return ['shadow','external'].includes(settings?.mode)&&typeof settings.counterId==='string'&&
      settings.counterId.length<=12&&settings.counterId===settings.counterId.trim()&&/^[1-9]\d{0,11}$/.test(settings.counterId);
  }
  function pageKind(location){
    // No query strings, payment returns, auth tokens, hashes or private pages.
    if(!location||location.search||location.hash)return null;
    if(location.pathname==='/'||location.pathname==='/index.html')return 'catalog';
    if(typeof location.pathname==='string'&&/^\/p\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/?$/.test(location.pathname)&&
       !/\d{10,}/.test(location.pathname))return 'qr';
    return null;
  }
  function safeParams(params,kind){
    const out={scenario:kind};
    if(!params||typeof params!=='object')return out;
    // Only public catalog IDs, never arbitrary strings or customer fields.
    const point=params.point_id;
    if(typeof point==='string'&&point===point.trim()&&/^[a-z0-9_-]{1,80}$/i.test(point)&&!/\d{10,}/.test(point))
      out.point_id=point;
    const product=params.product_id;
    if(typeof product==='number'&&Number.isSafeInteger(product)&&product>0&&product<=2147483647)
      out.product_id=product;
    return out;
  }
  function create(win,settings=win.HvostAnalyticsSettings){
    const doc=win.document;
    const enabled=configured(settings)&&!!pageKind(win.location);
    const id=enabled?Number(settings.counterId):0;
    const storageKey='hm_metrika_consent_v1:'+id;
    let consent=false,ready=false,loading=false,failed=false,verifiedQr=false,script=null,initialized=false;
    const queue=[],onceKeys=new Set();
    function preference(){
      try{return win.localStorage.getItem(storageKey);}catch{return null;}
    }
    function permitted(){
      const kind=pageKind(win.location);
      return enabled&&consent&&!!kind&&(kind!=='qr'||verifiedQr);
    }
    function send(item){
      if(!ready||!permitted())return false;
      try{win.ym(id,'reachGoal',item.name,item.params);return true;}catch{return false;}
    }
    function start(){
      if(!permitted()||ready||loading||failed||initialized)return;
      if(typeof win.ym==='function'){failed=true;return;} // Do not share an unrelated counter.
      loading=true;
      try{
        const stub=function(){(stub.a||=[]).push(arguments);};
        stub.l=Date.now();
        win.ym=stub;
        const inited=()=>{
          if(!initialized||!permitted()||failed)return;
          try{
            ready=true;loading=false;
            win.ym(id,'hit',pageKind(win.location)==='qr'?'/p':'/',{title:'ХвостМаркет',referer:''});
            for(const item of queue.splice(0,16))send(item);
          }catch{ready=false;loading=false;failed=true;queue.length=0;}
        };
        doc.addEventListener('yacounter'+id+'inited',inited,{once:true});
        script=doc.createElement('script');
        script.async=true;script.src=TAG;script.referrerPolicy='no-referrer';
        script.onerror=()=>{loading=false;failed=true;queue.length=0;};
        script.onload=()=>{
          if(!permitted()||failed){loading=false;queue.length=0;failed=true;return;}
          try{
            initialized=true;
            win.ym(id,'init',{...SAFE_INIT});
          }catch{loading=false;failed=true;queue.length=0;}
        };
        doc.head.appendChild(script);
      }catch{loading=false;failed=true;queue.length=0;}
    }
    function stop(){
      queue.length=0;
      onceKeys.clear();
      if(initialized)try{win.ym(id,'destruct');}catch{}
      ready=false;loading=false;
      // Do not reload or interrupt payment. Re-enable on a fresh page.
      if(script||initialized)failed=true;
    }
    function setConsent(value){
      consent=enabled&&value===true;
      try{win.localStorage.setItem(storageKey,consent?'yes':'no');}catch{}
      if(consent)start();else stop();
      render();
    }
    function track(name,params,key){
      try{
        if(!enabled||!GOALS.has(name))return false;
        const kind=pageKind(win.location);
        if(!kind)return false;
        if(kind==='qr'&&name==='hm_qr_open'&&params&&typeof params.product_id==='number'&&params.product_id>0&&
           typeof params.point_id==='string'&&params.point_id.length>0)verifiedQr=true;
        if(!permitted()||failed)return false;
        const unique=typeof key==='string'&&key.length<=300?name+':'+key:null;
        if(unique&&onceKeys.has(unique))return false;
        start();
        const item={name,params:safeParams(params,kind)};
        let accepted=false;
        if(ready)accepted=send(item);
        else if(loading&&queue.length<16){queue.push(item);accepted=true;}
        if(accepted&&unique){
          if(onceKeys.size>=128)onceKeys.delete(onceKeys.values().next().value);
          onceKeys.add(unique);
        }
        return accepted;
      }catch{return false;}
    }
    function render(){
      try{
        const box=doc.querySelector('[data-hm-analytics-consent]');
        if(!box)return;
        box.hidden=!enabled||!pageKind(win.location);
        if(box.hidden)return;
        box.textContent='';
        const text=doc.createElement('span');
        text.textContent=consent?'Необязательная аналитика разрешена. ':'Необязательная аналитика Яндекс Метрики: ';
        box.appendChild(text);
        const button=doc.createElement('button');
        button.type='button';button.textContent=consent?'Отключить':'Разрешить аналитику';
        button.addEventListener('click',()=>setConsent(!consent));
        box.appendChild(button);
        if(!consent){
          const no=doc.createElement('button');
          no.type='button';no.textContent='Не разрешать';
          no.addEventListener('click',()=>setConsent(false));
          box.appendChild(no);
          const info=doc.createElement('span');
          info.textContent=' Для статистики используются cookie и технические данные браузера. Покупка доступна без согласия.';
          box.appendChild(info);
        }
      }catch{}
    }
    if(enabled){
      consent=preference()==='yes';
      if(consent&&pageKind(win.location)==='catalog')start();
      if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',render,{once:true});
      else render();
      win.addEventListener?.('storage',e=>{
        if(e.key===storageKey&&e.newValue!=='yes'){consent=false;stop();render();}
      });
    }
    return Object.freeze({track:(name,params)=>track(name,params),
      once:(name,key,params)=>track(name,params,String(key||'session')),setConsent});
  }
  if(typeof module==='object'&&module.exports)module.exports={create,configured,pageKind,safeParams,SAFE_INIT};
  else root.HvostMetrika=create(root);
})(typeof window!=='undefined'?window:globalThis);
