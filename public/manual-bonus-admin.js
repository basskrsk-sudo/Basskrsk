// One administrator form for Telegram, MAX and the full cabinet.
// No background requests; all writes use the same guarded server ledger.
(function(global){
  'use strict';
  const base='/api/payout-reports/manual-bonuses';
  const money=n=>Number(n||0).toLocaleString('ru-RU')+' ₽';
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  function requestKey(){
    if(global.crypto.randomUUID)return global.crypto.randomUUID();
    return Array.from(global.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  }
  function open(config){
    if(!config?.root||!config.isValid?.()||typeof config.request!=='function')return;
    const root=config.root;
    root.innerHTML='<section class="work-surface" style="max-width:760px;margin:0 auto;padding:16px;box-sizing:border-box">'+
      '<button class="work-secondary row-btn" type="button" data-mb="back">← Назад</button>'+
      '<h2 style="margin:16px 0 8px">Бонус от компании</h2>'+
      '<p class="work-note">Ручное начисление вознаграждения. Не создаёт заказ, не меняет выручку и остатки, не переводит деньги.</p>'+
      '<form data-mb="form" style="display:grid;gap:12px;margin:16px 0">'+
      '<label>Получатель<select data-mb="role" class="work-register-input" style="display:block;width:100%;padding:10px"><option value="partner">Грумер</option><option value="owner">Владелец салона</option></select></label>'+
      '<label>Поиск по ФИО, салону или коду<input data-mb="search" class="work-register-input" type="search" autocomplete="off" placeholder="Например, Дог Стиль" style="display:block;width:100%;box-sizing:border-box;padding:10px"></label>'+
      '<label>Партнёр<select data-mb="recipient" class="work-register-input" required style="display:block;width:100%;padding:10px"></select></label>'+
      '<p data-mb="balance" class="work-note" style="margin:0"></p>'+
      '<label>Сумма вознаграждения, ₽<input data-mb="amount" class="work-register-input" type="number" inputmode="numeric" min="1" max="1000000" step="1" required style="display:block;width:100%;box-sizing:border-box;padding:10px"></label>'+
      '<label>Причина<textarea data-mb="reason" class="work-register-input" minlength="3" maxlength="500" required rows="3" placeholder="Компенсация за несостоявшуюся продажу" style="display:block;width:100%;box-sizing:border-box;padding:10px"></textarea></label>'+
      '<button data-mb="submit" class="work-primary row-btn" type="submit" disabled>Начислить вознаграждение</button>'+
      '<p data-mb="status" role="status" aria-live="polite" style="margin:0;white-space:pre-wrap"></p></form>'+
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h3>История ручных начислений</h3><button data-mb="refresh" class="work-secondary row-btn" type="button">Обновить</button></div>'+
      '<div data-mb="history" aria-live="polite"></div></section>';
    const get=name=>root.querySelector('[data-mb="'+name+'"]');
    const form=get('form'),role=get('role'),search=get('search'),recipient=get('recipient'),amount=get('amount'),reason=get('reason');
    const status=get('status'),history=get('history'),balance=get('balance'),back=get('back'),refresh=get('refresh'),submit=get('submit');
    let all=[],entries=[],loading=true,busy=false,epoch=0,attempt=null,chosen=null,selectionValid=false;
    role.value=config.role==='owner'?'owner':'partner';
    function valid(){return form.isConnected&&config.isValid();}
    function setStatus(s){if(valid())status.textContent=s;}
    function controls(){
      if(!valid())return;
      role.disabled=search.disabled=recipient.disabled=refresh.disabled=loading||busy;
      amount.disabled=reason.disabled=busy;
      back.disabled=busy;
      submit.disabled=loading||busy||!chosen||!selectionValid;
      history.querySelectorAll('button').forEach(b=>b.disabled=busy||loading||!selectionValid);
    }
    function selected(){return all.find(r=>r.role===role.value&&String(r.id)===recipient.value)||null;}
    function renderOptions(preferred){
      const term=search.value.trim().toLocaleLowerCase('ru-RU');
      const rows=all.filter(r=>r.role===role.value&&[r.full_name,r.point_name,r.code].join(' ').toLocaleLowerCase('ru-RU').includes(term));
      recipient.innerHTML='<option value="">— Выберите получателя —</option>'+rows.map(r=>'<option value="'+esc(r.id)+'">'+esc(r.full_name+' · '+(r.point_name||'Без точки')+(r.code?' · '+r.code:''))+'</option>').join('');
      if(rows.some(r=>String(r.id)===String(preferred)))recipient.value=String(preferred);
    }
    async function api(url,body){
      if(!valid())throw new Error('Сессия администратора завершена');
      return config.request(url,body);
    }
    async function loadHistory(){
      if(!valid())return;
      const n=++epoch;
      chosen=selected();entries=[];selectionValid=false;
      history.textContent=chosen?'Загружаем начисления…':'Выберите получателя.';
      balance.textContent='';controls();
      if(!chosen)return;
      const target=chosen;
      try{
        const data=await api(base+'?role='+encodeURIComponent(target.role)+'&recipient_id='+encodeURIComponent(target.id));
        if(!valid()||n!==epoch)return;
        entries=Array.isArray(data.history)?data.history:[];
        // The server returns the total across all pending rows, not just displayed history.
        balance.textContent='Ручные бонусы к выплате: '+money(data.pending_total);
        history.innerHTML=entries.length?entries.map((b,i)=>{
          const state=b.voided_at?'Отменён':b.paid_at?'Выплачен':'К выплате';
          const pending=!b.voided_at&&!b.paid_at;
          return '<div class="work-row" style="display:block;border-bottom:1px solid #d5ded8;padding:12px 0">'+
            '<div style="display:flex;justify-content:space-between;gap:10px"><strong>'+money(b.amount)+'</strong><b>'+state+'</b></div>'+
            '<p style="white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0">'+esc(b.reason)+'</p>'+
            '<small>'+esc(b.accrued_at)+' UTC · '+esc(b.created_by_admin_login||'Администратор')+'</small>'+
            (b.voided_at?'<p class="work-note">'+esc(b.void_reason||'')+'</p>':'')+
            (b.paid_at?'<p class="work-note">Перевод зафиксирован: '+esc(b.paid_at)+' UTC</p>':'')+
            (pending?'<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button type="button" class="work-secondary row-btn" data-mb-void="'+i+'">Отменить начисление</button><button type="button" class="work-secondary row-btn" data-mb-paid="'+i+'">Зафиксировать перевод</button></div>':'')+'</div>';
        }).join(''):'<p class="work-note">Ручных начислений пока нет.</p>';
        selectionValid=true;controls();
      }catch(error){if(valid()&&n===epoch){history.textContent=error.message;controls();}}
    }
    async function loadRecipients(preferred){
      if(!valid()||busy)return;
      loading=true;selectionValid=false;chosen=null;++epoch;controls();
      setStatus('Загружаем получателей…');
      try{
        const data=await api(base+'/recipients');
        if(!valid())return;
        all=Array.isArray(data.recipients)?data.recipients:[];
        renderOptions(preferred);setStatus('');
        await loadHistory();
      }catch(error){setStatus(error.message);}
      finally{loading=false;controls();}
    }
    role.addEventListener('change',()=>{search.value='';renderOptions();loadHistory();});
    search.addEventListener('input',()=>{const prev=recipient.value;renderOptions(prev);loadHistory();});
    recipient.addEventListener('change',loadHistory);
    refresh.addEventListener('click',()=>loadRecipients(recipient.value));
    back.addEventListener('click',()=>{if(valid()&&!busy)config.onBack?.();});
    form.addEventListener('submit',async e=>{
      e.preventDefault();
      if(!valid()||loading||busy||!chosen||!selectionValid)return;
      const target=chosen,n=Number(amount.value),why=reason.value.trim();
      if(!Number.isSafeInteger(n)||n<1||n>1000000||why.length<3||why.length>500){setStatus('Укажите сумму в целых рублях и причину (3–500 символов).');return;}
      if(!global.confirm('Начислить '+money(n)+' получателю '+target.full_name+'? Это не перевод денег.'))return;
      const signature=JSON.stringify([target.role,target.id,n,why]);
      if(!attempt||attempt.signature!==signature)attempt={signature,key:requestKey()};
      busy=true;controls();
      try{
        const result=await api(base,{role:target.role,recipient_id:target.id,amount:n,reason:why,request_key:attempt.key});
        attempt=null;
        if(!valid())return;
        amount.value='';reason.value='';
        await loadHistory();
        setStatus('Начисление №'+result.bonus.id+' сохранено. '+money(n)+' добавлено к выплате.');
      }catch(error){setStatus(error.message+' · Перед повтором проверьте историю. Повтор той же операции использует прежний ключ.');}
      finally{busy=false;controls();}
    });
    history.addEventListener('click',async e=>{
      const button=e.target.closest('button[data-mb-void],button[data-mb-paid]');
      if(!button||!valid()||busy||loading||!chosen||!selectionValid)return;
      const cancel=button.hasAttribute('data-mb-void'),b=entries[Number(cancel?button.dataset.mbVoid:button.dataset.mbPaid)];
      if(!b||b.voided_at||b.paid_at)return;
      const target=chosen;
      const body={role:target.role,recipient_id:target.id,manual_bonus_id:b.id,expected_amount:b.amount};
      if(cancel){
        const why=global.prompt('Причина отмены начисления №'+b.id+':');
        if(why===null)return;
        if(why.trim().length<3||why.trim().length>500){setStatus('Укажите причину отмены (3–500 символов).');return;}
        body.reason=why.trim();
        if(!global.confirm('Отменить невыплаченный бонус '+money(b.amount)+'?'))return;
      }else{
        if(!global.confirm('Подтвердите: '+money(b.amount)+' уже фактически переведены получателю '+target.full_name+'. Эта операция только фиксирует состоявшийся перевод.'))return;
        body.confirm_transferred=true;
        const method=global.prompt('Фактический способ: sbp (СБП), card (карта), bank_account (счёт), cash (наличные), mobile_balance (мобильная связь). Пусто — не указан.','');
        if(method===null)return;
        if(method&&!['sbp','card','bank_account','cash','mobile_balance'].includes(method.trim())){setStatus('Неизвестный способ выплаты.');return;}
        body.payout_method=method.trim()||null;
      }
      busy=true;controls();
      try{
        await api(base+(cancel?'/void':'/paid'),body);
        await loadHistory();
        setStatus(cancel?'Начисление отменено.':'Перевод зафиксирован.');
      }catch(error){setStatus(error.message);}
      finally{busy=false;controls();}
    });
    return loadRecipients(config.recipientId);
  }
  global.HvostManualBonuses={open};
})(window);
