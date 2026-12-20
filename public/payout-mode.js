(function(global){
  'use strict';
  var paths={partner:'/api/partners/me/payout-mode',owner:'/api/owner/me/payout-mode'};
  function markup(role,pref,options){
    var admin=!!(options&&options.admin);
    if(!Object.prototype.hasOwnProperty.call(paths,role)||(pref&&pref.available===false))return '';
    var instant=pref&&pref.mode==='yookassa';
    var mask=instant&&/^•••• [0-9]{4}$/.test(pref.wallet_masked||'')?pref.wallet_masked:'';
    var id=(admin?'hm-admin-payout-mode-':'hm-payout-mode-')+role;
    return '<form data-hm-payout-mode="'+role+'" style="border:1px solid #d5ded8;border-radius:12px;padding:12px;margin:10px 0 16px;">'+
      '<div style="font-weight:600;margin-bottom:8px;">'+(admin?'Режим выплат партнёра · суперадминистратор':'Когда получать вознаграждение')+'</div>'+
      '<label for="'+id+'" style="display:block;font-size:.85em;margin-bottom:4px;">Режим выплат</label>'+
      '<select id="'+id+'" name="mode" style="box-sizing:border-box;width:100%;padding:10px;border:1px solid #bdc9c0;border-radius:8px;font:inherit;background:#fff;">'+
      '<option value="accumulate"'+(!instant?' selected':'')+'>Накапливать вознаграждение</option>'+
      '<option value="yookassa"'+(instant?' selected':'')+'>Моментально через ЮKassa (ЮMoney)</option></select>'+
      '<div data-hm-wallet-fields'+(instant?'':' hidden')+' style="margin-top:10px;">'+
      '<label data-hm-wallet-label for="'+id+'-wallet" style="display:block;font-size:.85em;">'+(admin?'Кошелёк ЮMoney получателя':'Номер вашего кошелька ЮMoney')+(mask?' (сохранён '+mask+')':'')+'</label>'+
      '<input id="'+id+'-wallet" name="wallet" type="text" inputmode="numeric" maxlength="16" autocomplete="off" placeholder="'+(mask?'Новый номер, если нужно изменить':'41001…')+'" style="box-sizing:border-box;width:100%;padding:10px;margin:5px 0;border:1px solid #bdc9c0;border-radius:8px;font:inherit;">'+
      '<label style="display:flex;align-items:flex-start;gap:8px;font-size:.82em;line-height:1.45;"><input name="wallet_confirmed" type="checkbox"'+(!admin&&instant&&mask?' checked':'')+'> '+(admin?'Получено согласие партнёра на моментальные выплаты; указанный кошелёк принадлежит получателю.':'Подтверждаю, что кошелёк принадлежит мне; выбираю автоматические выплаты после подключения рабочего шлюза.')+'</label>'+
      '</div>'+
      '<p style="font-size:.82em;line-height:1.5;margin:10px 0;">Сейчас тестовый режим. Реальные деньги продолжают накапливаться до подключения рабочего шлюза. Ранее накопленные суммы не отправляются автоматически.</p>'+
      '<button type="submit" style="box-sizing:border-box;width:100%;padding:10px;background:#245b42;color:#fff;border:0;border-radius:8px;font:inherit;font-weight:600;">Сохранить режим выплат</button>'+
      '<p data-hm-payout-status role="status" aria-live="polite" style="font-size:.82em;margin:8px 0 0;"></p></form>';
  }
  function change(form){
    if(!form)return;
    var fields=form.querySelector('[data-hm-wallet-fields]');
    var select=form.elements.mode;
    if(fields&&select)fields.hidden=select.value!=='yookassa';
  }
  async function submit(form,request,isCurrent,onSaved,options){
    var admin=!!(options&&options.admin);
    if(!form||!isCurrent())return;
    var role=form.dataset.hmPayoutMode,path=paths[role];
    if(!Object.prototype.hasOwnProperty.call(paths,role))return;
    var button=form.querySelector('button[type="submit"]'),status=form.querySelector('[data-hm-payout-status]');
    if(!button||!status||button.disabled)return;
    var mode=form.elements.mode.value,body={mode:mode};
    if(mode==='yookassa'){
      body.wallet=form.elements.wallet.value.trim();
      var confirmed=form.elements.wallet_confirmed.checked===true;
      if(!confirmed){status.textContent=admin?'Подтвердите согласие и принадлежность кошелька получателю.':'Подтвердите, что кошелёк принадлежит вам.';return;}
      if(admin)body.partner_consent_confirmed=true;else body.wallet_confirmed=true;
      if(body.wallet&&!/^41001[0-9]{7,11}$/.test(body.wallet)){status.textContent='Проверьте номер кошелька ЮMoney.';return;}
    }
    button.disabled=true;status.textContent='Сохраняем…';
    try{
      var result=await request(path,body);
      if(!isCurrent()||!form.isConnected)return;
      var pref=result.payout_preference;
      if(!pref)throw Error('Не удалось подтвердить сохранение');
      var parent=form.parentNode,holder=document.createElement('div');
      holder.innerHTML=markup(role,pref,options);
      var next=holder.firstElementChild;
      if(!parent||!next)return;
      if(onSaved)onSaved(pref);
      parent.replaceChild(next,form);
      next.querySelector('[data-hm-payout-status]').textContent=pref.mode==='yookassa'?
        '✅ Выбор ЮKassa сохранён. Пока выплаты накапливаются.':'✅ Вознаграждение будет накапливаться.';
    }catch(e){if(isCurrent()&&form.isConnected)status.textContent=e.message||'Не удалось сохранить. Повторите попытку.';}
    finally{button.disabled=false;}
  }
  async function mount(container,role,request,isCurrent,options){
    if(!container||!isCurrent())return;
    var serial=(container._hmModeSerial||0)+1;container._hmModeSerial=serial;
    var valid=function(){return isCurrent()&&container.isConnected&&container._hmModeSerial===serial;};
    container.textContent='Загрузка режима выплат…';
    try{
      var result=await request(paths[role]);
      if(!valid())return;
      container.innerHTML=markup(role,result.payout_preference,options);
      container.onchange=function(e){var form=e.target.closest('form[data-hm-payout-mode]');if(form)change(form);};
      container.onsubmit=function(e){var form=e.target.closest('form[data-hm-payout-mode]');if(form){e.preventDefault();void submit(form,request,valid,undefined,options);}};
    }catch(e){if(valid())container.textContent='Не удалось загрузить режим выплат. Откройте раздел ещё раз.';}
  }
  global.HvostPayoutMode={markup:markup,change:change,submit:submit,mount:mount};
})(window);
