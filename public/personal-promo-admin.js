(function(){
'use strict';
function open(options){
  var root=options.root,request=options.request,busy=false,nameDirty=false;
  if(!options.isValid())return;
  root.innerHTML='<section class="work-surface"><button type="button" class="work-back" id="friendsBack">← Назад</button><h2>🐾 Для своих −15%</h2><p class="work-note">Действующие грумеры, владельцы и рекомендатели подключаются автоматически при регистрации. Дополнительные номера можно добавить вручную. Грумеру комиссия не начисляется, ставка владельца сохраняется.</p><p id="friendsStatus" role="status" aria-live="polite">Проверяем права доступа…</p><div id="friendsControls" hidden><label class="work-register-label" for="friendsPhone">Мобильный телефон</label><input id="friendsPhone" class="work-register-input" type="tel" inputmode="tel" autocomplete="off" maxlength="30" placeholder="+7 999 123-45-67"><label class="work-register-label" for="friendsName">ФИО (необязательно)</label><input id="friendsName" class="work-register-input" type="text" autocomplete="off" maxlength="120" placeholder="Фамилия Имя Отчество"><p class="work-note">Для ручных номеров ФИО можно добавить или изменить отдельно, не меняя статус скидки. Имена партнёров берутся из их карточек.</p><button type="button" class="work-primary" id="friendsAdd">Добавить / включить скидку</button><button type="button" class="work-secondary" id="friendsSaveName">Сохранить ФИО</button><button type="button" class="work-secondary" id="friendsRemove">Отключить ручную скидку</button><h3>Привязанные номера</h3><button type="button" class="work-secondary" id="friendsRefresh">↻ Обновить список</button><div id="friendsRows"></div></div></section>';
  var section=root.firstElementChild,el=id=>section.querySelector('#'+id);
  function current(){return options.isValid()&&root.firstElementChild===section;}
  function status(s){if(current())el('friendsStatus').textContent=s;}
  function setBusy(v){busy=v;if(current())['friendsAdd','friendsSaveName','friendsRemove','friendsRefresh','friendsPhone','friendsName'].forEach(id=>el(id).disabled=v);}
  function error(e){if(!current())return;if(e.status===401||e.status===403){el('friendsControls').hidden=true;el('friendsRows').replaceChildren();el('friendsPhone').value='';el('friendsName').value='';nameDirty=false;}status(e.message||'Не удалось выполнить запрос');}
  async function load(){
    var data=await request('GET');if(!current())return;
    if(!Array.isArray(data.promos))throw Error('Не удалось получить список');
    el('friendsControls').hidden=false;var rows=el('friendsRows');rows.replaceChildren();
    for(var row of data.promos){
      if(!/^79\d{9}$/.test(row.phone))continue;
      var b=document.createElement('button');b.type='button';b.className='work-secondary';
      b.style.display='flex';b.style.flexDirection='column';b.style.alignItems='flex-start';
      b.style.textAlign='left';b.style.gap='3px';b.style.marginTop='6px';
      b.style.whiteSpace='normal';b.style.overflowWrap='anywhere';
      var name=String(row.full_name||'').trim(),heading=document.createElement('span');
      heading.style.fontWeight='700';
      heading.textContent=name||('+'+row.phone);
      b.append(heading);
      var detail=document.createElement('span');
      detail.style.fontSize='.8em';detail.style.fontWeight='500';detail.style.lineHeight='1.4';
      detail.textContent=(name?'+'+row.phone+' · ':'')+(row.active?'Активна':'Отключена')+(row.automatic?' · Партнёр (авто)':'')+(row.manual_active?' · Вручную':'');
      b.append(detail);
      if(row.automatic&&row.manual_full_name&&row.manual_full_name!==name){
        var manual=document.createElement('span');
        manual.style.fontSize='.8em';manual.style.fontWeight='500';
        manual.textContent='Ручное ФИО: '+row.manual_full_name;
        b.append(manual);
      }
      b.onclick=function(record){return function(){
        if(!current()||busy)return;
        el('friendsPhone').value='+'+record.phone;
        el('friendsName').value=record.manual_full_name||'';
        nameDirty=false;
      };}(row);
      rows.append(b);
    }
    status('Список обновлён.');
  }
  async function change(action){
    if(!current()||busy)return;var phone=el('friendsPhone').value.trim();
    if(!phone){status('Введите номер телефона.');return;}
    var body={phone,action},name=el('friendsName').value.trim();
    if(action==='save_name'||(action==='activate'&&(nameDirty||name)))body.full_name=name;
    setBusy(true);
    try{
      var result=await request('PUT',body);if(!current())return;
      nameDirty=false;await load();
      status(action==='save_name'?'ФИО сохранено. Статус скидки не изменён.':action==='activate'?'Номер добавлен. Скидка активна.':result.active?'Ручная привязка отключена. Для действующего партнёра скидка остаётся активной автоматически.':'Скидка отключена.');
    }catch(e){error(e);}finally{setBusy(false);}
  }
  el('friendsBack').onclick=()=>{if(current())options.onBack();};
  el('friendsPhone').oninput=()=>{el('friendsName').value='';nameDirty=false;};
  el('friendsName').oninput=()=>{nameDirty=true;};
  el('friendsAdd').onclick=()=>change('activate');el('friendsSaveName').onclick=()=>change('save_name');el('friendsRemove').onclick=()=>change('revoke');
  el('friendsRefresh').onclick=async()=>{if(busy||!current())return;setBusy(true);try{await load();}catch(e){error(e);}finally{setBusy(false);}};
  setBusy(true);return load().catch(error).finally(()=>setBusy(false));
}
window.HvostPersonalDiscountAdmin={open};
})();
