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
      '<button type="button" class="work-secondary" id="maxDepositOpen">Депозиты и зачёт</button><form id="maxRewardForm"><label class="work-label" for="maxRewardKind">Вид отчёта</label>'+
      '<select id="maxRewardKind" class="work-register-input"><option value="unpaid">Текущая справка к выплате</option><option value="period">Расчёт за выбранный период</option></select>'+
      '<label class="work-label" for="maxRewardRecipient">На кого сформировать отчёт</label>'+
      '<select required id="maxRewardRecipient" class="work-register-input"></select>'+
      '<button type="button" class="work-secondary" id="maxRewardRefresh">↻ Обновить список</button>'+
      '<div id="maxRewardDates" hidden><label class="work-label" for="maxRewardStart">Начало периода (UTC)</label>'+
      '<input type="date" id="maxRewardStart" class="work-register-input">'+
      '<label class="work-label" for="maxRewardEnd">Конец периода (UTC)</label><input type="date" id="maxRewardEnd" class="work-register-input"></div>'+
      '<button class="work-primary" id="maxRewardSend" type="submit" disabled>📄 Отправить сводку мне в MAX</button>'+
      '<p role="status" aria-live="polite" id="maxRewardStatus" class="work-note"></p></form></div>';
    root.querySelector('#maxDepositOpen').addEventListener('click',function(){if(!sending)openDeposits(config);});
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
    root.innerHTML='<button type="button" class="work-back" id="depBack">← Вознаграждения</button><div class="work-surface"><h2>Депозиты партнёров</h2><p class="work-note">Учёт уже перечисленных авансов. Банковские переводы не выполняются.</p><label class="work-label">Точка</label><select class="work-register-input" id="depPoint"></select><button class="work-secondary" type="button" id="depMode" disabled>Режим</button><label class="work-label">Получатель</label><select class="work-register-input" id="depAccount"></select><p id="depBalance"></p><label class="work-label">Сумма переведённого аванса, ₽</label><input id="depAmount" class="work-register-input" inputmode="decimal" placeholder="1000,00"><label class="work-label">Уникальный ID перевода</label><input id="depTransfer" class="work-register-input" maxlength="80"><button type="button" class="work-secondary" id="depCredit" disabled>Зафиксировать аванс</button><button type="button" class="work-secondary" id="depRepay" disabled>Зафиксировать возврат аванса партнёром</button><button type="button" class="work-primary" id="depPreview" disabled>Рассчитать зачёт</button><p id="depQuote"></p><button type="button" class="work-primary" id="depSettle" disabled>Подтвердить зачёт</button><h3>Последние операции</h3><div id="depHistory"></div><p id="depStatus" role="status" aria-live="polite"></p></div>';
    var get=id=>root.querySelector('#'+id),back=get('depBack'),point=get('depPoint'),account=get('depAccount'),mode=get('depMode'),credit=get('depCredit'),repay=get('depRepay'),preview=get('depPreview'),settle=get('depSettle'),status=get('depStatus'),quoteText=get('depQuote'),history=get('depHistory'),balance=get('depBalance');
    var busy=false,data={},quote=null;
    var valid=()=>back.isConnected&&config.isValid();
    var money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
    var api=body=>config.identity.deposits(body,config.token);
    function selected(){return account.value===''?null:(data.accounts||[])[Number(account.value)]||null;}
    function clearQuote(){quote=null;quoteText.textContent='';}
    function controls(){
      var a=selected();back.disabled=busy;point.disabled=busy;account.disabled=busy;
      mode.disabled=busy||!point.value||data.selectedPoint!==point.value;credit.disabled=busy||!a||!data.enabled;repay.disabled=busy||!a||a.balance_kopecks<=0;
      preview.disabled=busy||!a;settle.disabled=busy||!quote?.token;
      balance.textContent=a?'Остаток: '+money(a.balance_kopecks/100)+' · начислено: '+money(a.pending_amount):'';
      mode.textContent=data.enabled?'Выключить депозитный режим':'Включить депозитный режим';
    }
    function options(el,rows,label,value,empty){
      el.replaceChildren();var p=document.createElement('option');p.value='';p.textContent=empty;el.append(p);
      rows.forEach((r,i)=>{var o=document.createElement('option');o.value=value(r,i);o.textContent=label(r);el.append(o);});
    }
    async function run(fn){
      if(busy||!valid())return;busy=true;controls();status.textContent='';
      try{await fn();}catch(e){if(valid()){clearQuote();status.textContent=e.message;}}
      finally{busy=false;if(valid())controls();}
    }
    async function load(p,keep){
      clearQuote();data={};account.replaceChildren();history.replaceChildren();controls();
      var d=await api({action:'overview',point:p||undefined});if(!valid())return;
      data={...d,selectedPoint:p||''};
      options(point,d.points||[],r=>r.name+(r.enabled?' · депозит':''),r=>r.id,'Выберите точку');point.value=p||'';
      options(account,d.accounts||[],r=>(r.role==='partner'?'Грумер':'Владелец')+' · '+r.name+' · '+money(r.balance_kopecks/100),(r,i)=>String(i),'Выберите получателя');
      if(keep){var i=(d.accounts||[]).findIndex(r=>r.role===keep.role&&r.id===keep.id);if(i>=0)account.value=String(i);}
      history.replaceChildren();
      (d.history||[]).forEach(r=>{
        var line=document.createElement('div');line.className='work-note';line.textContent=r.created_at+' · '+r.role+' #'+r.account_id+' · '+money(r.amount_kopecks/100)+' · '+r.operation_id;history.append(line);
        if(r.operation_id.startsWith('offset:')&&!r.reversed){
          var b=document.createElement('button');b.type='button';b.className='work-secondary';b.textContent='Отменить зачёт';
          b.addEventListener('click',()=>run(async()=>{
            var reason=window.prompt('Причина отмены зачёта (не банковский возврат)');if(!reason||reason.trim().length<3)return;
            if(!window.confirm('Восстановить авансовый остаток и открыть заказы для расчёта?'))return;
            await api({action:'reverse',point:p,role:r.role,recipient:r.account_id,payout_id:Number(r.operation_id.split(':').at(-1)),expected_amount:-r.amount_kopecks/100,reason:reason.trim(),confirmed:true});
            await load(p);if(valid())status.textContent='Зачёт отменён.';
          }));history.append(b);
        }
      });
    }
    back.addEventListener('click',()=>{if(!busy)open(config);});
    point.addEventListener('change',()=>run(()=>load(point.value)));
    account.addEventListener('change',()=>{clearQuote();controls();});
    mode.addEventListener('click',()=>run(async()=>{
      var p=point.value,enabled=!data.enabled;
      if(!window.confirm(enabled?'Включить депозит для этой точки?':'Выключить новые авансы? Остатки сохранятся.'))return;
      await api({action:'mode',point:p,enabled});await load(p);
    }));
    credit.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,raw=get('depAmount').value.trim().replace(',','.'),id=get('depTransfer').value.trim();
      if(!a||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)||!id)throw Error('Введите сумму и ID фактического перевода.');
      var kopecks=Math.round(Number(raw)*100);
      if(kopecks<=0||!window.confirm('Подтверждаете уже выполненный перевод '+money(kopecks/100)+'? Новый перевод не выполняется.'))return;
      var result=await api({action:'credit',point:p,role:a.role,recipient:a.id,kopecks,transfer_id:id,confirmed:true});
      await load(p,a);if(valid()){get('depAmount').value='';get('depTransfer').value='';status.textContent=result.inserted?'Аванс зарегистрирован.':'Перевод уже зарегистрирован.';}
    }));
    repay.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,raw=get('depAmount').value.trim().replace(',','.'),id=get('depTransfer').value.trim();
      if(!a||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)||!id)throw Error('Введите сумму и ID фактического возврата аванса.');
      var kopecks=Math.round(Number(raw)*100);
      if(kopecks<=0||kopecks>a.balance_kopecks)throw Error('Возврат превышает остаток аванса.');
      if(!window.confirm('Партнёр уже вернул компании '+money(kopecks/100)+'? Это не зачёт продаж и не новый перевод.'))return;
      var result=await api({action:'repayment',point:p,role:a.role,recipient:a.id,kopecks,transfer_id:id,confirmed:true});
      await load(p,a);if(valid()){get('depAmount').value='';get('depTransfer').value='';status.textContent=result.inserted?'Возврат аванса зарегистрирован.':'Возврат уже зарегистрирован.';}
    }));
    preview.addEventListener('click',()=>run(async()=>{
      var a=selected();if(!a)return;
      quote=await api({action:'preview',point:point.value,role:a.role,recipient:a.id});
      if(valid())quoteText.textContent='К зачёту: '+money(quote.amount)+' · заказов: '+quote.orders_count+' · удержания за возвраты: '+money(quote.refund_offset)+' · останется начислений: '+money(quote.remaining_due);
    }));
    settle.addEventListener('click',()=>run(async()=>{
      var a=selected(),p=point.value,q=quote;if(!a||!q?.token||!window.confirm('Зачесть '+money(q.amount)+' без нового перевода?'))return;
      await api({action:'settle',point:p,role:a.role,recipient:a.id,token:q.token,confirmed:true});
      await load(p,a);if(valid())status.textContent='Зачёт зарегистрирован.';
    }));
    run(()=>load(''));
  }
  window.HvostMaxRewardReports={open:open};
})();
