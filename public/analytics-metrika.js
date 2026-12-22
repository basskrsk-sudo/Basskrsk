(function(root){
  'use strict';
  // This pilot deliberately ignores payment, account and notification goals.
  const GOALS=new Set(['minimarket_selected','product_opened','add_to_cart','buy_now_clicked',
    'checkout_started','hm_qr_open','hm_qr_checkout']);
  // Only an opaque-origin, script-only sandbox receives the optional goals.
  // Never inject third-party JavaScript into the checkout/catalog document.
  const ORIGIN='https://xn--80adktilqfjfx.xn--p1ai';
  const FRAME='/analytics-metrika-frame.html';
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
    const enabled=configured(settings)&&win.location?.origin===ORIGIN&&!!pageKind(win.location);
    const id=enabled?Number(settings.counterId):0;
    const storageKey='hm_metrika_consent_v2:'+id;
    let consent=false,ready=false,loading=false,failed=false,verifiedQr=false,frame=null,port=null,timer=null,attempted=false;
    const queue=[],onceKeys=new Set();
    function preference(){
      try{return win.localStorage.getItem(storageKey);}catch{return null;}
    }
    function permitted(){
      const kind=pageKind(win.location);
      return enabled&&consent&&!!kind&&(kind!=='qr'||verifiedQr);
    }
    function permittedNow(){
      return permitted()&&win.location.origin===ORIGIN;
    }
    function dispose(){
      if(timer!==null){win.clearTimeout(timer);timer=null;}
      if(port){try{port.close();}catch{}port=null;}
      if(frame){try{frame.remove();}catch{}frame=null;}
      ready=false;loading=false;queue.length=0;
    }
    function fail(){failed=true;dispose();}
    function send(item){
      if(!ready||!permittedNow()||!port)return false;
      try{port.postMessage({type:'goal',name:item.name,params:item.params});return true;}catch{return false;}
    }
    function start(){
      if(!permittedNow()||ready||loading||failed||attempted)return;
      if(typeof win.MessageChannel!=='function'){failed=true;return;}
      attempted=true;loading=true;
      const mount=()=>{
        if(!loading||failed||!permittedNow()||!doc.body){fail();return;}
        try{
          frame=doc.createElement('iframe');
          frame.setAttribute('sandbox','allow-scripts');
          frame.setAttribute('referrerpolicy','no-referrer');
          frame.setAttribute('aria-hidden','true');
          frame.setAttribute('tabindex','-1');
          frame.title='Необязательная аналитика';
          frame.hidden=true;
          let initialized=false;
          frame.onload=()=>{
            if(initialized||!permittedNow()||failed||!frame?.contentWindow){fail();return;}
            initialized=true;
            const channel=new win.MessageChannel();
            port=channel.port1;
            port.onmessage=event=>{
              if(failed||!permittedNow()){fail();return;}
              if(event.data==='failed'){fail();return;}
              if(event.data!=='ready'||ready)return;
              if(timer!==null){win.clearTimeout(timer);timer=null;}
              ready=true;loading=false;
              for(const item of queue.splice(0,16))send(item);
            };
            // The destination has an opaque origin, hence "*". The port is
            // transferred only to our own newly created iframe, and the init
            // payload has only the public counter and fixed scenario.
            try{frame.contentWindow.postMessage({type:'hm-analytics-init-v1',
              counterId:String(id),scenario:pageKind(win.location)},'*',[channel.port2]);}
            catch{try{channel.port2.close();}catch{}fail();}
          };
          frame.onerror=fail;
          timer=win.setTimeout(fail,10000);
          frame.src=FRAME;
          doc.body.appendChild(frame);
        }catch{fail();}
      };
      if(doc.body)mount();
      else if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',mount,{once:true});
      else fail();
    }
    function stop(){
      onceKeys.clear();
      // Removing the opaque frame also removes the SDK. No reload, retry,
      // or wait in the purchase flow. Sent events cannot be withdrawn.
      if(attempted)failed=true;
      dispose();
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
        if(!permittedNow()||failed)return false;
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
  if(typeof module==='object'&&module.exports)module.exports={create,configured,pageKind,safeParams,ORIGIN,FRAME};
  else root.HvostMetrika=create(root);
})(typeof window!=='undefined'?window:globalThis);
