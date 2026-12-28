/* Standalone handoff page works even when the bank opens a different browser. */
(function(){
  'use strict';
  var el=function(id){return document.getElementById(id);};
  var code=new URLSearchParams(location.search).get('order');
  var valid=window.HvostAndroidPayment.codeValid(code);
  var busy=false,finished=false,lastCheck=0,left=false,missing=false,queuedCheck=false;
  var activeBankLink=null,verifiedDeadline=null;
  var retryMode=null,retryTarget=null,retryCreated=false,retryPath=null;
  var countdown=window.HvostPaymentCountdown&&window.HvostPaymentCountdown.create();
  // Only explicit validation failures known to occur before creating a payment.
  var editCodes=['ORDER_TOTAL_CHANGED','PERSONAL_PROMO_CHANGED','FIRST_PURCHASE_PROMO_INVALID','STOCK_UNAVAILABLE','STOCK_CONFIRMATION_REQUIRED','VARIANT_NOT_FOUND','VARIANT_INACTIVE','POINT_UNAVAILABLE','ADVISOR_SELECTION_ERROR','ADVISOR_SELECTION_REQUIRED','PARTNER_POINT_MISMATCH','INVALID_QUANTITY','INVALID_CATALOG_PRICE','AMBIGUOUS_VARIANT','EMPTY_CART','TOO_MANY_LINES','CUSTOM_ITEM_NOT_ALLOWED','INVALID_ORDER_TOTAL','SELF_ORDER_BONES_FORBIDDEN'];
  function show(id,on){var node=el(id);if(node)node.hidden=!on;}
  // Pure presentation, including compatibility with an older cached pay.html.
  function progress(stage){el('handoffCheckoutSteps')?.setAttribute?.('data-hm-current',stage);}
  function showDirect(on){var node=el('directPage');if(node&&valid){node.href='/api/redirect-payment/'+encodeURIComponent(code)+'/direct';node.hidden=!on;}}
  function safePath(path){
    try{
      var u=new URL(path,location.origin);
      return u.origin===location.origin&&u.searchParams.get('payment_return')===code&&
        (u.pathname==='/'||u.pathname==='/miniapp.html'||/^\/p\/[^/]+\/[^/]+\/?$/.test(u.pathname))?u.pathname+u.search:null;
    }catch(_){return null;}
  }
  function editPath(body){
    var p=body.returnPath||'/';
    return /^\/(?:miniapp\.html|p\/[^/?#]+\/[^/?#]+\/?)?$/.test(p)?p:'/';
  }
  function clearRejected(body,p){
    // Only remove storage belonging to this exact rejected order; never clear the basket.
    function clearMatch(store,key){
      try{var v=JSON.parse(store.getItem(key)||'null');if(v&&v.orderId===code)store.removeItem(key);}catch(_){}
    }
    if(/^\/p\//.test(p)&&body.pointId!=null){
      try{clearMatch(window.localStorage,'hm_qr_pending_v1:'+String(body.pointId));}catch(_){}
      try{clearMatch(window.sessionStorage,'hvost_qr_payment:'+p);}catch(_){}
    }
    try{window.sessionStorage.removeItem('hvostmarket_success_'+code);}catch(_){}
    window.HvostAndroidPayment.clear(code);
  }
  function providerLink(url){
    try{var u=new URL(url);return u.protocol==='https:'&&!u.username&&!u.password?u.href:null;}catch(_){return null;}
  }
  async function request(url,method,headers){
    var ac=new AbortController(),timer=setTimeout(function(){ac.abort();},12000);
    try{var res=await fetch(url,{method:method||'GET',cache:'no-store',credentials:'same-origin',headers:headers||{},signal:ac.signal,referrerPolicy:'no-referrer'});
      return {status:res.status,data:await res.json()};}finally{clearTimeout(timer);}
  }
  // A URL is used only from the server-verified existing payment. Keep it
  // in this page's memory, not local/session storage or analytics.
  function bankLinkUsable(){
    return !!activeBankLink&&!finished&&(!countdown||countdown.remaining()!==0);
  }
  function canRetainBankLink(){
    return bankLinkUsable()&&!!countdown&&Number.isFinite(verifiedDeadline)&&countdown.remaining()>0;
  }
  function clearBankLink(){
    activeBankLink=null;verifiedDeadline=null;
    for(var id of ['payLink','bankTab']){
      el(id).href='';show(id,false);
    }
    show('copyBank',false);show('bankCopyValue',false);el('bankCopyValue').value='';
  }
  function setBankLink(link,data){
    activeBankLink=link;
    verifiedDeadline=Number.isFinite(data.payment_deadline_ms)?data.payment_deadline_ms:null;
    el('payLink').href=link;el('bankTab').href=link;
    show('payLink',true);show('bankTab',true);show('copyBank',true);showDirect(false);
  }
  function temporaryStatusFailure(){
    // Same exact payment, last verified active deadline, no second POST.
    // The provider decides whether this existing payment can still be paid.
    // No continuation after expiry, explicit 404, mismatch or terminal status.
    if(!canRetainBankLink())return false;
    progress('check');
    el('title').textContent='Не удалось обновить статус';
    el('message').textContent='Можно открыть ранее полученную ссылку на этот же платёж до истечения времени. Если деньги уже списаны, не платите повторно — проверьте статус. Если основная кнопка оплаты не сработала, откройте оплату в новой вкладке или скопируйте ссылку.';
    return true;
  }
  function stopCountdown(){
    if(countdown)countdown.stop();
    show('paymentCountdown',false);show('paymentExpiredHint',false);
  }
  function showExpired(data){
    progress('check');
    clearBankLink();showDirect(false);show('recover',false);
    // A cached client/server may omit this flag; the existing resume POST
    // still independently verifies the same payment before reopening.
    var blocked=!!data&&(data.can_resume_existing===false||!!data.continuation_error);
    retryMode=blocked?null:'expired';retryTarget=null;
    show('retry',!blocked);el('retry').textContent='Продолжить этот платёж';
    show('paymentExpiredHint',true);
    el('paymentExpiredHint').textContent=blocked?
      'Время на оплату истекло. Сначала проверьте статус этого же заказа.':
      'Время на оплату истекло — нажмите «Продолжить этот платёж».';
    el('title').textContent='Время резерва истекло';
    el('message').textContent=blocked?
      'Пока не удалось подтвердить возможность продолжения. Нажмите «Проверить оплату». Если деньги списаны, не платите повторно. Новый заказ не создавайте.':
      'Проверим прежний платёж в ЮKassa и, если он ещё действителен, откроем его снова. Если деньги списаны, новый платёж не создаётся.';
  }
  function startCountdown(data){
    if(!countdown)return;
    countdown.start(data,function(seconds,formatted){
      el('paymentCountdownValue').textContent=formatted;
      el('paymentCountdown').className='payment-countdown'+(seconds<=60?' urgent':'');
      show('paymentCountdown',true);
      if(seconds===0)showExpired(data.reservation_expired===true?data:null);
    },function(){
      if(document.hidden){left=true;return;}
      // One extra reconciliation at expiry, never a cancellation or new POST.
      check(true,true);
    });
  }
  function error(message){
    progress('unknown');
    stopCountdown();
    retryMode=null;show('retry',false);show('dismissOrder',false);
    clearBankLink();showDirect(valid);show('recover',false);show('result',false);
    el('title').textContent='Не удалось подтвердить статус';
    el('message').textContent=message;
    show('check',valid);show('browserHelp',valid);show('vpnNotice',valid);
  }
  function render(data){
    // A provider read failed, but the server still confirms this same
    // pending reservation and unchanged deadline. Keep the existing link
    // only until its original deadline, never extend the timer on failure.
    if(data.status==='pending'&&data.paid!==true&&data.reservation_expired!==true&&
       data.continuation_error==='provider_unavailable'&&data.payment_deadline_ms===verifiedDeadline&&
       Number.isFinite(data.server_now_ms)&&data.server_now_ms<verifiedDeadline&&temporaryStatusFailure())return;
    window.HvostAndroidPayment.note?.(code,data);
    stopCountdown();
    clearBankLink();
    missing=false;retryMode=null;retryTarget=null;retryCreated=false;retryPath=null;show('retry',false);show('dismissOrder',false);el('recover').textContent='Восстановить этот платёж';
    var path=safePath(data.return_path),link=providerLink(data.confirmation_url);
    show('amount',Number.isSafeInteger(data.amount)&&data.amount>0);
    if(!el('amount').hidden)el('amount').textContent=data.amount.toLocaleString('ru-RU')+' ₽';
    el('orderNumber').textContent='Заказ '+(data.display_number||code);
    show('payLink',false);show('recover',false);show('result',false);
    show('vpnNotice',data.paid!==true);show('check',true);show('browserHelp',true);show('emergencyLink',false);showDirect(data.status==='pending'&&data.reservation_expired!==true&&data.continuation_error!=='payment_mismatch');
    if(data.paid===true||['failed','canceled','cancelled'].indexOf(data.status)>=0){
      finished=true;
      retryTarget=!data.paid&&window.HvostAndroidPayment.codeValid(data.retry_order_code)&&data.retry_order_code!==code?data.retry_order_code:null;
      retryCreated=!!retryTarget&&data.retry_created===true;retryPath=path;
      if(retryTarget){retryMode='canceled';el('retry').textContent=retryCreated?'Продолжить повторную оплату':'Повторить оплату';show('retry',true);show('dismissOrder',data.retry_created===false&&window.HvostAndroidPayment.canDiscard?.(code));}
      else window.HvostAndroidPayment.clear(code);
      showDirect(false);show('emergencyLink',!data.paid&&!retryTarget&&data.emergency_allowed===true);show('emergencyHelp',!data.paid&&!retryTarget);
      show('hm-paid-mascot',data.paid===true);
      progress(data.paid===true?'paid':'failed');
      el('title').textContent=data.paid?'✅ Оплата подтверждена':'Платёж отменён';
      el('message').textContent=data.paid?'Оплата проверена на сервере. Откройте заказ, чтобы увидеть результат.':retryTarget?'Этот платёж не состоялся. Можно повторить оплату сохранённого заказа.':'Этот платёж не состоялся. Можно вернуться к покупке.';
      if(path&&!retryCreated){el('result').href=path;show('result',true);}
      show('check',false);show('browserHelp',false);show('foot',false);
      return;
    }
    progress(link&&data.status==='pending'&&data.reservation_expired!==true?'pay':data.status==='pending'?'check':'unknown');
    el('title').textContent=link?'Заказ готов к оплате':'Проверяем платёж';
    el('message').textContent=link?'На защищённой странице ЮKassa выберите СБП и свой банк или оплату картой. После оплаты вернитесь сюда.':
      'Подтверждения пока нет. Если вы уже оплатили в банке, не платите повторно — проверьте этот заказ.';
    if(link&&data.status==='pending'&&data.reservation_expired!==true){setBankLink(link,data);}
    else if(data.status==='pending'&&data.continuation_error){el('message').textContent='Пока не удалось получить ссылку ЮKassa. Нажмите «Проверить оплату». Новый заказ не создавайте.';}
    show('recover',data.can_recover===true&&!link&&data.reservation_expired!==true);
    if(data.reservation_expired===true)showExpired(data);
    startCountdown(data);
  }
  async function check(force,queueIfBusy){
    if(!valid||finished)return;
    if(busy){if(queueIfBusy)queuedCheck=true;return;}
    if(!force&&Date.now()-lastCheck<2000)return;
    busy=true;lastCheck=Date.now();el('check').disabled=true;el('recover').disabled=true;el('retry').disabled=true;
    el('check').textContent='Проверяем статус…';
    // Do not flicker or remove the valid bank link on focus/pageshow/online.
    // A pending check does not revoke a previously verified payment.
    if(!canRetainBankLink())clearBankLink();
    show('recover',false);
    try{
      var result=await request('/api/order-payment-status/'+encodeURIComponent(code));
      if(result.status===404){
        missing=true;
        window.HvostAndroidPayment.markMissing?.(code);
        var original=window.HvostAndroidPayment.snapshot(code);
        error(original?'Заказ пока не найден. Возможно, создание ещё не завершилось. Можно повторить запрос с тем же номером заказа.':
          'Заказ пока не найден, а данные покупки остались в исходной вкладке. Вернитесь туда (в том числе в Telegram) и откройте оплату в ней. Если вы уже оплатили, не создавайте новый заказ — проверьте статус ещё раз.');
        showDirect(false);show('emergencyHelp',false);
        show('dismissOrder',window.HvostAndroidPayment.canDiscard?.(code));
        if(original){el('recover').textContent='Повторить запрос этого заказа';show('recover',true);}
        return;
      }
      if(result.status!==200){
        if(([408,429].includes(result.status)||result.status>=500)&&temporaryStatusFailure())return;
        error('Не удалось получить статус. Повторите проверку этого заказа.');return;
      }
      render(result.data||{});
    }catch(_){if(!temporaryStatusFailure())error('Проверьте интернет и повторите проверку этого заказа.');}
    finally{
      busy=false;el('check').disabled=false;el('recover').disabled=false;el('retry').disabled=false;el('check').textContent='Проверить оплату';
      if(queuedCheck){queuedCheck=false;if(!finished)await check(true);}
    }
  }
  async function recover(){
    if(!valid||busy||finished)return;
    busy=true;el('recover').disabled=true;el('check').disabled=true;el('retry').disabled=true;
    var skipFollowup=false;
    try{
      if(missing){
        var body=window.HvostAndroidPayment.snapshot(code);
        if(!body)return;
        var headers={'Content-Type':'application/json'};
        if(Number(body.bonesUsed)>0){var token='';try{token=localStorage.getItem('taiga_customer_token')||'';}catch(_){}if(!token){el('message').textContent='Для оплаты косточками откройте исходную вкладку, в которой вы вошли в аккаунт.';skipFollowup=true;return;}headers.Authorization='Bearer '+token;}
        var ac=new AbortController(),timer=setTimeout(function(){ac.abort();},12000);
        try{var response,data;
          for(var round=0;round<4;round++){
            clearTimeout(timer);ac=new AbortController();timer=setTimeout(function(){ac.abort();},12000);
            response=await fetch('/api/create-payment',{method:'POST',headers:headers,body:JSON.stringify(body),cache:'no-store',signal:ac.signal});
            data=await response.json();clearTimeout(timer);
            if(response.ok||data.code!=='STOCK_CONFIRMATION_REQUIRED'||round===3)break;
            var next=await window.HvostPhysicalStock.resolve(data,body);
            if(!next)break;
            body=next;var pointer=window.HvostAndroidPayment.pending();
            window.HvostAndroidPayment.remember(code,pointer?pointer.flow:'qr',body);
            if(/^\/p\//.test(editPath(body))){
              try{var key='hm_qr_pending_v1:'+String(body.pointId),saved=JSON.parse(window.localStorage.getItem(key)||'null');
                if(saved&&saved.orderId===code){saved.body=body;window.localStorage.setItem(key,JSON.stringify(saved));}}catch(_){}
            }
          }
          if(!response.ok&&response.status>=400&&response.status<500&&editCodes.includes(data.code)){
            // Never discard a payment on a timeout, unknown error or existing order.
            var p=editPath(body);
            var probe=await request('/api/order-payment-status/'+encodeURIComponent(code));
            if(probe.status===404){
              clearRejected(body,p);finished=true;
              progress('form');
              el('title').textContent='Проверьте заказ';
              el('message').textContent=data.error||'Изменились условия заказа.';
              el('result').href=p;el('result').textContent='Вернуться к покупке →';
              show('result',true);show('recover',false);show('check',false);clearBankLink();show('foot',false);show('browserHelp',false);return;
            }
            if(probe.status===200){render(probe.data||{});skipFollowup=true;}
          }
        }finally{clearTimeout(timer);}
      }else await request('/api/redirect-payment/'+encodeURIComponent(code)+'/resume','POST');
    }
    catch(_){}
    finally{
      busy=false;el('recover').disabled=false;el('check').disabled=false;el('retry').disabled=false;
      var followup=queuedCheck||!skipFollowup;queuedCheck=false;
      if(followup&&!finished)await check(true);
    }
  }
  async function retry(){
    if(!valid||busy||!retryMode)return;
    if(retryMode==='expired'){await recover();return;}
    var target=retryTarget,path=retryPath;
    if(!target)return;
    if(retryCreated){window.HvostAndroidPayment.followRetry(code,target,path);return;}
    busy=true;el('retry').disabled=true;
    // The old return link must not start another purchase while the result
    // of this request is uncertain. Repeated clicks use the same successor.
    show('result',false);
    try{
      var token='';try{token=localStorage.getItem('taiga_customer_token')||'';}catch(_){}
      var r=await request('/api/redirect-payment/'+encodeURIComponent(code)+'/retry','POST',token?{Authorization:'Bearer '+token}:{});
      if([200,201,202].includes(r.status)){window.HvostAndroidPayment.followRetry(code,target,path);return;}
      var probe=await request('/api/order-payment-status/'+encodeURIComponent(target));
      if(probe.status===200){window.HvostAndroidPayment.followRetry(code,target,path);return;}
      if(probe.status===404&&r.status>=400&&r.status<500&&
        (editCodes.includes(r.data?.code)||r.data?.code==='RETRY_CHECKOUT_REQUIRED'||r.status===401)){
        el('message').textContent=r.data?.error||'Уточните данные покупки и попробуйте снова.';
        if(path){
          var p=new URL(path,location.origin).pathname,body=window.HvostAndroidPayment.snapshot(code)||{};
          if(!body.pointId&&/^\/p\//.test(p))body.pointId=decodeURIComponent(p.split('/')[2]);
          clearRejected(body,p);
          el('result').href=p;el('result').textContent='Вернуться к покупке →';show('result',true);
          retryMode=null;show('retry',false);
        }
      }else el('message').textContent=r.data?.error||'Не удалось проверить повторную оплату. Повторите проверку этого же заказа.';
    }catch(_){el('message').textContent='Связь прервалась. Нажмите «Повторить оплату» ещё раз — второй заказ не создастся.';}
    finally{busy=false;el('retry').disabled=false;}
  }
  el('check').onclick=function(){check(true);};el('recover').onclick=recover;el('retry').onclick=retry;
  el('dismissOrder').onclick=function(){
    if(busy||!window.HvostAndroidPayment.confirmDiscard?.(code))return;
    finished=true;queuedCheck=false;retryMode=null;retryTarget=null;stopCountdown();clearBankLink();
    for(var id of ['dismissOrder','recover','retry','check','browserHelp','vpnNotice','emergencyHelp','foot'])show(id,false);
    showDirect(false);
    progress('hidden');
    el('title').textContent='Заказ убран из списка';
    el('message').textContent='Удалена только запись в этом браузере. Платёж не отменён. Если обнаружите списание, обратитесь в поддержку.';
    var p='/';try{if(retryPath)p=new URL(retryPath,location.origin).pathname;}catch(_){}
    el('result').href=p;el('result').textContent='Вернуться в магазин →';show('result',true);
  };
  function followBankLink(event){
    if(countdown)countdown.refresh();
    if(!bankLinkUsable()){if(event)event.preventDefault();return;}
    // Native anchor navigation keeps the browser's real user gesture.
    // No async fetch, window.open or POST in the click handler.
    left=true;
  }
  el('payLink').onclick=followBankLink;
  el('bankTab').onclick=followBankLink;
  el('copyBank').onclick=async function(){
    if(countdown)countdown.refresh();
    if(!bankLinkUsable())return;
    var link=activeBankLink;
    try{await navigator.clipboard.writeText(link);}
    catch(_){if(bankLinkUsable()&&activeBankLink===link){el('bankCopyValue').value=link;show('bankCopyValue',true);el('bankCopyValue').focus();el('bankCopyValue').select();}}
  };
  el('copy').onclick=async function(){
    var url=new URL(window.HvostAndroidPayment.url(code),location.origin).href;
    try{await navigator.clipboard.writeText(url);el('copy').textContent='Ссылка скопирована';}
    catch(_){el('copyValue').value=url;show('copyValue',true);el('copyValue').focus();el('copyValue').select();}
  };
  // iOS may restore the tab without a full page load, including a fast bank return.
  function afterBankReturn(){if(document.hidden)return;if(countdown)countdown.refresh();if(!left)return;left=false;check(true,true);}
  document.addEventListener('visibilitychange',function(){if(document.hidden){left=true;return;}afterBankReturn();});
  window.addEventListener('focus',afterBankReturn);
  window.addEventListener('pageshow',function(e){if(e.persisted){left=false;check(true,true);}});
  window.addEventListener('pagehide',stopCountdown);
  window.addEventListener('online',function(){if(!document.hidden)check(true,true);});
  if(valid){
    var seed=null;try{seed=JSON.parse(el('paymentSeed')?.textContent||'null');}catch(_){}
    if(seed&&seed.order_code===code&&seed.status==='pending'&&seed.paid!==true&&providerLink(seed.confirmation_url)&&
      Number.isFinite(seed.server_now_ms)&&Number.isFinite(seed.payment_deadline_ms)&&seed.payment_deadline_ms>seed.server_now_ms){
      render(seed);
    }else{showDirect(true);check(true);}
  }else error('Ссылка на оплату некорректна. Откройте заказ из ХвостМаркета.');
})();
