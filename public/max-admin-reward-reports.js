// Only loaded by MAX. The administrator explicitly requests each text summary.
(function(){
  'use strict';
  var sending=false;
  function open(config){
    if(!config.isValid())return;
    var root=config.root;
    root.innerHTML='<button type="button" class="work-back" id="maxRewardBack">← В кабинет</button>'+
      '<div class="work-surface"><h2>💸 Расчёт вознаграждений</h2>'+
      '<p class="work-note">Текстовая сводка придёт только в ваш личный чат с ботом MAX. После проверки вы можете сами переслать его партнёру. Выплаты не фиксируются.</p>'+
      '<form id="maxRewardForm"><label class="work-label" for="maxRewardKind">Вид отчёта</label>'+
      '<select id="maxRewardKind" class="work-register-input"><option value="unpaid">Текущая справка к выплате</option><option value="period">Расчёт за выбранный период</option></select>'+
      '<label class="work-label" for="maxRewardRecipient">На кого сформировать отчёт</label>'+
      '<select required id="maxRewardRecipient" class="work-register-input"></select>'+
      '<button type="button" class="work-secondary" id="maxRewardRefresh">↻ Обновить список</button>'+
      '<div id="maxRewardDates" hidden><label class="work-label" for="maxRewardStart">Начало периода (UTC)</label>'+
      '<input type="date" id="maxRewardStart" class="work-register-input">'+
      '<label class="work-label" for="maxRewardEnd">Конец периода (UTC)</label><input type="date" id="maxRewardEnd" class="work-register-input"></div>'+
      '<button class="work-primary" id="maxRewardSend" type="submit" disabled>📄 Отправить сводку мне в MAX</button>'+
      '<p role="status" aria-live="polite" id="maxRewardStatus" class="work-note"></p></form></div>';
    var get=id=>root.querySelector('#'+id);
    var form=get('maxRewardForm'),kind=get('maxRewardKind'),recipient=get('maxRewardRecipient'),dates=get('maxRewardDates');
    var start=get('maxRewardStart'),end=get('maxRewardEnd'),send=get('maxRewardSend'),status=get('maxRewardStatus');
    var refresh=get('maxRewardRefresh'),back=get('maxRewardBack');
    var options=[],epoch=0,periodKey=null;
    var today=new Date().toISOString().slice(0,10);
    start.value=today.slice(0,8)+'01';end.value=today;
    function valid(){return form.isConnected&&config.isValid();}
    function controls(){
      var loading=recipient.disabled;
      kind.disabled=sending;refresh.disabled=sending;back.disabled=sending;
      start.disabled=sending;end.disabled=sending;
      send.disabled=sending||loading||recipient.value==='';
    }
    async function load(){
      if(!valid()||sending)return;
      var n=++epoch,mode=kind.value;
      dates.hidden=mode!=='period';start.required=end.required=mode==='period';
      options=[];periodKey=null;recipient.replaceChildren();recipient.disabled=true;
      status.textContent='Загружаем получателей…';controls();
      try{
        var result=await config.identity.rewardReportOptions({kind:mode},config.token);
        if(!valid()||n!==epoch)return;
        options=result.recipients||[];periodKey=result.period?.key||null;
        var placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='— Выберите получателя —';recipient.append(placeholder);
        options.forEach(function(r,i){
          var option=document.createElement('option');option.value=String(i);
          option.textContent=r.name+' · '+r.roles+(r.points||r.point?' · '+(r.points||r.point):'')+
            (mode==='unpaid'?' · '+Number(r.amount||0).toLocaleString('ru-RU')+' ₽':'')+' · '+(r.payout_method_label||'Не указан');
          recipient.append(option);
        });
        recipient.disabled=false;
        status.textContent=(result.period?'Расчётный период: '+result.period.label+'. ':'')+(result.payout_method_groups||[]).map(g=>g.label+': '+Number(g.amount).toLocaleString('ru-RU')+' ₽').join(' · ')+(options.length?'':' Нет получателей для этого вида отчёта.');
      }catch(error){if(valid()&&n===epoch)status.textContent=error.message;}
      finally{if(valid()&&n===epoch)controls();}
    }
    back.addEventListener('click',function(){if(!sending)config.onBack();});
    kind.addEventListener('change',load);refresh.addEventListener('click',load);
    recipient.addEventListener('change',controls);
    form.addEventListener('submit',async function(event){
      event.preventDefault();
      if(!valid()||sending||recipient.value==='')return;
      var r=options[Number(recipient.value)];if(!r)return;
      var body=kind.value==='unpaid'?{kind:'unpaid',key:r.key,expected_total:r.amount,expected_period:periodKey}:
        {kind:'period',role:r.role,recipient_id:r.id,start:start.value,end:end.value};
      if(body.kind==='period'&&(!body.start||!body.end||body.start>body.end)){status.textContent='Укажите корректный период.';return;}
      sending=true;recipient.disabled=true;controls();
      status.textContent='Формируем сводку и отправляем в ваш MAX…';
      try{
        var result=await config.identity.sendRewardReport(body,config.token);
        if(valid())status.textContent=result.message||'Сводка отправлена в ваш личный чат MAX.';
      }catch(error){if(valid())status.textContent=error.message;}
      finally{sending=false;if(valid()){recipient.disabled=false;controls();}}
    });
    if(sending){status.textContent='Другой запрос ещё выполняется. Вернитесь в кабинет и откройте раздел после завершения.';controls();}
    else load();
  }
  function openDeposits(config){
    if(!config.isValid())return;
    var root=config.root;
    root.innerHTML='<button type="button" class="work-back" id="depBack">← В кабинет</button><div class="work-surface"><h2>Депозиты партнёров</h2><p class="work-note">Учёт уже перечисленных авансов. Банковские переводы не выполняются.</p><p id="depStatus" role="status" aria-live="polite" style="padding:12px;background:#eef4ee;border-radius:12px"></p><button type="button" class="work-secondary" id="depReload">Обновить данные</button><label class="work-label">Точка</label><select class="work-register-input" id="depPoint"></select><div id="depState" style="padding:16px;border:1px solid #b8cdbf;border-radius:12px;font-weight:bold"></div><button class="work-secondary" type="button" id="depMode" disabled>Режим</button><button class="work-secondary" type="button" id="depAuto" disabled>Автозачёт после продажи</button><label class="work-label">Получатель</label><select class="work-register-input" id="depAccount"></select><p id="depBalance" style="padding:16px;background:#eef4ee;border-radius:12px;font-weight:bold"></p><button type="button" class="work-secondary" id="depLink" disabled>Объединить роли одного человека</button><p class="work-note">Если грумер и владелец — один человек, объедините роли перед внесением аванса.</p><label class="work-label">Сумма переведённого аванса, ₽</label><input id="depAmount" class="work-register-input" inputmode="decimal" placeholder="1000,00"><label class="work-label">Уникальный ID перевода</label><input id="depTransfer" class="work-register-input" maxlength="80"><button type="button" class="work-secondary" id="depCredit" disabled>Зафиксировать аванс</button><button type="button" class="work-secondary" id="depRepay" disabled>Зафиксировать возврат аванса партнёром</button><button type="button" class="work-primary" id="depPreview" disabled>Рассчитать зачёт</button><p id="depQuote"></p><button type="button" class="work-primary" id="depSettle" disabled>Подтвердить зачёт</button><h3>Последние операции</h3><div id="depHistory"></div></div>';
    var get=id=>root.querySelector('#'+id),back=get('depBack'),point=get('depPoint'),account=get('depAccount'),mode=get('depMode'),auto=get('depAuto'),credit=get('depCredit'),link=get('depLink'),repay=get('depRepay'),preview=get('depPreview'),settle=get('depSettle'),status=get('depStatus'),quoteText=get('depQuote'),history=get('depHistory'),balance=get('depBalance');
    var busy=false,data={},quote=null,linkPanel=null;
    function closeLink(){if(linkPanel){linkPanel.remove();linkPanel=null;}}
    function confirmInline(message){return new Promise(resolve=>{var panel=document.createElement('div');panel.className='work-surface';var note=document.createElement('p');note.textContent=message;panel.append(note);for(const [label,value] of [['Подтвердить',true],['Отмена',false]]){var b=document.createElement('button');b.type='button';b.className=value?'work-primary':'work-secondary';b.textContent=label;b.addEventListener('click',()=>{panel.remove();resolve(value);},{once:true});panel.append(b);}status.after(panel);panel.scrollIntoView({block:'center'});});}
    function reasonInline(){return new Promise(resolve=>{var panel=document.createElement('div');panel.className='work-surface';var label=document.createElement('p');label.textContent='Причина отмены зачёта (не банковский возврат)';var input=document.createElement('input');input.className='work-register-input';input.maxLength=500;panel.append(label,input);for(const [name,ok] of [['Продолжить',true],['Отмена',false]]){var b=document.createElement('button');b.type='button';b.className=ok?'work-primary':'work-secondary';b.textContent=name;b.addEventListener('click',()=>{if(ok&&input.value.trim().length<3){label.textContent='Укажите причину (минимум 3 символа)';return;}panel.remove();resolve(ok?input.value:null);});panel.append(b);}status.after(panel);panel.scrollIntoView({block:'center'});});}
    var valid=()=>back.isConnected&&config.isValid();
    var money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
    var api=body=>config.identity.deposits(body,config.token);
    function selected(){return account.value===''?null:(data.people||data.accounts||[])[Number(account.value)]||null;}
    function clearQuote(){quote=null;quoteText.textContent='';}
    function controls(){
      var a=selected(),ready=!!point.value&&data.selectedPoint===point.value;back.disabled=busy;point.disabled=busy;account.disabled=busy||!ready;get('depReload').disabled=busy;
      get('depState').textContent=!ready?'Выберите точку':data.enabled?(data.auto?'● Депозит включён · автозачёт включён':'● Депозит включён · ручной зачёт'):'○ Обычные выплаты · депозит выключен';
      get('depState').style.background=ready&&data.enabled?'#dcefe1':'#f0f1f0';
      mode.disabled=busy||!point.value||data.selectedPoint!==point.value;credit.disabled=busy||!a||!data.enabled;repay.disabled=busy||!a||a.balance_kopecks<=0;
      link.hidden=!!a?.linked;link.disabled=busy||!!linkPanel||!a||a.linked||!(data.people||[]).some(x=>!x.linked&&x.role!==a.role);preview.disabled=busy||!a||a.balance_kopecks<=0||a.complete===false;settle.disabled=busy||!quote?.token;
      balance.textContent=a?(a.linked?'✓ Роли объединены · Грумер + владелец. ':'')+'Остаток: '+money(a.balance_kopecks/100)+' · начислено: '+money(a.pending_amount):'';
      auto.disabled=busy||!data.enabled||data.selectedPoint!==point.value;auto.textContent=data.auto?'Выключить автозачёт после продажи':'Включить автозачёт после продажи';
      mode.textContent=data.enabled?'Выключить депозитный режим':'Включить депозитный режим';
    }
    function options(el,rows,label,value,empty){
      el.replaceChildren();var p=document.createElement('option');p.value='';p.textContent=empty;el.append(p);
      rows.forEach((r,i)=>{var o=document.createElement('option');o.value=value(r,i);o.textContent=label(r);el.append(o);});
    }
    async function run(fn){
      if(busy||!valid())return;busy=true;controls();status.textContent='Выполняется…';
      try{await fn();if(valid()&&status.textContent==='Выполняется…')status.textContent='Готово.';}catch(e){if(valid()){clearQuote();status.textContent='Ошибка: '+(e.message||'Не удалось выполнить операцию');status.scrollIntoView({block:'center'});}}
      finally{busy=false;if(valid())controls();}
    }
    async function load(p,keep){
      closeLink();clearQuote();data={};account.replaceChildren();history.replaceChildren();controls();
      var d=await api({action:'overview',point:p||undefined});if(!valid())return;
      data={...d,selectedPoint:p||''};
      options(point,d.points||[],r=>r.name+(r.enabled?' · депозит':''),r=>r.id,'Выберите точку');point.value=p||'';
      options(account,d.people||d.accounts||[],r=>r.name+' · '+(r.linked?'Грумер + владелец':r.role==='partner'?'Грумер':'Владелец')+' · остаток '+money(r.balance_kopecks/100),(r,i)=>String(i),'Выберите получателя');
      if(keep){var i=(d.people||d.accounts||[]).findIndex(r=>(r.roles||[r]).some(m=>m.role===keep.role&&m.id===keep.id));if(i>=0)account.value=String(i);}
      history.replaceChildren();
      (d.history||[]).forEach(r=>{
        var line=document.createElement('div');line.className='work-note';line.textContent=r.created_at+' · '+r.role+' #'+r.account_id+' · '+money(r.amount_kopecks/100)+' · '+r.operation_id;history.append(line);
        if(r.operation_id.startsWith('offset:')&&!r.reversed){
          var b=document.createElement('button');b.type='button';b.className='work-secondary';b.textContent='Отменить зачёт';
          b.addEventListener('click',()=>run(async()=>{
            var reason=await reasonInline();if(!reason||reason.trim().length<3)return;
            if(!await confirmInline('Восстановить авансовый остаток и открыть заказы для расчёта?'))return;
            await api({action:'reverse',point:p,role:r.role,recipient:r.account_id,payout_id:Number(r.operation_id.split(':').at(-1)),expected_amount:-r.amount_kopecks/100,reason:reason.trim(),confirmed:true});
            await load(p);if(valid())status.textContent='Зачёт отменён.';
          }));history.append(b);
        }
      });
    }
    back.addEventListener('click',()=>{if(!busy)config.onBack();});
    point.addEventListener('change',()=>run(()=>load(point.value)));
    account.addEventListener('change',()=>{closeLink();clearQuote();controls();});
    get('depReload').addEventListener('click',()=>run(()=>load(point.value,selected())));
    mode.addEventListener('click',()=>run(async()=>{
      var p=point.value,enabled=!data.enabled;
      if(!await confirmInline(enabled?'Включить депозит для этой точки?':'Выключить новые авансы? Остатки сохранятся.'))return;
      var a=selected();await api({action:'mode',point:p,enabled});await load(p,a);
    }));
    auto.addEventListener('click',()=>run(async()=>{
      var p=point.value,enabled=!data.auto;
      if(!await confirmInline(enabled?'Автоматически зачитывать комиссии новых оплаченных заказов из аванса? Старые начисления закрываются вручную.':'Остановить автоматические зачёты?'))return;
      var a=selected();await api({action:'auto_mode',point:p,enabled,confirmed:true});await load(p,a);
    }));
    link.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value;if(!a||a.linked)return;
      var candidates=(data.people||[]).filter(x=>!x.linked&&x.role!==a.role);
      if(!candidates.length)throw Error('Нет свободной второй роли для объединения.');
      var choice=document.createElement('select');choice.className='work-register-input';
      options(choice,candidates,r=>r.name+' · '+(r.role==='partner'?'Грумер':'Владелец'),(r,i)=>String(i),'Выберите вторую роль');
      var panel=document.createElement('div');panel.className='work-surface';panel.append(choice);
      var ok=document.createElement('button');ok.type='button';ok.className='work-primary';ok.textContent='Подтвердить общий депозит';panel.append(ok);
      var cancel=document.createElement('button');cancel.type='button';cancel.className='work-secondary';cancel.textContent='Отмена';panel.append(cancel);
      linkPanel=panel;link.after(panel);link.disabled=true;
      cancel.addEventListener('click',()=>{closeLink();controls();});
      ok.addEventListener('click',()=>run(async()=>{
        if(panel.isConnected===false||selected()!==a||point.value!==p)return;
        var b=choice.value===''?null:candidates[Number(choice.value)];if(!b)throw Error('Выберите вторую роль.');
        if(!await confirmInline('Подтверждаете, что '+a.name+' и '+b.name+' — один получатель? Остатки авансов будут объединены. Начисления останутся раздельными.'))return;
        await api({action:'link_person',point:p,partner_id:a.role==='partner'?a.id:b.id,owner_id:a.role==='owner'?a.id:b.id,confirmed:true});
        closeLink();await load(p,a);if(valid())status.textContent='Общий депозит создан.';
      }));
    }));
    credit.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,raw=get('depAmount').value.trim().replace(',','.'),id=get('depTransfer').value.trim();
      if(!a||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)||!id)throw Error('Введите сумму и ID фактического перевода.');
      var kopecks=Math.round(Number(raw)*100);
      if(kopecks<=0||!await confirmInline('Подтверждаете уже выполненный перевод '+money(kopecks/100)+'? Новый перевод не выполняется.'))return;
      var result=await api({action:'credit',point:p,role:a.role,recipient:a.id,kopecks,transfer_id:id,confirmed:true});
      await load(p,a);if(valid()){get('depAmount').value='';get('depTransfer').value='';status.textContent=result.inserted?'Аванс зарегистрирован.':'Перевод уже зарегистрирован.';}
    }));
    repay.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,raw=get('depAmount').value.trim().replace(',','.'),id=get('depTransfer').value.trim();
      if(!a||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)||!id)throw Error('Введите сумму и ID фактического возврата аванса.');
      var kopecks=Math.round(Number(raw)*100);
      if(kopecks<=0||kopecks>a.balance_kopecks)throw Error('Возврат превышает остаток аванса.');
      if(!await confirmInline('Партнёр уже вернул компании '+money(kopecks/100)+'? Это не зачёт продаж и не новый перевод.'))return;
      var result=await api({action:'repayment',point:p,role:a.role,recipient:a.id,kopecks,transfer_id:id,confirmed:true});
      await load(p,a);if(valid()){get('depAmount').value='';get('depTransfer').value='';status.textContent=result.inserted?'Возврат аванса зарегистрирован.':'Возврат уже зарегистрирован.';}
    }));
    preview.addEventListener('click',()=>run(async()=>{
      var a=selected();if(!a)return;
      quote=await api({action:'person_preview',point:point.value,role:a.role,recipient:a.id});
      if(valid())quoteText.textContent='К зачёту: '+money(quote.amount)+' · заказов: '+quote.orders_count+' · удержания за возвраты: '+money(quote.refund_offset)+' · останется начислений: '+money(quote.remaining_due)+' · остаток аванса после зачёта: '+money(quote.remaining_kopecks/100)+' · '+(quote.roles||[]).map(r=>(r.role==='partner'?'Грумер':'Владелец')+': '+money(r.amount)).join('; ');
    }));
    settle.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,q=quote;if(!a||!q?.token||!await confirmInline('Зачесть '+money(q.amount)+' без нового перевода?'))return;
      await api({action:'person_settle',point:p,role:a.role,recipient:a.id,token:q.token,confirmed:true});
      await load(p,a);if(valid())status.textContent='Зачёт зарегистрирован.';
    }));
    run(()=>load(''));
  }
  function openSettlements(config){
    if(!config.isValid())return;
    var root=config.root;
    root.innerHTML='<button type="button" class="work-back" id="scBack">← В кабинет</button><div class="work-surface"><h2>Центр расчётов</h2><p class="work-note">Фиксация фактически выполненных выплат. Деньги из MAX не переводятся.</p><p id="scTotal"></p><button class="work-secondary" type="button" id="scDeposits">Депозиты и зачёт</button><button class="work-secondary" type="button" id="scReports">Текстовые справки</button><button class="work-secondary" type="button" id="scRefresh">Обновить</button><label class="work-label">Категория</label><select class="work-register-input" id="scFilter"><option value="">Все</option><option value="partner">Грумеры и рекомендатели</option><option value="owner">Владельцы</option><option value="manager">Менеджеры</option><option value="referral">Только рекомендации</option></select><input id="scSearch" class="work-register-input" placeholder="Поиск по имени или точке"><div id="scRows"></div><p id="scStatus" role="status" aria-live="polite"></p></div><div class="work-surface"><h3>Подтверждённые часы менеджера</h3><select class="work-register-input" id="scManager"></select><label class="work-label">Рабочий день (Красноярск)</label><input id="scDay" type="date" class="work-register-input"><label class="work-label">Часы / минуты</label><input id="scHours" type="number" min="0" max="24" step="1" value="0" class="work-register-input"><input id="scMinutes" type="number" min="0" max="59" step="1" value="0" class="work-register-input"><button type="button" id="scRecord" class="work-primary">Подтвердить отработанное время</button><p id="scRate" class="work-note"></p><button type="button" class="work-secondary" id="scHourEntries">Табель и исправление часов</button><div id="scHourRows"></div></div><div class="work-surface"><h3>История расчётов</h3><select class="work-register-input" id="scHistoryPerson"></select><button type="button" id="scHistory" class="work-secondary">Показать историю</button><div id="scHistoryRows"></div></div><div id="scQuote" class="work-surface" hidden></div>';
    var get=id=>root.querySelector('#'+id),back=get('scBack'),status=get('scStatus'),rows=get('scRows'),filter=get('scFilter'),search=get('scSearch'),manager=get('scManager'),day=get('scDay'),historyPerson=get('scHistoryPerson'),quoteBox=get('scQuote');
    var busy=false,data={},quote=null;
    var valid=()=>back.isConnected&&config.isValid();
    var money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
    var labels={partner:'Грумер / рекомендатель',owner:'Владелец',manager:'Менеджер',commission:'Комиссия',referral_bonus:'Рекомендации',manual_bonus:'Бонус компании',launch_bonus:'Прежний бонус запуска',hours:'Часы',all:'Все доступные начисления'};
    var api=body=>config.identity.settlements(body,config.token);
    function options(el,items,label,value){el.replaceChildren();items.forEach((r,i)=>{var o=document.createElement('option');o.textContent=label(r);o.value=value(r,i);el.append(o);});}
    function button(parent,label,fn){var b=document.createElement('button');b.type='button';b.className='work-secondary';b.textContent=label;b.addEventListener('click',fn);parent.append(b);return b;}
    function text(parent,value){var p=document.createElement('p');p.className='work-note';p.textContent=value;parent.append(p);}
    function clear(){quote=null;quoteBox.hidden=true;quoteBox.replaceChildren();}
    async function run(fn){
      if(busy||!valid())return;busy=true;status.textContent='';
      try{await fn();}catch(e){if(valid()){clear();status.textContent=e.message;}}
      finally{busy=false;}
    }
    function render(){
      rows.replaceChildren();
      var q=search.value.trim().toLowerCase(),visible=(data.rows||[]).filter(r=>(!filter.value||(filter.value==='referral'?r.referral>0:r.role===filter.value))&&(!q||(r.name+' '+r.point).toLowerCase().includes(q)));
      if(!visible.length)text(rows,'Нет начислений по выбранному фильтру.');
      visible.forEach(r=>{
        var card=document.createElement('div');card.className='work-surface';
        var h=document.createElement('h3');h.textContent=r.name+' · '+money(r.total);card.append(h);
        text(card,labels[r.role]+(r.point?' · '+r.point:''));
        text(card,'Комиссия '+money(r.commission)+' · рекомендации '+money(r.referral)+' · бонусы '+money(r.manual+r.launch)+' · часы '+money(r.hours));
        if(r.blocked)text(card,'Есть депозит: комиссия сначала закрывается зачётом. Бонусы можно закрывать отдельно.');
        if(r.review)text(card,'Возвраты требуют сверки; комиссия временно исключена.');
        var kinds=[['all',r.total-(r.blocked||r.review?r.commission:0)],['commission',r.blocked||r.review?0:r.commission],['referral_bonus',r.referral],['manual_bonus',r.manual],['launch_bonus',r.launch],['hours',r.hours]];
        kinds.filter(x=>x[1]>0&&(filter.value!=='referral'||x[0]==='referral_bonus')).forEach(([kind,amount])=>button(card,labels[kind]+' · '+money(amount),()=>run(async()=>{
          clear();var p=await api({action:'preview',role:r.role,id:r.id,key:r.key,kind});if(!valid())return;
          quote=p;quoteBox.hidden=false;
          var title=document.createElement('h3');title.textContent=p.name+' · '+money(p.amount);quoteBox.append(title);
          for(var s of p.sections){text(quoteBox,'Комиссия '+money(s.commission)+' · заказов '+s.orders+' · бонусы '+money(s.bonus));for(var b of s.bonuses)text(quoteBox,'Бонус '+money(b.amount)+' · '+(b.accrued_at||'без даты'));}
          for(var w of p.hours)text(quoteBox,w.work_day+' · '+w.minutes+' мин · '+money(w.amount));
          var select=document.createElement('select');select.className='work-register-input';
          options(select,[['','Выберите фактический способ'],...Object.entries(data.methods||{})],x=>x[1],x=>x[0]);quoteBox.append(select);
          button(quoteBox,'Зафиксировать выплату '+money(p.amount),()=>run(async()=>{
            if(quote!==p||!select.value)throw Error('Выберите способ фактической выплаты.');
            if(!window.confirm('Деньги уже переведены получателю? Зафиксировать '+money(p.amount)+' в реестрах?'))return;
            var result=await api({action:'confirm',token:p.token,method:select.value,confirmed:true});
            await load();if(valid())status.textContent=(result.already?'Уже зафиксировано: ':'Выплата зафиксирована: ')+money(result.amount);
          }));
          button(quoteBox,'Отмена',clear);quoteBox.scrollIntoView?.({block:'start'});
        })));
        rows.append(card);
      });
    }
    async function load(){
      clear();var d=await api({action:'list'});if(!valid())return;data=d;
      get('scTotal').textContent='Начислено: '+money(d.total)+' · доступно к обычной выплате: '+money(d.cash_total);
      var keep=manager.value;options(manager,d.managers||[],r=>r.full_name,r=>String(r.id));if(keep)manager.value=keep;
      day.max=d.today;if(!day.value)day.value=d.today;day.min='2026-12-19';
      get('scRate').textContent='Ставка '+money(d.rate)+'/час. Одна подтверждённая запись на менеджера за дату.';
      options(historyPerson,d.accounts||[],r=>labels[r.role]+' · '+r.name,r=>r.role+':'+r.id);
      render();
    }
    back.addEventListener('click',()=>{if(!busy)config.onBack();});
    get('scDeposits').addEventListener('click',()=>{if(!busy)openDeposits({...config,onBack:()=>openSettlements(config)});});
    get('scReports').addEventListener('click',()=>{if(!busy)open({...config,onBack:()=>openSettlements(config)});});
    get('scRefresh').addEventListener('click',()=>run(load));
    filter.addEventListener('change',()=>{if(!busy){clear();render();}});search.addEventListener('input',()=>{if(!busy){clear();render();}});
    get('scRecord').addEventListener('click',()=>run(async()=>{
      var h=Number(get('scHours').value),m=Number(get('scMinutes').value),minutes=h*60+m,id=Number(manager.value);
      if(!Number.isInteger(h)||h<0||h>24||!Number.isInteger(m)||m<0||m>59||minutes<=0||minutes>1440||!id||!day.value)throw Error('Введите корректное время.');
      if(!window.confirm('Подтвердить '+minutes+' минут работы за '+day.value+'?'))return;
      var result=await api({action:'record_hours',id,day:day.value,minutes,confirmed:true});await load();if(valid())status.textContent=(result.inserted?'Начислено: ':'Уже начислено: ')+money(result.amount);
    }));
    async function loadHourEntries(){
      var id=Number(manager.value),target=get('scHourRows');target.replaceChildren();if(!id)return;
      var result=await api({action:'hour_entries',id});if(!valid())return;
      for(var row of result.rows){
        var line=document.createElement('div');target.append(line);
        text(line,row.work_day+' · '+row.minutes+' мин · '+money(row.amount)+(row.payout_id?' · выплачено':' · ожидает выплаты'));
        if(!row.payout_id)button(line,'Исправить часы',()=>run(async()=>{
          var raw=window.prompt('Укажите верное количество минут',String(row.minutes));if(raw===null)return;
          if(!/^\d{1,4}$/.test(raw)||Number(raw)<1||Number(raw)>1440)throw Error('Введите от 1 до 1440 минут.');
          var reason=window.prompt('Причина исправления');if(!reason||reason.trim().length<3)return;
          await api({action:'correct_hours',entry_id:row.id,expected_minutes:row.minutes,minutes:Number(raw),reason:reason.trim(),confirmed:true});
          await load();await loadHourEntries();if(valid())status.textContent='Часы исправлены.';
        }));
      }
      if(!result.rows.length)text(target,'Нет записей.');
    }
    get('scHourEntries').addEventListener('click',()=>run(loadHourEntries));
    manager.addEventListener('change',()=>get('scHourRows').replaceChildren());
    get('scHistory').addEventListener('click',()=>run(async()=>{
      var [role,id]=historyPerson.value.split(':');if(!role)return;
      var result=await api({action:'history',role,id:Number(id)});if(!valid())return;
      var target=get('scHistoryRows');target.replaceChildren();for(var r of result.rows)text(target,r.paid_at+' · '+(labels[r.type]||r.type)+' · '+money(r.amount)+' · '+(r.cancelled?'отменено':(data.methods[r.method]||r.method||'способ не указан')));
      if(!result.rows.length)text(target,'История пуста.');
    }));
    run(load);
  }
  window.HvostMaxRewardReports={open:open,openDeposits:openDeposits,openSettlements:openSettlements};
})();
