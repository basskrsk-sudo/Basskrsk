(function(root){
  'use strict';
  // Standard image counter only: no SDK, token, QR identifiers, retries,
  // analytics endpoint, or dependency on the payment flow.
  const ORIGIN='https://xn--80adktilqfjfx.xn--p1ai';
  const PIXEL='https://mc.yandex.ru/watch/115279045';
  const KEY='hm_qr_basic_metrika_consent_v1';
  function eligible(location){
    return location?.origin===ORIGIN&&!location.search&&!location.hash&&
      /^\/p\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/?$/.test(location.pathname)&&!/\d{10,}/.test(location.pathname);
  }
  function create(win){
    let verified=false,sent=false,beacon=null;
    const doc=win.document;
    function allowed(){try{return win.localStorage.getItem(KEY)==='yes';}catch{return false;}}
    function send(){
      if(sent||!verified||!eligible(win.location)||!allowed())return false;
      sent=true;
      try{
        beacon=new win.Image(1,1);
        // Only the site origin, never the actual QR route or payment URL.
        beacon.referrerPolicy='origin';
        beacon.src=PIXEL;
        return true;
      }catch{return false;}
    }
    function draw(){
      try{
        const box=doc.querySelector('[data-hm-qr-metrika-consent]');
        if(!box)return;
        box.hidden=!verified||!eligible(win.location);
        if(box.hidden)return;
        box.textContent=allowed()?'Необязательная статистика посещений разрешена. ':'Необязательная статистика посещений в Яндекс Метрике. ';
        function button(label,value){
          const b=doc.createElement('button');b.type='button';b.textContent=label;
          b.addEventListener('click',()=>set(value));box.appendChild(b);
        }
        if(allowed())button('Отключить',false);
        else{button('Разрешить',true);button('Не разрешать',false);}
        const info=doc.createElement('span');
        info.textContent=' Покупка доступна без разрешения. Метрика получает технические данные браузера; данные заказа не передаются.';
        box.appendChild(info);
      }catch{}
    }
    function set(value){
      if(!verified||!eligible(win.location))return false;
      try{win.localStorage.setItem(KEY,value===true?'yes':'no');}catch{return false;}
      if(value===true)send();
      draw();return true;
    }
    function markVerified(){verified=true;draw();send();}
    return Object.freeze({verified:markVerified,set});
  }
  if(typeof module==='object'&&module.exports)module.exports={create,eligible,KEY,PIXEL,ORIGIN};
  else root.HvostQrMetrika=create(root);
})(typeof window!=='undefined'?window:globalThis);
