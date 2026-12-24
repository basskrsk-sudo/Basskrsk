/* Shared hosted checkout; legacy export and key retained for existing orders. */
(function(root){
  'use strict';
  var key='hm_android_payment_v1',savedPrefix=key+':saved:',dismissedPrefix=key+':dismissed:',maxAge=24*60*60*1000;
  function android(){return /Android/i.test(root.navigator&&root.navigator.userAgent||'');}
  function ios(){
    var n=root.navigator||{};
    return /iPhone|iPad|iPod/i.test(n.userAgent||'')||
      (n.platform==='MacIntel'&&Number(n.maxTouchPoints)>1);
  }
  // New orders in modern browsers use one hosted payment; legacy browser fallback remains.
  function hosted(){return !!(root.crypto&&typeof root.crypto.getRandomValues==='function');}
  function codeValid(code){return /^(TG|TMA)-\d{13}-[a-f0-9]{16}$/.test(String(code||''));}
  function newCode(prefix){
    return (prefix==='TMA'?'TMA':'TG')+'-'+Date.now()+'-'+Array.from(root.crypto.getRandomValues(new Uint8Array(8))).map(function(x){return x.toString(16).padStart(2,'0');}).join('');
  }
  function url(code){return codeValid(code)?'/pay.html?order='+encodeURIComponent(code):'';}
  // A separate key per opaque order code prevents one tab or checkout flow
  // from overwriting another unfinished purchase. The legacy pointer is
  // retained for compatibility. Only non-personal receipt hints persist.
  function read(store,k){try{return JSON.parse(store.getItem(k)||'null');}catch(_){return null;}}
  // A local dismissal is not a payment cancellation. Keep a short-lived
  // marker to suppress legacy pointers/snapshots in other open tabs.
  function wasDismissed(code){
    if(!codeValid(code))return false;
    function marked(store){
      if(!store)return false;
      var at=read(store,dismissedPrefix+code);
      if(Number.isFinite(at)&&at<=Date.now()+60000&&Date.now()-at<maxAge)return true;
      if(at!==null)try{store.removeItem(dismissedPrefix+code);}catch(_){}
      return false;
    }
    try{if(marked(root.localStorage))return true;}catch(_){}
    try{return marked(root.sessionStorage);}catch(_){return false;}
  }
  function clean(value){
    if(!value||!codeValid(value.code)||!['qr','catalog','miniapp'].includes(value.flow)||
      !Number.isFinite(value.at)||Date.now()-value.at>=maxAge||value.at>Date.now()+60000)return null;
    var v={code:value.code,flow:value.flow,at:value.at};
    if(typeof value.display_number==='string'&&/^ХМ-\d{5,16}$/.test(value.display_number))v.display_number=value.display_number;
    if(Number.isSafeInteger(value.amount)&&value.amount>0)v.amount=value.amount;
    if(value.retryable===true)v.retryable=true;
    if(value.missing===true){v.missing=true;delete v.retryable;}
    if(value.can_discard===true)v.can_discard=true;
    return v;
  }
  function orders(flow){
    var found=new Map();
    function collect(store){
      if(!store)return;
      var legacy=clean(read(store,key));
      if(legacy&&!found.has(legacy.code))found.set(legacy.code,legacy);
      for(var i=store.length-1;i>=0;i--){
        var k=store.key(i);if(!k)continue;
        if(k.indexOf(dismissedPrefix)===0){var at=read(store,k);if(!Number.isFinite(at)||at>Date.now()+60000||Date.now()-at>=maxAge)store.removeItem(k);continue;}
        if(k.indexOf(savedPrefix)!==0)continue;
        var v=clean(read(store,k));
        if(!v||k!==savedPrefix+v.code){store.removeItem(k);continue;}
        var old=found.get(v.code);
        if(!old||v.at>=old.at)found.set(v.code,v);
      }
    }
    try{collect(root.localStorage);}catch(_){}
    try{collect(root.sessionStorage);}catch(_){}
    return Array.from(found.values()).filter(v=>(!flow||v.flow===flow)&&!wasDismissed(v.code)).sort((a,b)=>b.at-a.at);
  }
  function saveRecord(value,writePointer){
    var v=clean(value);if(!v)return;
    var k=savedPrefix+v.code,record=JSON.stringify(v),pointer=JSON.stringify({code:v.code,flow:v.flow,at:v.at});
    try{
      root.localStorage.setItem(k,record);
      if(writePointer)root.localStorage.setItem(key,pointer);
      try{root.sessionStorage.removeItem(k);if(writePointer)root.sessionStorage.removeItem(key);}catch(_){}
    }catch(_){try{root.sessionStorage.setItem(k,record);if(writePointer)root.sessionStorage.setItem(key,pointer);}catch(_){}}
  }
  function remember(code,flow,body){
    if(!codeValid(code)||!['qr','catalog','miniapp'].includes(flow)||wasDismissed(code))return;
    var old=orders().find(v=>v.code===code),v={...old,code:code,flow:flow,at:Date.now()};
    if(body&&body.orderId===code&&Number.isSafeInteger(body.amount)&&body.amount>0)v.amount=body.amount;
    saveRecord(v,true);
    // Exact request stays in this tab only. Never persist bank URLs, phone,
    // address, credentials or cart contents in the new shared order list.
    try{if(body&&body.orderId===code)root.sessionStorage.setItem(key+':'+code,JSON.stringify(body));}catch(_){}
    refreshOrderButtons();
  }
  function pending(flow){return orders(flow)[0]||null;}
  function verifiedFlow(code,path){
    try{
      var u=new URL(path,root.location.origin);
      if(u.origin!==root.location.origin||u.searchParams.get('payment_return')!==code)return null;
      if(u.pathname==='/miniapp.html'&&code.indexOf('TMA-')===0)return 'miniapp';
      if(code.indexOf('TG-')!==0)return null;
      if(u.pathname==='/')return 'catalog';
      if(/^\/p\/[^/]+\/[^/]+\/?$/.test(u.pathname))return 'qr';
    }catch(_){}
    return null;
  }
  // The caller has received a response from the existing checkout/status
  // API. A page opened in another browser may remember a verified order too.
  function note(code,data){
    if(!codeValid(code)||!data||typeof data!=='object')return;
    if(data.paid===true||data.status==='paid'){clear(code);return;}
    // Do not resurrect a dismissed local record from an old tab or response.
    if(wasDismissed(code))return;
    var terminal=['failed','canceled','cancelled'].includes(data.status);
    var retryable=terminal&&codeValid(data.retry_order_code)&&data.retry_order_code!==code;
    if(terminal&&!retryable){clear(code);return;}
    var old=orders().find(v=>v.code===code);
    if(!old){
      var flow=(data.status==='pending'||retryable)&&verifiedFlow(code,data.return_path);
      if(!flow)return;
      remember(code,flow);
      old=orders().find(v=>v.code===code);
    }
    if(!old)return;
    if(typeof data.display_number==='string'&&/^ХМ-\d{5,16}$/.test(data.display_number))old.display_number=data.display_number;
    if(Number.isSafeInteger(data.amount)&&data.amount>0)old.amount=data.amount;
    if(retryable){old.retryable=true;delete old.missing;old.can_discard=data.retry_created===false;}
    if(data.status==='pending'){delete old.retryable;delete old.missing;delete old.can_discard;}
    saveRecord(old,false);refreshOrderButtons();
  }
  // Explicit API 404 is a missing lookup, NOT proof of no charge. Keep
  // the receipt and recovery snapshot until the buyer decides to dismiss it.
  function markMissing(code){
    var old=orders().find(v=>v.code===code);if(!old)return;
    old.missing=true;delete old.retryable;delete old.can_discard;
    saveRecord(old,false);refreshOrderButtons();
  }
  function canDiscard(code){
    var old=orders().find(v=>v.code===code);
    return !!old&&(old.missing===true||old.can_discard===true);
  }
  function discard(code,confirmed,fromList){
    if(confirmed!==true||!(fromList===true?orders().some(v=>v.code===code):canDiscard(code)))return false;
    // Keep an explicit marker across reloads. If storage is unavailable,
    // clear only this tab; no server changes or payment POST is performed.
    var k=dismissedPrefix+code,at=JSON.stringify(Date.now());
    try{root.localStorage.setItem(k,at);}catch(_){try{root.sessionStorage.setItem(k,at);}catch(_){}}
    function clearQr(store){
      for(var i=store.length-1;i>=0;i--){
        var key=store.key(i);if(!key||!(/^(hm_qr_pending_v1:|hvost_qr_payment:)/.test(key)))continue;
        var saved=read(store,key);if(saved&&saved.orderId===code)store.removeItem(key);
      }
    }
    try{clearQr(root.localStorage);}catch(_){}
    try{clearQr(root.sessionStorage);root.sessionStorage.removeItem('hvostmarket_success_'+code);}catch(_){}
    clear(code);return true;
  }
  function confirmDiscard(code){
    if(!canDiscard(code)||typeof root.confirm!=='function')return false;
    if(!root.confirm('Уберите заказ только если вы проверили банк и деньги за него не списаны. Запись исчезнет из этого браузера, но сам платёж не отменяется. Если деньги списаны, сохраните заказ и обратитесь в поддержку. Убрать запись?'))return false;
    return discard(code,true);
  }
  function snapshot(code){
    if(!codeValid(code)||wasDismissed(code))return null;
    try{var body=JSON.parse(root.sessionStorage.getItem(key+':'+code)||'null');return body&&body.orderId===code&&body.confirmationMode==='redirect'?body:null;}catch(_){return null;}
  }
  function clear(code){
    if(!codeValid(code))return;
    try{root.sessionStorage.removeItem(key+':'+code);root.sessionStorage.removeItem(savedPrefix+code);
      var s=read(root.sessionStorage,key);if(s&&s.code===code)root.sessionStorage.removeItem(key);}catch(_){}
    try{root.localStorage.removeItem(savedPrefix+code);
      var v=read(root.localStorage,key);if(v&&v.code===code)root.localStorage.removeItem(key);}catch(_){}
    refreshOrderButtons();
  }
  function go(code){var path=url(code);if(path)root.location.assign(path);}
  function followRetry(oldCode,nextCode,returnPath){
    if(!codeValid(oldCode)||!codeValid(nextCode)||oldCode===nextCode)return false;
    var path='/',point=null;
    try{var u=new URL(returnPath||'/',root.location.origin);if(u.origin===root.location.origin)path=u.pathname;
      var m=/^\/p\/([^/]+)\/[^/]+\/?$/.exec(path);if(m)point=decodeURIComponent(m[1]);}catch(_){}
    var previous=orders().find(v=>v.code===oldCode),body=snapshot(oldCode),flow=path==='/miniapp.html'?'miniapp':point?'qr':'catalog';
    function moveSaved(store,k){
      try{var saved=JSON.parse(store.getItem(k)||'null');
        if(saved&&saved.orderId===oldCode&&saved.body){
          saved.orderId=nextCode;saved.createdAt=Date.now();saved.body.orderId=nextCode;
          delete saved.body.physicalStockConfirmation;store.setItem(k,JSON.stringify(saved));
        }}catch(_){}
    }
    if(point){moveSaved(root.localStorage,'hm_qr_pending_v1:'+point);moveSaved(root.sessionStorage,'hvost_qr_payment:'+path);}
    try{var k='hvostmarket_success_'+oldCode,raw=root.sessionStorage.getItem(k),next='hvostmarket_success_'+nextCode;
      if(raw&&!root.sessionStorage.getItem(next)){var details=JSON.parse(raw);delete details.display_number;root.sessionStorage.setItem(next,JSON.stringify(details));root.sessionStorage.removeItem(k);}}catch(_){}
    if(body){body.orderId=nextCode;delete body.physicalStockConfirmation;}
    remember(nextCode,flow,snapshot(nextCode)||body);
    if(previous&&previous.amount)note(nextCode,{amount:previous.amount});
    clear(oldCode);go(nextCode);return true;
  }
  function allowEmergency(event,busy){var p=pending();if(busy||p){event?.preventDefault();if(!busy&&p)go(p.code);return false;}return true;}
  function external(code,tg){
    var path=url(code);if(!path)return false;
    var absolute=new URL(path,root.location.origin).href;
    if(tg&&typeof tg.openLink==='function'){
      try{tg.openLink(absolute);return true;}catch(_){}
    }
    root.location.assign(path);return true;
  }
  // This menu is local-only. No API read, polling or payment creation is
  // required for its badge or list. Opening a row uses the existing secure
  // handoff, which checks the current provider status before any payment.
  function refreshOrderButtons(){
    var doc=root.document;
    if(!doc||typeof doc.querySelectorAll!=='function')return;
    var buttons=doc.querySelectorAll('[data-hm-pending-orders]');
    if(!buttons.length)return;
    var count=orders().length;
    Array.from(buttons).forEach(function(button){
      button.hidden=!count;
      button.style.display=count?'inline-flex':'none';
      button.setAttribute('aria-label','Незавершённые заказы: '+count);
      var badge=button.querySelector('[data-hm-pending-count]');if(badge)badge.textContent=String(count);
    });
  }
  function openOrders(){
    var records=orders(),doc=root.document;
    if(!records.length){refreshOrderButtons();return;}
    if(!doc||!doc.body||typeof doc.createElement!=='function'){go(records[0].code);return;}
    var existing=doc.getElementById('hmPendingOrdersDialog');if(existing&&existing.open)return;
    var dialog=doc.createElement('dialog');
    if(typeof dialog.showModal!=='function'){go(records[0].code);return;}
    dialog.id='hmPendingOrdersDialog';
    dialog.setAttribute('aria-labelledby','hmPendingOrdersHeading');
    dialog.style.cssText='box-sizing:border-box;width:min(92vw,460px);max-height:85vh;overflow:auto;padding:20px;border:1px solid #dfe8dc;border-radius:16px;background:white;color:#163d31;margin:auto;font:16px/1.45 system-ui,sans-serif;box-shadow:0 12px 50px #0005';
    function add(parent,tag,text,style){
      var node=doc.createElement(tag);if(text!=null)node.textContent=text;
      if(style)node.style.cssText=style;parent.appendChild(node);return node;
    }
    var heading=add(dialog,'h2','Незавершённые заказы','font-size:21px;font-weight:800;margin:0 0 8px');heading.id='hmPendingOrdersHeading';
    add(dialog,'p','Заказы сохранены в этом браузере. Откройте заказ, чтобы проверить статус оплаты. Ненужный заказ можно удалить из списка после проверки банка.','font-size:14px;color:#51675c;margin:0 0 14px');
    var list=add(dialog,'div',null,'display:grid;gap:10px');
    records.forEach(function(record){
      var card=add(list,'div',null,'border:1px solid #dfe8dc;border-radius:12px;padding:12px');
      var time=new Date(record.at).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
      var number=record.display_number?'Заказ '+record.display_number:'Сохранённый заказ';
      add(card,'strong',number+(record.amount?' · '+record.amount.toLocaleString('ru-RU')+' ₽':''),'font-size:16px;display:block');
      add(card,'small',time,'color:#51675c;display:block;margin:4px 0 8px');
      if(record.missing)add(card,'p','Заказ не найден на сервере. Статус оплаты не подтверждён.','font-size:13px;color:#76511f;margin:6px 0');
      var a=add(card,'a',record.missing?'Проверить статус →':record.retryable?'Повторить оплату →':'Проверить и продолжить оплату →','display:block;text-align:center;padding:12px 8px;border-radius:10px;background:#0a4a38;color:white;font-size:15px;font-weight:700;text-decoration:none');
      a.href=url(record.code);a.rel='noreferrer';
      {
        var remove=add(card,'button','🗑 Удалить','width:100%;margin-top:8px;padding:10px;border:0;background:transparent;color:#76511f;font:600 14px system-ui;text-decoration:underline;cursor:pointer');
        remove.type='button';remove.addEventListener('click',function(){
          remove.disabled=true;
          var warning=add(card,'p','Проверьте банк: деньги не списаны? Удаляется только запись в браузере. Платёж не отменяется. Если деньги списаны или платёж ещё обрабатывается, сохраните заказ.','font-size:13px;color:#76511f;margin:8px 0');
          var yes=add(card,'button','Удалить запись','width:100%;padding:12px;border:1px solid #a34a40;border-radius:10px;background:white;color:#a34a40;font-weight:700');
          var no=add(card,'button','Оставить заказ','width:100%;padding:12px;border:0;background:white;color:#163d31');
          yes.type=no.type='button';
          no.addEventListener('click',function(){warning.remove();yes.remove();no.remove();remove.disabled=false;});
          yes.addEventListener('click',function(){
            if(!discard(record.code,true,true)){warning.textContent='Не удалось удалить запись. Обновите страницу.';return;}
            dialog.close();dialog.remove();if(orders().length)openOrders();
          });
        });
      }
    });
    var closeButton=add(dialog,'button','Закрыть','width:100%;margin-top:14px;padding:12px;border:1px solid #cfe3d2;border-radius:10px;background:#edf5ee;color:#0a4a38;font:700 15px system-ui;cursor:pointer');
    closeButton.type='button';closeButton.addEventListener('click',function(){dialog.close();});
    dialog.addEventListener('close',function(){dialog.remove();});
    doc.body.appendChild(dialog);dialog.showModal();
  }
  function bindOrderButtons(){
    var doc=root.document;
    if(!doc||typeof doc.addEventListener!=='function')return;
    doc.addEventListener('click',function(event){
      var button=event.target&&event.target.closest&&event.target.closest('[data-hm-pending-orders]');
      if(button){event.preventDefault();openOrders();}
    });
    if(typeof root.addEventListener==='function'){
      root.addEventListener('pageshow',refreshOrderButtons);
      root.addEventListener('storage',function(event){
        if(!event.key||event.key===key||event.key.indexOf(savedPrefix)===0||event.key.indexOf(dismissedPrefix)===0)refreshOrderButtons();
      });
    }
    doc.addEventListener('visibilitychange',function(){if(!doc.hidden)refreshOrderButtons();});
    refreshOrderButtons();
  }
  root.HvostAndroidPayment={android:android,ios:ios,hosted:hosted,allowEmergency:allowEmergency,codeValid:codeValid,newCode:newCode,url:url,remember:remember,pending:pending,orders:orders,note:note,snapshot:snapshot,clear:clear,markMissing:markMissing,canDiscard:canDiscard,discard:discard,confirmDiscard:confirmDiscard,wasDismissed:wasDismissed,go:go,followRetry:followRetry,external:external,openOrders:openOrders,refreshOrderButtons:refreshOrderButtons};
  bindOrderButtons();
})(window);
