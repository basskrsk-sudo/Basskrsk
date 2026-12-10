'use strict';
(function(){
  let candidate=null,busy=false;
  function el(id){return document.getElementById(id);}
  function setBusy(value){busy=value;el('reserve-import-check').disabled=value;el('reserve-import-submit').disabled=value||!candidate;}
  function reset(){candidate=null;el('reserve-import-details').textContent='';el('reserve-import-fields').hidden=true;el('reserve-import-rate').value='';el('reserve-import-stock').value='';el('reserve-import-unattributed').hidden=true;el('reserve-import-confirm-unattributed').checked=false;el('reserve-import-confirm-unattributed').required=false;el('reserve-import-submit').disabled=true;}
  async function request(url,body){
    const res=await authFetch(url,{method:'POST',body});
    const result=await res.json();
    if(!res.ok)throw Error(result.error||'Ошибка запроса');
    return result;
  }
  window.openReserveOrderImport=function(){
    if(!el('reserve-import-modal')){
      const modal=document.createElement('div');
      modal.id='reserve-import-modal';
      modal.style.cssText='display:none;position:fixed;inset:0;background:rgba(28,58,47,.5);align-items:center;justify-content:center;z-index:111;padding:1rem';
      modal.innerHTML='<form id="reserve-import-form" style="background:white;border-radius:14px;padding:1.2rem;width:min(600px,100%);max-height:90vh;overflow:auto">'+
        '<div style="display:flex;justify-content:space-between;gap:1rem"><h3>Импорт резервной продажи</h3><button type="button" class="row-btn" id="reserve-import-close">Закрыть</button></div>'+
        '<p>Только уже оплаченные резервные продажи. Деньги повторно не списываются.</p><button type="button" class="row-btn" id="reserve-import-batch-open">Найти и восстановить продажи за период</button>'+
        '<label>ID платежа ЮKassa<input id="reserve-import-payment" class="pm-input" required autocomplete="off"></label> '+
        '<button type="button" id="reserve-import-check" class="row-btn">Проверить платёж</button>'+
        '<p id="reserve-import-details" style="white-space:pre-wrap;overflow-wrap:anywhere"></p>'+
        '<div id="reserve-import-fields" hidden><label>Историческая ставка грумера, %<input class="pm-input" id="reserve-import-rate" type="number" min="0" max="100" step="0.01" required></label>'+
        '<label>Остатки<select class="pm-select" id="reserve-import-stock" required><option value="">Выберите после сверки</option><option value="deduct">Списать проданный товар</option><option value="already_accounted">Уже учтено — не списывать</option></select></label>'+
        '<div id="reserve-import-unattributed" hidden><p>В исходном платеже грумер не указан однозначно. Продажа будет внесена без назначения грумера и без его комиссии.</p><label><input id="reserve-import-confirm-unattributed" type="checkbox"> Подтверждаю импорт без назначения грумера (0%)</label></div>'+
        '<p>Телефон покупателя отсутствует. Клиентские косточки и дополнительные бонусы не изменяются.</p></div>'+
        '<p id="reserve-import-error" role="alert" style="color:#9B2335;white-space:pre-wrap"></p><button id="reserve-import-submit" type="submit" class="row-btn" disabled>Импортировать продажу</button></form>';
      document.body.appendChild(modal);
      el('reserve-import-close').onclick=()=>{if(!busy){modal.style.display='none';reset();}};
      el('reserve-import-batch-open').onclick=()=>{if(!busy){modal.style.display='none';reset();window.openReserveBatchImport();}};
      el('reserve-import-payment').oninput=()=>{reset();el('reserve-import-error').textContent='';};
      el('reserve-import-check').onclick=async()=>{
        reset();el('reserve-import-error').textContent='';
        const id=el('reserve-import-payment').value.trim();
        if(!id){el('reserve-import-error').textContent='Укажите ID платежа';return;}
        setBusy(true);el('reserve-import-payment').disabled=true;
        try{
          const p=await request('/api/orders/reserve-import/preview',{payment_id:id});
          candidate=p;
          const lines=[p.order_code+' — '+p.total+' ₽',new Date(p.created_at).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)',
            'Точка: '+p.point.name,'Грумер: '+(p.partner?.full_name||(p.attribution_needs_review?'не установлен в платеже':'без грумера')),
            'Текущая ставка: '+(p.partner?p.partner.commission_rate*100+'% (сверьте историческую)':'0%'),
            ...p.items.map(i=>i.name+' ('+i.weight+') × '+i.qty+' по '+i.price+' ₽; остаток '+i.stock),
            p.stock_sufficient?'Остатков достаточно':'Недостаточно остатков для списания. Сверьте факт.',
            'Чек: '+(p.receipt_registration||'статус неизвестен')];
          el('reserve-import-details').textContent=lines.join('\n');
          el('reserve-import-fields').hidden=false;
          el('reserve-import-rate').value=p.partner?'':'0';
          el('reserve-import-rate').readOnly=!p.partner;
          el('reserve-import-unattributed').hidden=!p.attribution_needs_review;
          el('reserve-import-confirm-unattributed').required=!!p.attribution_needs_review;
          el('reserve-import-stock').querySelector('[value=deduct]').disabled=!p.stock_sufficient;
        }catch(e){el('reserve-import-error').textContent=e.message;}
        finally{el('reserve-import-payment').disabled=false;setBusy(false);}
      };
      el('reserve-import-form').onsubmit=async event=>{
        event.preventDefault();
        if(busy||!candidate)return;
        const rate=el('reserve-import-rate').value,inventory=el('reserve-import-stock').value;
        if(!rate||!inventory)return;
        if(candidate.attribution_needs_review&&!el('reserve-import-confirm-unattributed').checked)return;
        if(!confirm('Импортировать '+candidate.total+' ₽, ставка '+rate+'%, '+(inventory==='deduct'?'со списанием':'без списания')+'?'))return;
        setBusy(true);el('reserve-import-payment').disabled=true;
        try{
          const result=await request('/api/orders/reserve-import',{payment_id:candidate.payment_id,fingerprint:candidate.fingerprint,inventory_mode:inventory,commission_percent:Number(rate),...(candidate.attribution_needs_review?{confirm_unattributed:true}:{})});
          modal.style.display='none';reset();
          if(typeof loadOrders==='function')await loadOrders();
          alert('Продажа '+result.order.display_number+' внесена.');
        }catch(e){reset();el('reserve-import-error').textContent=e.message;}
        finally{el('reserve-import-payment').disabled=false;setBusy(false);}
      };
    }
    el('order-recovery-modal').style.display='none';
    el('reserve-import-form').reset();reset();el('reserve-import-error').textContent='';el('reserve-import-modal').style.display='flex';
  };
  window.openReserveBatchImport=function(){
    if(el('reserve-batch-modal'))return;
    const modal=document.createElement('div');modal.id='reserve-batch-modal';
    modal.style.cssText='position:fixed;inset:0;background:rgba(28,58,47,.5);display:flex;align-items:center;justify-content:center;z-index:112;padding:1rem';
    const panel=document.createElement('div');panel.style.cssText='background:white;border-radius:14px;padding:1.2rem;width:min(760px,100%);max-height:90vh;overflow:auto';modal.appendChild(panel);
    panel.innerHTML='<div style="display:flex;gap:1rem;align-items:center;justify-content:space-between"><h3>Восстановление резервных продаж</h3><button type="button" class="row-btn" id="reserve-batch-close">Закрыть</button></div>'+
      '<p>Поиск успешных резервных оплат. Период до 24 часов, время Красноярска (UTC+7). Уже учтённые продажи не вносятся повторно.</p>'+
      '<label>С <input type="datetime-local" id="reserve-batch-from" class="pm-input" step="60"></label> <label>До <input type="datetime-local" id="reserve-batch-to" class="pm-input" step="60"></label> '+
      '<button type="button" class="row-btn" id="reserve-batch-search">Найти</button><div id="reserve-batch-results" style="margin:12px 0"></div>'+
      '<button type="button" class="row-btn" id="reserve-batch-preview" disabled>Проверить выбранные (до 5)</button><div id="reserve-batch-review"></div>'+
      '<p id="reserve-batch-status" role="status" style="white-space:pre-wrap;overflow-wrap:anywhere"></p><button type="button" class="row-btn" id="reserve-batch-apply" disabled>Внести выбранные продажи</button>';
    document.body.appendChild(modal);
    const local=ms=>new Date(ms+7*3600000).toISOString().slice(0,16);
    const end=Math.floor(Date.now()/60000)*60000;
    el('reserve-batch-from').value=local(end-86400000);el('reserve-batch-to').value=local(end);
    let running=false,entries=[],review=[];
    const resultBox=el('reserve-batch-results'),reviewBox=el('reserve-batch-review'),status=el('reserve-batch-status');
    const chosen=()=>entries.filter(e=>e.check?.checked).map(e=>e.row.paymentId);
    function controls(){
      for(const id of ['close','from','to','search'])el('reserve-batch-'+id).disabled=running;
      for(const e of entries)if(e.check)e.check.disabled=running;
      for(const e of review)for(const input of [e.rate,e.mode,e.confirm])if(input)input.disabled=running;
      el('reserve-batch-preview').disabled=running||chosen().length<1||chosen().length>5;
      el('reserve-batch-apply').disabled=running||!review.length;
    }
    function clearReview(){review=[];reviewBox.replaceChildren();controls();}
    function node(parent,tag,text){const n=document.createElement(tag);n.textContent=text;parent.appendChild(n);return n;}
    function label(parent,text,input){node(parent,'label',text+' ').appendChild(input);parent.appendChild(document.createElement('br'));return input;}
    const timestamp=s=>new Date(s+':00+07:00').toISOString().replace('.000Z','Z');
    const reasons={candidate:'Можно проверить',already_imported:'Уже учтена',conflict:'Расхождение с учётом',review_required:'Нужна отдельная сверка'};
    el('reserve-batch-close').onclick=()=>{if(!running)modal.remove();};
    for(const id of ['from','to'])el('reserve-batch-'+id).onchange=()=>{entries=[];resultBox.replaceChildren();clearReview();status.textContent='Период изменён. Выполните поиск.';};
    el('reserve-batch-search').onclick=async()=>{
      if(running)return;entries=[];resultBox.replaceChildren();clearReview();running=true;controls();status.textContent='Проверяем период…';
      try{
        const from=timestamp(el('reserve-batch-from').value),to=timestamp(el('reserve-batch-to').value);
        const r=await request('/api/orders/reserve-import/discover',{from,to});
        for(const row of r.rows){
          const line=node(resultBox,'div','');line.style.cssText='border-top:1px solid #ddd;padding:8px 0';
          const desc=[row.order||'Номер не определён',row.amount==null?'':row.amount+' ₽',new Date(row.createdAt).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'}),row.pointId||'',reasons[row.state]||'Нужна сверка'].filter(Boolean).join(' · ');
          let check=null;
          if(row.state==='candidate'){
            check=document.createElement('input');check.type='checkbox';check.onchange=()=>{clearReview();status.textContent=chosen().length>5?'Выберите не более 5 продаж.':'';};
            label(line,desc,check);
          }else node(line,'p',desc);
          if(row.reason)node(line,'small','Код сверки: '+row.reason);
          entries.push({row,check});
        }
        status.textContent='Найдено: '+r.rows.length+'. Выберите до 5 ещё не внесённых продаж.';
      }catch(e){entries=[];resultBox.replaceChildren();status.textContent=e.message;}finally{running=false;controls();}
    };
    el('reserve-batch-preview').onclick=async()=>{
      if(running)return;const ids=chosen();if(!ids.length||ids.length>5)return;
      clearReview();running=true;controls();status.textContent='Перепроверяем платежи и остатки…';
      try{
        const r=await request('/api/orders/reserve-import/batch-preview',{payment_ids:ids});
        for(const p of r.orders){
          const field=node(reviewBox,'fieldset','');field.style.cssText='margin:10px 0;padding:10px;border:1px solid #ccc';
          node(field,'legend',p.order_code+' — '+p.total+' ₽');
          node(field,'p',p.point.name+' · '+(p.partner?.full_name||'без грумера')+' · '+(p.receipt_registration||'статус чека неизвестен'));
          for(const i of p.items)node(field,'div',i.name+' '+i.weight+' × '+i.qty+' по '+i.price+' ₽; остаток '+i.stock);
          const rate=document.createElement('input');rate.type='number';rate.min='0';rate.max='100';rate.step='0.01';rate.value=p.partner?'':'0';rate.readOnly=!p.partner;
          label(field,p.partner?'Историческая ставка, % (текущая '+(p.partner.commission_rate*100)+'%)':'Ставка, %',rate);
          const mode=document.createElement('select');
          for(const [v,t] of [['','Выберите после сверки'],['deduct','Списать проданный товар'],['already_accounted','Уже списано — не списывать повторно']]){
            const op=document.createElement('option');op.value=v;op.textContent=t;op.disabled=v==='deduct'&&!p.stock_sufficient;mode.appendChild(op);
          }
          label(field,'Остатки',mode);
          let confirmBox=null;
          if(p.attribution_needs_review){confirmBox=document.createElement('input');confirmBox.type='checkbox';label(field,'Подтверждаю отсутствие установленного грумера, 0%',confirmBox);}
          review.push({p,rate,mode,confirm:confirmBox});
        }
        status.textContent='Проверьте исторические ставки и факт списания. Все выбранные продажи будут внесены одной транзакцией.';
      }catch(e){clearReview();status.textContent=e.message;}finally{running=false;controls();}
    };
    el('reserve-batch-apply').onclick=async()=>{
      if(running||!review.length)return;
      const orders=[];
      for(const e of review){
        if(!e.rate.value||!e.rate.checkValidity()||!e.mode.value||(e.confirm&&!e.confirm.checked)){
          status.textContent='Заполните ставку, режим остатков и необходимые подтверждения для каждой продажи.';return;
        }
        orders.push({payment_id:e.p.payment_id,fingerprint:e.p.fingerprint,commission_percent:Number(e.rate.value),inventory_mode:e.mode.value,...(e.confirm?{confirm_unattributed:true}:{})});
      }
      const amount=review.reduce((sum,e)=>sum+e.p.total,0);
      if(!confirm('Внести '+orders.length+' продаж на '+amount+' ₽ одной транзакцией с указанными ставками и списаниями?'))return;
      running=true;controls();status.textContent='Вносим продажи…';
      try{
        const r=await request('/api/orders/reserve-import/batch',{orders});
        entries=[];resultBox.replaceChildren();clearReview();
        status.textContent='Внесено: '+r.orders.map(o=>o.display_number+' ('+o.total+' ₽)').join(', ')+'. Повторите поиск для следующей группы.';
        if(typeof loadOrders==='function')try{await loadOrders();}catch{}
      }catch(e){
        entries=[];resultBox.replaceChildren();clearReview();status.textContent=e.message+' Повторите поиск периода: он покажет, какие оплаты уже учтены.';
      }finally{running=false;controls();}
    };
    controls();
  };
})();
