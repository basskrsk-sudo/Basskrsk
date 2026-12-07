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
        '<p>Только уже оплаченные резервные продажи. Деньги повторно не списываются.</p>'+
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
})();
