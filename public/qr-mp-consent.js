(function(root){
 'use strict';
 const ORIGIN='https://xn--80adktilqfjfx.xn--p1ai';
 const KEY='hm_qr_mp_consent_v1';
 function create(win,settings=win.HvostAnalyticsSettings){
  const doc=win.document;
  let verified=false,serverAvailable=false;
  function eligible(){
   const l=win.location;
   return settings?.mode==='off'&&settings.mpQrShadow===true&&settings.firstCutoverUtc===''&&
    l?.origin===ORIGIN&&!l.search&&!l.hash&&/^\/p\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\/?$/.test(l.pathname)&&!/\d{10,}/.test(l.pathname);
  }
  function remembered(){
   try{return win.localStorage.getItem(KEY)==='yes';}catch{return false;}
  }
  function allowed(){
   return verified&&eligible()&&serverAvailable&&remembered();
  }
  function draw(){
   try{
    const box=doc.querySelector('[data-hm-qr-mp-consent]');
    if(!box)return;
    box.hidden=!verified||!eligible()||(!serverAvailable&&!remembered());
    if(box.hidden)return;
    box.textContent='';
    const text=doc.createElement('span');
    text.textContent=!serverAvailable?'Пилот QR-аналитики сейчас не активен. Сохранено разрешение. ':
      allowed()?'Статистика QR-просмотров разрешена. ':'Необязательная статистика QR-просмотров в Яндекс Метрике. ';
    box.appendChild(text);
    function button(label,value){
     const b=doc.createElement('button');b.type='button';b.textContent=label;
     b.addEventListener('click',()=>set(value));box.appendChild(b);
    }
    if(remembered())button('Отключить',false);
    else{button('Разрешить',true);button('Не разрешать',false);}
    const info=doc.createElement('span');
    info.textContent=' Выбор действует для последующих новых QR-просмотров. Передаются публичные ID товара и точки, факт просмотра и псевдоним визита. Покупка доступна без разрешения.';
    box.appendChild(info);
   }catch{}
  }
  function set(value){
   if(!verified||!eligible()||(value===true&&!serverAvailable))return false;
   try{win.localStorage.setItem(KEY,value===true?'yes':'no');}catch{return false;}
   draw();return true;
  }
  function render(available=false){verified=true;serverAvailable=available===true;draw();}
  return Object.freeze({allowed,render,set});
 }
 if(typeof module==='object'&&module.exports)module.exports={create,KEY,ORIGIN};
 else root.HvostQrMpConsent=create(root);
})(typeof window!=='undefined'?window:globalThis);
