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
    root.innerHTML='<button type="button" class="work-back" id="depBack">← В кабинет</button><div class="work-surface"><h2>Депозиты партнёров</h2><p class="work-note">Учёт уже перечисленных авансов. Банковские переводы не выполняются.</p><p id="depStatus" role="status" aria-live="polite" style="padding:12px;background:#eef4ee;border-radius:12px"></p><button type="button" class="work-secondary" id="depReload">Обновить данные</button><label class="work-label">Точка</label><select class="work-register-input" id="depPoint"></select><div id="depState" style="padding:16px;border:1px solid #b8cdbf;border-radius:12px;font-weight:bold"></div><div id="depRecovery" hidden></div><button class="work-secondary" type="button" id="depMode" disabled>Режим</button><button class="work-secondary" type="button" id="depAuto" disabled>Автозачёт после продажи</button><label class="work-label">Получатель</label><select class="work-register-input" id="depAccount"></select><p id="depBalance" style="padding:16px;background:#eef4ee;border-radius:12px;font-weight:bold"></p><button type="button" class="work-secondary" id="depLink" disabled>Объединить роли одного человека</button><p class="work-note">Если грумер и владелец — один человек, объедините роли перед внесением аванса.</p><div id="depPending" hidden></div><label class="work-label">Сумма аванса или возврата, ₽</label><input id="depAmount" class="work-register-input" inputmode="decimal" placeholder="1000,00"><p class="work-note">Номер операции создаётся автоматически. Фиксируйте только фактически переведённые деньги.</p><button type="button" class="work-secondary" id="depCredit" disabled>Зафиксировать аванс</button><button type="button" class="work-secondary" id="depRepay" disabled>Зафиксировать возврат аванса партнёром</button><button type="button" class="work-primary" id="depPreview" disabled>Рассчитать зачёт</button><p id="depQuote"></p><button type="button" class="work-primary" id="depSettle" disabled>Подтвердить зачёт</button><h3>Исправление ошибочного аванса</h3><p class="work-note">Только если деньги фактически не перечислялись. Для уже зачтённой комиссии сначала отключите автозачёт и отмените соответствующий зачёт в истории.</p><label class="work-label">Исходный аванс</label><select class="work-register-input" id="depVoidSource"></select><label class="work-label">Сумма аннулирования, ₽</label><input class="work-register-input" id="depVoidAmount" inputmode="decimal" placeholder="0,00"><label class="work-label">Причина аннулирования</label><input class="work-register-input" id="depVoidReason" maxlength="500"><button class="work-secondary" type="button" id="depVoid" disabled>Аннулировать аванс</button><button class="work-secondary" type="button" id="depVoidReset" hidden>Сверить историю и сбросить расчёт</button><h3>Последние операции и незакрытые зачёты</h3><div id="depHistory"></div></div>';
    var get=id=>root.querySelector('#'+id),back=get('depBack'),point=get('depPoint'),account=get('depAccount'),mode=get('depMode'),auto=get('depAuto'),credit=get('depCredit'),link=get('depLink'),repay=get('depRepay'),preview=get('depPreview'),settle=get('depSettle'),status=get('depStatus'),quoteText=get('depQuote'),history=get('depHistory'),balance=get('depBalance');
    var busy=false,data={},quote=null,linkPanel=null,transfer=null,transferKnown=false,voidRequest=null;
    var voidSource=get('depVoidSource'),voidAmount=get('depVoidAmount'),voidReason=get('depVoidReason'),voidButton=get('depVoid');
    function voidSources(){
      const a=selected(),members=a?(a.roles||[a]):[];
      return (data.advances||[]).filter(x=>members.some(m=>m.role===x.role&&m.id===x.account_id));
    }
    function refreshVoidSources(){
      const keep=voidSource.value;
      options(voidSource,voidSources(),r=>r.created_at+' · внесено '+money(r.amount_kopecks/100)+' · не аннулировано '+money(r.remaining_kopecks/100),r=>r.operation_id,'Выберите исходный аванс');
      if(voidSources().some(x=>x.operation_id===keep))voidSource.value=keep;
    }
    function closeLink(){if(linkPanel){linkPanel.remove();linkPanel=null;}}
    function confirmInline(message){return new Promise(resolve=>{var panel=document.createElement('div');panel.className='work-surface';var note=document.createElement('p');note.textContent=message;panel.append(note);for(const [label,value] of [['Подтвердить',true],['Отмена',false]]){var b=document.createElement('button');b.type='button';b.className=value?'work-primary':'work-secondary';b.textContent=label;b.addEventListener('click',()=>{panel.remove();resolve(value);},{once:true});panel.append(b);}status.after(panel);panel.scrollIntoView({block:'center'});});}
    function reasonInline(){return new Promise(resolve=>{var panel=document.createElement('div');panel.className='work-surface';var label=document.createElement('p');label.textContent='Причина отмены зачёта (не банковский возврат)';var input=document.createElement('input');input.className='work-register-input';input.maxLength=500;panel.append(label,input);for(const [name,ok] of [['Продолжить',true],['Отмена',false]]){var b=document.createElement('button');b.type='button';b.className=ok?'work-primary':'work-secondary';b.textContent=name;b.addEventListener('click',()=>{if(ok&&input.value.trim().length<3){label.textContent='Укажите причину (минимум 3 символа)';return;}panel.remove();resolve(ok?input.value:null);});panel.append(b);}status.after(panel);panel.scrollIntoView({block:'center'});});}
    var valid=()=>back.isConnected&&config.isValid();
    var money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
    var api=body=>config.identity.deposits(body,config.token);
    function selected(){return account.value===''?null:(data.people||data.accounts||[])[Number(account.value)]||null;}
    function clearQuote(){quote=null;quoteText.textContent='';}
    function controls(){
      var a=selected(),ready=!!point.value&&data.selectedPoint===point.value,locked=!transferKnown||!!transfer||!!voidRequest;back.disabled=busy;point.disabled=busy||locked;account.disabled=busy||locked||!ready;get('depReload').disabled=busy;get('depAmount').disabled=busy||locked;
      get('depState').textContent=!ready?'Выберите точку':data.enabled?(data.auto?'● Депозит включён · автозачёт включён':'● Депозит включён · ручной зачёт'):'○ Обычные выплаты · депозит выключен';
      get('depState').style.background=ready&&data.enabled?'#dcefe1':'#f0f1f0';
      mode.disabled=busy||locked||!point.value||data.selectedPoint!==point.value;credit.disabled=busy||locked||!a||!data.enabled;repay.disabled=busy||locked||!a||a.balance_kopecks<=0;
      link.hidden=!!a?.linked;link.disabled=busy||locked||!!linkPanel||!a||a.linked||!(data.people||[]).some(x=>!x.linked&&x.role!==a.role);preview.disabled=busy||locked||!a||a.balance_kopecks<=0||a.complete===false;settle.disabled=busy||locked||!quote?.token;
      balance.textContent=a?(a.linked?'✓ Роли объединены · Грумер + владелец. ':'')+'Остаток: '+money(a.balance_kopecks/100)+' · начислено: '+money(a.pending_amount):'';
      auto.disabled=busy||locked||!data.enabled||data.selectedPoint!==point.value;auto.textContent=data.auto?'Выключить автозачёт после продажи':'Включить автозачёт после продажи';
      mode.textContent=data.enabled?'Выключить депозитный режим':'Включить депозитный режим';
      voidSource.disabled=busy||locked||!a;
      voidAmount.disabled=voidReason.disabled=busy||locked||!a;
      voidButton.disabled=busy||!transferKnown||!!transfer||(!voidRequest&&(!a||!voidSources().length));
      voidButton.textContent=voidRequest?'Проверить / повторить аннулирование':'Аннулировать аванс';
      get('depVoidReset').hidden=!voidRequest;get('depVoidReset').disabled=busy;
      renderTransfer();
      renderRecovery();
    }
    function renderRecovery(){
      var panel=get('depRecovery'),r=data.auto_recovery;
      // The selected point must match the server response. No stale controls.
      panel.replaceChildren();
      panel.hidden=!r||data.selectedPoint!==point.value||!(r.pending||r.review);
      if(panel.hidden)return;
      panel.style.cssText='padding:12px;margin:12px 0;border:1px solid #d5b783;border-radius:12px';
      var title=document.createElement('strong');title.textContent='Восстановление автозачётов: ожидают '+r.pending+' · требуют сверки '+r.review;panel.append(title);
      for(const row of r.rows||[]){
        var note=document.createElement('p');note.className='work-note';
        note.textContent=(row.display_number||'Заказ #'+row.order_id)+' · '+(row.state==='pending'?'Ожидает автоматической обработки':row.reason==='context_changed'?'Изменились условия расчёта — проверьте вручную':'Требуется ручная сверка');panel.append(note);
        if(row.state==='review'){
          var b=document.createElement('button');b.type='button';b.className='work-secondary';b.disabled=busy||!transferKnown||!!transfer||!!voidRequest;b.textContent='Отметить сверенным';
          b.addEventListener('click',()=>run(async()=>{
            if(!await confirmInline('Подтвердите, что расчёт по этому заказу уже проверен вручную. Эта кнопка не выполняет зачёт и не переводит деньги.'))return;
            var p=point.value,a=selected();
            await api({action:'auto_review_ack',point:p,order_id:row.order_id,confirmed:true});
            await load(p,a);if(valid())status.textContent='Ручная сверка отмечена.';
          }));panel.append(b);
        }
      }
      if(Number(r.pending)+Number(r.review)>(r.rows||[]).length){var more=document.createElement('p');more.textContent='Показаны первые 20 записей.';panel.append(more);}
    }
    function renderTransfer(){
      var panel=get('depPending');panel.replaceChildren();panel.hidden=!transfer&&!(!transferKnown&&!busy);
      if(!transferKnown){if(!busy){var n=document.createElement('p');n.textContent='Статус операции не подтверждён. Нажмите «Обновить данные», прежде чем вносить новый аванс.';panel.append(n);}return;}
      if(!transfer)return;
      panel.style.cssText='padding:12px;margin:12px 0;background:#eef4ee;border:1px solid #b8cdbf;border-radius:12px';
      var t=transfer,done=t.state==='recorded',title=document.createElement('strong');title.textContent=(done?'✓ Записано: ':'Незавершённая операция: ')+(t.kind==='credit'?'аванс':'возврат')+' '+money(t.kopecks/100);panel.append(title);
      var who=document.createElement('p');who.textContent=t.name+' · '+t.point_name;panel.append(who);
      var add=(label,fn)=>{var b=document.createElement('button');b.type='button';b.className='work-secondary';b.textContent=label;b.disabled=busy;b.addEventListener('click',()=>run(fn));panel.append(b);};
      if(done)add('Готово · закрыть операцию',async()=>{transferKnown=false;var result=await api({action:'transfer_ack',token:t.token});transfer=result.transfer||null;transferKnown=true;get('depAmount').value='';await load(t.point,{role:t.role,id:t.recipient});if(valid())status.textContent='Операция сохранена.';});
      else{
        add('Проверить / завершить фиксацию',()=>commitTransfer(t));
        add('Отменить незаписанную операцию',async()=>{if(!await confirmInline('Отменить только незаписанную операцию? Уже проведённые записи не удаляются.'))return;transferKnown=false;var result=await api({action:'transfer_cancel',token:t.token,confirmed:true});transfer=result.transfer||null;transferKnown=true;await load(t.point,{role:t.role,id:t.recipient});if(valid())status.textContent='Незаписанная операция отменена.';});
      }
    }
    async function commitTransfer(t){
      transferKnown=false;
      var result=await api({action:'transfer_commit',token:t.token,confirmed:true});if(!valid())return;
      if(!result?.ok||!result.transfer)throw Error('Не получено подтверждение записи. Обновите данные.');
      transfer=result.transfer;transferKnown=true;
      get('depAmount').value='';await load(t.point,{role:t.role,id:t.recipient});if(valid())status.textContent=result.already?'Операция уже записана. Повторного начисления нет.':'Операция зарегистрирована.';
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
      closeLink();clearQuote();data={};transferKnown=false;account.replaceChildren();history.replaceChildren();controls();
      var d=await api({action:'overview',point:p||undefined});if(!valid())return;
      transfer=d.transfer||null;transferKnown=true;
      data={...d,selectedPoint:p||''};
      options(point,d.points||[],r=>r.name+(r.enabled?' · депозит':''),r=>r.id,'Выберите точку');point.value=p||'';
      options(account,d.people||d.accounts||[],r=>r.name+' · '+(r.linked?'Грумер + владелец':r.role==='partner'?'Грумер':'Владелец')+' · остаток '+money(r.balance_kopecks/100),(r,i)=>String(i),'Выберите получателя');
      if(keep){var i=(d.people||d.accounts||[]).findIndex(r=>(r.roles||[r]).some(m=>m.role===keep.role&&m.id===keep.id));if(i>=0)account.value=String(i);}
      refreshVoidSources();
      history.replaceChildren();
      (d.history||[]).forEach(r=>{
        var line=document.createElement('div');line.className='work-note';line.textContent=r.created_at+' · '+r.role+' #'+r.account_id+' · '+money(r.amount_kopecks/100)+' · '+(r.operation_id.startsWith('void:')?'Аннулирование аванса (не возврат денег) · '+(r.reason||'')+' · исходный аванс '+(r.source_id||''):r.operation_id);history.append(line);
        if(r.operation_id.startsWith('offset:')&&!r.reversed){
          var b=document.createElement('button');b.type='button';b.className='work-secondary';b.textContent='Отменить зачёт';
          b.addEventListener('click',()=>run(async()=>{
            if(!transferKnown||transfer||voidRequest)throw Error('Сначала завершите предыдущую операцию.');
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
    account.addEventListener('change',()=>{closeLink();clearQuote();refreshVoidSources();voidAmount.value='';voidReason.value='';controls();});
    get('depReload').addEventListener('click',()=>run(()=>load(transfer?.point||voidRequest?.point||point.value,transfer?{role:transfer.role,id:transfer.recipient}:voidRequest?{role:voidRequest.role,id:voidRequest.recipient}:selected())));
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
    async function startTransfer(kind){
      if(!transferKnown||transfer)throw Error('Сначала завершите предыдущую операцию.');
      var a=selected(),p=point.value,raw=get('depAmount').value.trim().replace(',','.');
      if(!a||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw))throw Error('Введите корректную сумму.');
      var kopecks=Math.round(Number(raw)*100);
      if(kopecks<=0)throw Error('Сумма должна быть больше нуля.');
      if(kind==='repayment'&&kopecks>a.balance_kopecks)throw Error('Возврат превышает остаток аванса.');
      var message=kind==='credit'?'Подтверждаете уже выполненный перевод ':'Партнёр уже вернул компании ';
      if(!await confirmInline(message+money(kopecks/100)+' · '+a.name+'? Новый перевод не выполняется.'))return;
      if(!valid())return;
      // Do not enable another operation after an uncertain network response.
      // The durable ticket is visible on the next overview, even after reopening MAX.
      transferKnown=false;
      var result=await api({action:'transfer_prepare',kind,point:p,role:a.role,recipient:a.id,kopecks,confirmed:true});
      if(!valid())return;
      if(!result.transfer)throw Error('Не удалось подтвердить номер операции. Обновите данные.');
      transfer=result.transfer;transferKnown=true;
      if(transfer.state==='recorded'){status.textContent='Операция уже зарегистрирована. Повторного начисления нет.';await load(p,a);return;}
      await commitTransfer(transfer);
    }
    get('depVoidReset').addEventListener('click',()=>run(async()=>{
      if(!voidRequest||!await confirmInline('Сбросить старый расчёт? Сначала сверим историю. Уже сохранённое аннулирование не будет отменено.'))return;
      const request=voidRequest;await load(request.point,{role:request.role,id:request.recipient});voidRequest=null;voidAmount.value='';voidReason.value='';
    }));
    voidSource.addEventListener('change',()=>{const source=voidSources().find(x=>x.operation_id===voidSource.value);voidAmount.value=source?String(Math.min(source.remaining_kopecks,selected()?.balance_kopecks||0)/100):'';});
    voidButton.addEventListener('click',()=>run(async()=>{
      if(!transferKnown||transfer)throw Error('Сначала завершите предыдущую операцию.');
      if(!voidRequest){
        const a=selected(),source=voidSources().find(x=>x.operation_id===voidSource.value),raw=voidAmount.value.trim().replace(',','.'),reason=voidReason.value.trim();
        if(!a||!source||!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)||reason.length<3)throw Error('Выберите исходный аванс, сумму и укажите причину.');
        const kopecks=Math.round(Number(raw)*100);
        const body={point:point.value,role:a.role,recipient:a.id,source_id:source.operation_id,kopecks,reason};
        const q=await api({action:'void_preview',...body});if(!valid())return;
        if(!q?.token)throw Error('Расчёт аннулирования не получен.');
        if(!await confirmInline('Аннулировать ошибочно внесённый аванс '+money(kopecks/100)+'? Остаток будет '+money(q.remaining_kopecks/100)+'. Подтвердите, что эта сумма не была реально перечислена. История сохранится.'))return;
        if(!valid())return;
        voidRequest={action:'void_commit',...body,token:q.token,confirmed:true};
      }
      const request=voidRequest;
      const result=await api(request);if(!valid())return;
      if(!result?.ok)throw Error('Результат не подтверждён. Повторите с тем же расчётом.');
      voidRequest=null;voidAmount.value='';voidReason.value='';
      await load(request.point,{role:request.role,id:request.recipient});
      if(valid())status.textContent=result.already?'Аннулирование уже зарегистрировано.':'Аванс аннулирован. Денежного перевода или возврата не было.';
    }));
    credit.addEventListener('click',()=>run(()=>startTransfer('credit')));
    repay.addEventListener('click',()=>run(()=>startTransfer('repayment')));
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
    run(()=>load(config.initialPoint||'',config.initialRecipient));
  }
  function openSettlements(config){
    if(!config.isValid())return;
    var root=config.root;
    root.innerHTML='<button type="button" class="work-back" id="scBack">← В кабинет</button>'+
      '<section class="work-surface"><h2>💸 Центр расчётов</h2><p class="work-note">Фиксируйте только уже выполненные переводы. MAX не отправляет деньги.</p>'+
      '<div id="scTotal" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px"></div>'+
      '<p id="scStatus" role="status" aria-live="polite" style="padding:12px;border-radius:10px;background:#eef4ee;overflow-wrap:anywhere">Загружаем расчёты…</p>'+
      '<button class="work-secondary" type="button" id="scRefresh">↻ Обновить данные</button>'+
      '<details><summary style="padding:12px 0;font-weight:650;cursor:pointer">Дополнительные разделы</summary><button class="work-secondary" type="button" id="scDeposits">Депозиты и зачёт</button><button class="work-secondary" type="button" id="scReports">Текстовые справки</button><button class="work-secondary" type="button" id="scPointNames">Названия точек</button></details><div id="scPointEditor"></div>'+
      '<label class="work-label" for="scFilter">Получатели</label><select class="work-register-input" id="scFilter"><option value="">Все роли</option><option value="partner">Грумеры / рекомендатели</option><option value="owner">Владельцы</option><option value="manager">Менеджеры</option><option value="referral">Рекомендации</option></select>'+
      '<label class="work-label" for="scState">Статус</label><select class="work-register-input" id="scState"><option value="all" selected>Все получатели</option><option value="cash">Можно выплатить</option><option value="deposit">С остатком депозита</option><option value="closed">Нет незакрытых начислений</option><option value="due">Начисления / депозиты / сверка</option><option value="review">Требует сверки</option></select>'+
      '<input id="scSearch" class="work-register-input" placeholder="Поиск по имени или точке" aria-label="Поиск получателя"><p id="scCount" class="work-note"></p><div id="scRows"></div></section>'+
      '<details class="work-surface"><summary style="font-weight:700;cursor:pointer">⏱ Часы менеджеров и табель</summary><label class="work-label">Менеджер</label><select class="work-register-input" id="scManager"></select><label class="work-label">Рабочий день (Красноярск)</label><input id="scDay" type="date" class="work-register-input"><label class="work-label">Часы / минуты</label><div style="display:grid;grid-template-columns:1fr 1fr;gap:8px"><input aria-label="Часы" id="scHours" type="number" min="0" max="24" step="1" value="0" class="work-register-input"><input aria-label="Минуты" id="scMinutes" type="number" min="0" max="59" step="1" value="0" class="work-register-input"></div><label style="display:block;margin:12px 0"><input type="checkbox" id="scHoursAck"> Подтверждаю отработанное время</label><button type="button" id="scRecord" class="work-primary">Начислить оплату часов</button><p id="scHourStatus" role="status" aria-live="polite"></p><p id="scRate" class="work-note"></p><button type="button" class="work-secondary" id="scHourEntries">Табель и исправление часов</button><div id="scHourRows"></div></details>'+
      '<details class="work-surface"><summary style="font-weight:700;cursor:pointer">История выплат по получателю</summary><select class="work-register-input" id="scHistoryPerson"></select><button type="button" id="scHistory" class="work-secondary">Показать историю</button><div id="scHistoryRows"></div></details>';
    var get=id=>root.querySelector('#'+id),back=get('scBack'),status=get('scStatus'),rows=get('scRows'),filter=get('scFilter'),search=get('scSearch'),stateFilter=get('scState'),manager=get('scManager'),day=get('scDay'),historyPerson=get('scHistoryPerson');
    var busy=false,data={},quote=null,openPanel=null;
    const paymentBlocks=new Map();
    var valid=()=>back.isConnected&&config.isValid();
    var money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
    var labels={partner:'Грумер / рекомендатель',owner:'Владелец',manager:'Менеджер',commission:'Комиссия',referral_bonus:'Рекомендации',manual_bonus:'Бонус компании',launch_bonus:'Прежний бонус запуска',hours:'Часы',all:'Все доступные начисления'};
    async function api(body){
      var timer;
      try{
        return await Promise.race([
          config.identity.settlements(body,config.token),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(body.action==='person_pdf'?'Отправка PDF не подтверждена. Проверьте личный чат MAX перед повтором.':'Сервер не ответил. Проверьте связь и повторите запрос.')),body.action==='person_pdf'?75000:25000);})
        ]);
      }finally{clearTimeout(timer);}
    }
    function options(el,items,label,value,empty){el.replaceChildren();if(empty){var o=document.createElement('option');o.textContent=empty;o.value='';el.append(o);}items.forEach((r,i)=>{var o=document.createElement('option');o.textContent=label(r);o.value=value(r,i);el.append(o);});}
    function node(tag,parent,value,cls){var el=document.createElement(tag);if(cls)el.className=cls;if(value!==undefined)el.textContent=value;if(parent)parent.append(el);return el;}
    function button(parent,label,fn,primary=false){var b=node('button',parent,label,primary?'work-primary':'work-secondary');b.type='button';b.addEventListener('click',fn);return b;}
    function text(parent,value){return node('p',parent,value,'work-note');}
    function message(target,value,error=false){if(!valid()||!target?.isConnected)return;target.textContent=value;target.style.color=error?'#a12130':'#214b39';}
    function closePanel(){quote=null;if(openPanel){openPanel.remove();openPanel=null;}}
    function locked(){return !!quote?.submitted;}
    function controls(){
      if(!valid())return;
      root.querySelectorAll('button,input,select').forEach(el=>{
        if(el.dataset.scLock==='1'){el.disabled=false;delete el.dataset.scLock;}
        if(el.dataset.scOriginal===undefined)el.dataset.scOriginal=el.disabled?'1':'0';
        el.disabled=busy||(el.dataset.scOriginal==='1');
        if(!busy)delete el.dataset.scOriginal;
      });
      if(!busy&&quote?.confirm)quote.confirm.disabled=!quote.ack.checked||!quote.select.value||!!quote.phoneDirty;
      if(!busy&&locked()){
        // An ambiguous confirmation is retried using the SAME server token.
        // Never create a replacement quote while this outcome is unresolved.
        root.querySelectorAll('button,input,select').forEach(el=>{
          if(!openPanel?.contains(el)&&!el.disabled){el.dataset.scLock='1';el.disabled=true;}
        });
        quote.select.disabled=true;quote.ack.disabled=true;
        for(const el of quote.phoneControls||[])el.disabled=true;
      }
    }
    async function run(fn,target=status,label='Выполняется…'){
      if(busy||!valid())return;busy=true;message(target,label);controls();
      try{await fn();if(valid()&&target.isConnected&&target.textContent===label)message(target,'Готово.');}
      catch(e){if(valid()){message(target,e.message||'Не удалось выполнить операцию',true);target.scrollIntoView?.({block:'center'});}}
      finally{busy=false;if(valid())controls();}
    }
    function hasDeposit(r){return (r.deposits||[]).some(d=>Number(d.balance_kopecks)!==0);}
    function needsReview(r){return !!r.review||(r.deposits||[]).some(d=>d.balance_kopecks<0||!d.can_open&&d.balance_kopecks!==0);}
    function isClosed(g){return g.members.every(r=>!(Number(r.total)>0||r.blocked||needsReview(r)));}
    function depositPools(members){
      const pools=new Map();
      for(const r of members)for(const d of r.deposits||[]){
        const prev=pools.get(d.key);
        if(!prev||!prev.deposit.can_open&&d.can_open)pools.set(d.key,{r,deposit:d});
      }
      return pools;
    }
    function remainingDeposit(g){return [...depositPools(g.members).values()].reduce((sum,{deposit:d})=>sum+Math.max(0,Number(d.balance_kopecks)||0),0);}
    function totalFor(g,fn){return g.members.reduce((sum,r)=>sum+fn(r),0);}
    function available(r){return Math.max(0,Number(r.total||0)-(r.blocked||r.review?Number(r.commission||0):0));}
    function roleLabel(r){return r.role==='partner'&&r.partner_type==='referrer'?'Рекомендатель':labels[r.role];}
    function allRows(){
      var map=new Map((data.accounts||[]).map(r=>[r.role+':'+r.id,{...r,total:0,commission:0,referral:0,manual:0,launch:0,hours:0,review:0,blocked:false}]));
      for(var r of data.rows||[]){var key=r.role+':'+r.id;map.set(key,{...map.get(key),...r});}
      return [...map.values()].sort((a,b)=>available(b)-available(a)||Number(b.total||0)-Number(a.total||0)||a.name.localeCompare(b.name,'ru'));
    }
    function allGroups(){
      const all=allRows(),byKey=new Map(all.map(r=>[r.role+':'+r.id,r]));
      // All registered accounts are present, including inactive or zero-due.
      const groups=Array.isArray(data.people)?data.people.map(person=>({person,members:person.members.map(m=>byKey.get(m.role+':'+m.id)).filter(Boolean)})):all.map(r=>({person:null,members:[r]}));
      return groups.filter(g=>g.members.length).sort((a,b)=>totalFor(b,available)-totalFor(a,available)||totalFor(b,r=>Number(r.total)||0)-totalFor(a,r=>Number(r.total)||0)||remainingDeposit(b)-remainingDeposit(a)||(a.person?.name||a.members[0].name).localeCompare(b.person?.name||b.members[0].name,'ru'));
    }
    function section(card){
      closePanel();var box=node('div',card,undefined,'work-surface');
      box.style.marginTop='12px';box.style.padding='12px';openPanel=box;return box;
    }
    function depositCards(parent,r){
      for(const d of r.deposits||[]){
        var block=node('div',parent);block.style.cssText='padding:12px;margin:10px 0;border:1px solid #b8cdbf;border-radius:12px;background:#eef4ee';
        node('strong',block,d.shared?'Общий депозит · грумер + владелец':'Депозит');
        text(block,d.point_name+' · '+(d.enabled?(d.auto?'Автозачёт включён':'Ручной зачёт'):'Режим выключен, остаток сохранён'));
        var balance=node('div',block,'Остаток: '+money(d.balance_kopecks/100));balance.style.cssText='font-size:1.35rem;font-weight:700;margin:8px 0';
        text(block,'Внесено '+money(d.advanced_kopecks/100)+' · зачтено '+money(d.offset_kopecks/100)+' · возвращено '+money(d.repaid_kopecks/100)+' · аннулировано '+money(Number(d.voided_kopecks||0)/100));
        if(d.shared)text(block,'Один авансовый остаток на обе роли. В общей сводке учитывается один раз.');
        if(d.balance_kopecks<0)text(block,'Некорректный остаток — требуется сверка.');
        if(d.can_open)button(block,'Открыть депозит / зачёт',()=>{
          if(busy||locked()||!valid())return;
          openDeposits({...config,initialPoint:d.point_id,initialRecipient:{role:r.role,id:r.id},onBack:()=>openSettlements(config)});
        });
        else text(block,'Депозит прежней точки — требуется сверка перед операциями.');
      }
    }
    function usualPayment(parent,preference,showNumber=true,custom=false,existing=null){
      var pref=preference||{},method=Object.hasOwn(data.methods||{},pref.method)?pref.method:null;
      var block=existing||node('div',parent);block.replaceChildren();block.style.cssText='padding:10px;margin:8px 0;border-radius:10px;background:#eef4ee;overflow-wrap:anywhere';
      text(block,'Обычный способ расчёта · из профиля');
      node('strong',block,method?data.methods[method]:'Не указан');
      if(!method){text(block,'Выберите фактический способ при выплате.');return block;}
      if(['sbp','mobile_balance'].includes(method)){
        if(!showNumber)return block;
        if(typeof pref.phone==='string'&&/^\+79\d{9}$/.test(pref.phone)){
          var number=node('div',block,pref.phone);number.style.cssText='font-size:1.05rem;font-weight:650;user-select:text;padding:6px 0';
          var feedback=node('p',block,'','work-note');feedback.setAttribute('role','status');feedback.setAttribute('aria-live','polite');
          button(block,'Скопировать номер',async()=>{
            if(!valid()||!block.isConnected||busy||locked())return;
            try{await navigator.clipboard.writeText(pref.phone);message(feedback,'Номер скопирован.');}
            catch(_){if(!valid()||!block.isConnected)return;var field=block.querySelector('input');if(!field){field=node('input',block,undefined,'work-register-input');field.type='text';field.readOnly=true;field.value=pref.phone;field.setAttribute('aria-label','Номер из профиля');}field.focus?.();field.select?.();message(feedback,'Скопируйте выделенный номер вручную.');}
          });
          text(block,(custom?'Отдельный номер для переводов.':'Номер из профиля.')+' Перед переводом сверьте получателя в банке.');
        }else text(block,'Корректный мобильный номер не сохранён. Уточните реквизиты.');
      }else if(method==='card'||method==='bank_account')text(block,'Реквизиты сверяйте по согласованным данным партнёра.');
      return block;
    }
    // A save with an uncertain response must never leave the old number
    // available for copying on the recipient card. Restore it only from
    // the successful server response or a fresh list.
    function updateTransferCards(members,profiles=null){
      for(const m of members){
        const fresh=profiles?.find(a=>a.role===m.role&&a.id===m.id);
        for(const a of [...(data.accounts||[]),...(data.rows||[])]){
          if(a.role!==m.role||a.id!==m.id)continue;
          if(fresh){a.ordinary_payment=fresh.ordinary_payment;a.transfer_phone_custom=fresh.transfer_phone_custom;}
          else if(a.ordinary_payment)a.ordinary_payment={...a.ordinary_payment,phone:null};
        }
        const block=paymentBlocks.get(m.role+':'+m.id);
        if(!block?.isConnected)continue;
        if(fresh)usualPayment(null,fresh.ordinary_payment,true,fresh.transfer_phone_custom,block);
        else{block.replaceChildren();text(block,'Реквизиты обновляются. Для проверки откройте расчёт или обновите список.');}
      }
    }
    function panelStatus(box){var s=node('p',box,'','work-note');s.setAttribute('role','status');s.setAttribute('aria-live','polite');return s;}
    function checkbox(box,label){var wrap=node('label',box);wrap.style.display='flex';wrap.style.alignItems='flex-start';wrap.style.gap='9px';wrap.style.margin='12px 0';var el=node('input',wrap);el.type='checkbox';node('span',wrap,label);return el;}
    function metric(parent,label,amount,count=false){var box=node('div',parent);box.style.cssText='padding:10px;border:1px solid #d5e0d6;border-radius:10px;overflow-wrap:anywhere';text(box,label);node('strong',box,count?String(amount):money(amount));}
    function transferPhoneEditor(box,q){
      var profile=q.p.transfer_phone;
      const block=node('div',box,undefined,'work-surface');block.style.cssText='padding:10px;margin:10px 0;min-width:0';
      node('h4',block,'Номер для переводов');
      var field=node('input',block,undefined,'work-register-input');field.id='scTransferPhone';field.type='tel';field.inputMode='tel';field.maxLength=40;
      field.setAttribute('aria-label','Номер для переводов');field.autocomplete='off';field.placeholder='+7 900 000-00-00';
      const hint=text(block,''),feedback=panelStatus(block);
      function display(next){
        profile=next;field.value=next.number||'';q.phoneDirty=false;
        hint.textContent=next.conflict?'Номера ролей различаются. Укажите согласованный номер для всей выплаты.':next.custom?'Сохранён отдельный номер для переводов.':'Используется основной номер, если он сохранён.';
        if(next.role_count>1)hint.textContent+=' Настройка общая для всех '+next.role_count+' ролей.';
      }
      function editable(){return valid()&&quote===q&&!q.submitted&&!busy&&block.isConnected;}
      function edited(){
        if(!editable())return;
        q.phoneDirty=field.value!==(profile.number||'');
        q.ack.checked=false;controls();
        message(feedback,q.phoneDirty?'Сохраните новый номер перед фиксацией выплаты.':'');
      }
      field.addEventListener('input',edited);
      async function save(phone){
        if(!editable())return;
        q.ack.checked=false;q.phoneDirty=true;
        updateTransferCards(profile.members||[]);
        await run(async()=>{
          const d=await api({action:'set_transfer_phone',token:q.p.token,phone,expected_revision:profile.revision,scope:profile.scope});
          if(!valid()||quote!==q||!block.isConnected)return;
          if(!d?.ok||!d.transfer_phone?.revision)throw Error('Сохранение номера не подтверждено.');
          display(d.transfer_phone);
          message(feedback,phone===null?'Основной номер восстановлен.':'Номер для переводов сохранён.');
          updateTransferCards(profile.members||[],d.profiles||[]);
        },feedback,'Сохраняем номер…');
      }
      const saveButton=button(block,'Сохранить номер для переводов',()=>{if(!field.value.trim()){message(feedback,'Введите номер или используйте основной.',true);return;}return save(field.value);});
      const reset=button(block,'Использовать основной номер',()=>save(null));
      const copy=button(block,'Скопировать номер для перевода',async()=>{
        if(!editable())return;
        if(q.phoneDirty||!profile.number){message(feedback,'Сначала сохраните согласованный номер.',true);return;}
        try{await navigator.clipboard.writeText(profile.number);message(feedback,'Номер скопирован.');}
        catch(_){if(!editable())return;field.focus?.();field.select?.();message(feedback,'Скопируйте выделенный номер вручную.');}
      });
      text(block,'Основной номер для входа и связи не меняется. Перед переводом сверьте имя получателя в банке.');
      q.phoneControls=[field,saveButton,reset,copy];display(profile);
    }
    async function showQuote(r,kind,card,person=null){
      if(busy||locked()||!valid())return;
      var box=section(card);box.id='scQuote';node('h3',box,'Проверка выплаты · '+(person?person.name:r.name));var local=panelStatus(box);
      box.scrollIntoView?.({block:'center'});
      await run(async()=>{
        var p=await api(person?{action:'person_preview',role:r.role,id:r.id,person_key:person.key}:{action:'preview',role:r.role,id:r.id,key:r.key,kind});if(!valid()||openPanel!==box)return;
        if(!p?.token||!(p.amount>0)||person&&(!Array.isArray(p.parts)||!p.parts.length||!Array.isArray(p.members)||!p.members.length))throw Error('Не получен расчёт. Обновите начисления.');
        node('h3',box,money(p.amount));text(box,'Деньги уже должны быть переведены получателю.');
        if(person){
          text(box,'Один перевод получателю; все доступные начисления по ролям будут зафиксированы вместе. Комиссии, заблокированные депозитом или сверкой, не включаются.');
          for(const part of p.parts)text(box,roleLabel(part)+(part.point?' · '+part.point:'')+' — '+money(part.amount));
        }
        var pref=p.ordinary_payment||(person?{}:r.ordinary_payment)||{};
        usualPayment(box,pref,!p.transfer_phone);
        if(p.payment_preferences_differ)text(box,'Способы или реквизиты ролей различаются либо не заполнены. Сверьте получателя в банке и выберите один фактический способ для всей суммы.');
        for(var s of p.sections||[]){text(box,(person?(labels[s.role]||s.role)+' · ':'')+'Комиссия '+money(s.commission)+' · заказов '+s.orders+' · бонусы '+money(s.bonus));
          for(var b of s.bonuses||[])text(box,(b.type==='manual_bonus'?'Бонус компании':(s.role||r.role)==='manager'?'Бонус запуска':'Рекомендация')+' '+money(b.amount)+' · '+(b.accrued_at||'без даты'));
          for(var a of s.adjustments||[])text(box,'Удержание за возврат '+(a.order_code||'')+' · '+money(a.amount));}
        for(var w of p.hours||[])text(box,w.work_day+' · '+w.minutes+' мин · '+money(w.amount));
        var select=node('select',box,undefined,'work-register-input');select.setAttribute('aria-label','Фактический способ выплаты');
        options(select,Object.entries(data.methods||{}),x=>x[1],x=>x[0],'Выберите фактический способ');
        if(Object.hasOwn(data.methods||{},pref.method))select.value=pref.method;
        text(box,'Можно выбрать другой фактический способ: сохранённое предпочтение партнёра не изменится.');
        var ack=checkbox(box,'Подтверждаю: деньги уже переданы или переведены. Зафиксировать выплату в реестре.');
        var q={p,select,ack,confirm:null,submitted:false,method:null,phoneDirty:false};quote=q;
        if(p.transfer_phone)transferPhoneEditor(box,q);
        q.confirm=button(box,'Зафиксировать выплату '+money(p.amount),()=>run(async()=>{
          if(quote!==q||!ack.checked||!select.value||q.phoneDirty)throw Error('Сохраните номер, подтвердите фактическую выплату и выберите способ.');
          q.submitted=true;q.method=q.method||select.value;
          // A timeout or response loss does not authorize creating a second
          // quote. Repeating this same token is idempotent on the server.
          var result;
          try{result=await api({action:'confirm',token:p.token,method:q.method,confirmed:true});}
          catch(e){q.confirm.textContent='Проверить / повторить фиксацию';message(local,'Ответ не подтверждён: '+(e.message||'ошибка связи')+'. Повторите эту же операцию или сверяйте историю. Новый перевод не нужен.',true);return;}
          if(!result?.ok||Number(result.amount)!==Number(p.amount)){q.confirm.textContent='Проверить / повторить фиксацию';message(local,'Результат не подтверждён. Повторите с тем же расчётом.',true);return;}
          q.submitted=false;
          var notice=(result.already?'Выплата уже зафиксирована: ':'✓ Выплата зафиксирована: ')+money(result.amount)+' · '+(person?person.name:r.name);
          message(status,notice);message(local,notice);q.confirm.disabled=true;q.confirm.dataset.scOriginal='1';quote=null;
          try{await load();if(valid())message(status,notice);}catch(e){if(valid())message(status,notice+'. Список не обновился: нажмите «Обновить данные».',true);}
          status.scrollIntoView?.({block:'center'});
        },local,'Фиксируем выплату…'),true);
        ack.addEventListener('change',controls);select.addEventListener('change',controls);
        button(box,'Отмена',()=>{if(!busy&&!q.submitted)closePanel();});
        button(box,'Проверить историю / обновить список',()=>run(async()=>{
          // Explicit escape from an uncertain or expired quote. Read history
          // first; no additional payout or new token is created by this button.
          const histories=[];
          for(const m of person?p.members:[r]){
            const h=await api({action:'history',role:m.role,id:m.id});if(!valid()||openPanel!==box)return;
            histories.push({m,rows:h.rows||[]});
          }
          var history=node('div',box);node('h4',history,'Последние записи реестра');
          for(const h of histories){if(person)node('h4',history,roleLabel(h.m));renderHistory(history,h.rows);}
          q.confirm.textContent='Проверить / повторить фиксацию';
          if(!q.submitted)return;
          if(!history.querySelector('[data-sc-release]')){
            var release=checkbox(history,'Я сверил реестр и фактический перевод. Закрыть этот расчёт.');
            var done=button(history,'Закрыть расчёт и обновить',()=>{if(!release.checked||busy)return;q.submitted=false;closePanel();run(load,status,'Обновляем список…');});
            done.dataset.scRelease='1';
          }
        },local,'Читаем историю…'));
        message(local,'Выберите способ и подтвердите факт перевода.');
      },local,'Рассчитываем сумму…');
    }
    function renderHistory(target,items){
      if(!items.length)text(target,'История пуста.');
      for(var r of items)text(target,(r.paid_at||'Дата не указана')+' · '+(labels[r.type]||r.type)+' · '+money(r.amount)+' · '+(r.cancelled?'Отменено':(data.methods?.[r.method]||(r.method==='deposit'?'Зачёт аванса':r.method)||'Способ не указан')));
    }
    // Read-only presentation. Preserve the authoritative totals and use role
    // rows only when they reconcile with each of the recorded categories.
    function reportSummary(d){
      var t=d.totals||{},categories=[['commission','Вознаграждение за продажи'],['bonuses','Дополнительные бонусы'],['hours','Оплата рабочих часов']];
      var amount=v=>Number(v||0),cents=v=>Math.round(amount(v)*100);
      var validReferral=source=>cents(source?.referral_bonuses)>=0&&cents(source?.referral_bonuses)<=cents(source?.bonuses);
      var referral=cents(t.referral_bonuses),split=Object.hasOwn(t,'referral_bonuses')&&validReferral(t);
      var entries=(source,suffix='')=>categories.map(([k,label])=>({label:label+suffix,amount:k==='bonuses'&&split?(cents(source?.bonuses)-cents(source?.referral_bonuses))/100:amount(source?.[k])})).filter(x=>x.amount!==0);
      var sections=Array.isArray(d.sections)?d.sections:[];
      var hasRoles=sections.length>1&&sections.every(s=>s.totals&&s.role_label)&&categories.every(([k])=>sections.reduce((n,s)=>n+cents(s.totals[k]),0)===cents(t[k]))&&(!split||sections.every(s=>validReferral(s.totals))&&sections.reduce((n,s)=>n+cents(s.totals.referral_bonuses),0)===referral);
      var components=hasRoles?sections.flatMap(s=>entries(s.totals,' · '+s.role_label.replace('Грумер / рекомендатель','Грумер')+(s.point?' · '+s.point:''))):entries(t);
      if(split&&referral)components.push({label:'Бонусы за рекомендации',amount:referral/100});
      var total=amount(t.accrued),reconciled=components.reduce((n,x)=>n+cents(x.amount),0)===cents(total);
      var nonzero=rows=>rows.map(([label,value])=>({label,amount:amount(value)})).filter(x=>x.amount!==0);
      var settlements=nonzero([['Выплачено за период (по учёту)',t.cash_paid],['Зачтено из аванса за период',t.deposit_settled],['Внесено авансов за период',t.advances],['Аннулировано авансов',t.voided_advances],['Удержано за возвраты',t.refund_offsets]]);
      var review=nonzero([['Начисления, требующие сверки (не входят в итог)',t.held]]);
      var c=d.current||{},current=d.current?nonzero([['К выплате сейчас',c.cash],['Остаток аванса сейчас',amount(c.deposit_balance_kopecks)/100],['Незакрытые начисления сейчас',c.pending],['Недоступно к денежной выплате сейчас',c.blocked]]):[];
      return {components,total,reconciled,settlements,review,current,
        settlementNote:'Выплаты и зачёты не входят в сумму начислений за этот период и могут относиться к другим периодам.',
        currentNote:'Остатки и доступная выплата на сегодня, независимо от выбранного периода.',
        mismatchNote:'Сумма слагаемых отличается от итога в учёте. Требуется сверка; суммы не изменены.'};
    }
    function reportProducts(x){
      if(x.kind!=='commission'||!Array.isArray(x.products))return '';
      if(!x.products.length)return 'Состав покупки не сохранён';
      return 'Продано: '+x.products.map(p=>(p.name||'Товар без сохранённого названия')+(p.weight?' ('+p.weight+')':'')+(Number.isSafeInteger(p.qty)&&p.qty>0?' × '+p.qty:'')).join('; ');
    }
    function reportDate(x){
      var date=String(x.date||'');
      if(!/^\d{4}-\d\d-\d\d$/.test(date))return date;
      var day=date.slice(8,10)+'.'+date.slice(5,7)+'.'+date.slice(0,4);
      return x.kind==='commission'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(x.order_time||'')?day+', '+x.order_time:day;
    }
    function saleFields(s,common){
      return [s.date,[s.ref,s.products,!common?s.point:''].filter(Boolean).join(' · '),s.base||'—',s.rate||'—',money(s.amount),s.status||'',s.extra||''];
    }
    function saleLegend(){return 'Без отметки — не закрыто; В — выплачено по учёту; А — зачтено авансом; ! — особый статус. Прочерк — нет подтверждённых данных.';}
    function reportText(d){
      var summary=reportSummary(d),lines=['ХвостМаркет — отчёт по расчётам',d.recipient.name+' · '+d.recipient.role_label,'Период: '+d.period.start+' — '+d.period.end+' (Красноярск)','','НАЧИСЛЕНИЯ ЗА ПЕРИОД'];
      for(var x of summary.components)lines.push(x.label+': '+money(x.amount));
      if(!summary.components.length&&summary.total===0)lines.push('Нет начислений за период.');
      else lines.push('Итого начислено: '+money(summary.total));
      if(!summary.reconciled)lines.push(summary.mismatchNote);
      function addGroup(title,rows,note){if(rows.length){lines.push('',title);for(var x of rows)lines.push(x.label+': '+money(x.amount));if(note)lines.push(note);}}
      addGroup('ТРЕБУЕТ СВЕРКИ',summary.review);
      addGroup('ВЫПЛАТЫ И ДВИЖЕНИЯ АВАНСОВ ЗА ПЕРИОД',summary.settlements,summary.settlementNote);
      addGroup('ТЕКУЩИЕ ОСТАТКИ',summary.current,summary.currentNote);
      if(d.current&&!summary.current.length)lines.push('','На сегодня нет незакрытых начислений и авансовых остатков.');
      var compact=d.compact_accruals;
      if(compact?.sales?.length){
        lines.push('','ПРОДАЖИ ('+compact.sales.length+')');
        if(compact.point)lines.push('Точка: '+compact.point);
        lines.push('Дата / время | Товар | База, ₽ | Ставка | Начисление | Статус / уточнение');
        for(var s of compact.sales)lines.push(saleFields(s,compact.point).filter((v,i)=>i<5||v).join(' | '));
        lines.push(saleLegend());
      }
      for(var [title,items] of [['ДРУГИЕ НАЧИСЛЕНИЯ',compact?compact.other:d.accruals||[]],['ОПЕРАЦИИ',d.operations||[]]]){if(!items.length)continue;lines.push('',title);for(var x of items)lines.push(reportDate(x)+' · '+x.label+' · '+money(x.amount)+' · '+x.status+(x.role_label?' · '+x.role_label:'')+(x.point?' · '+x.point:'')+(reportProducts(x)?' · '+reportProducts(x):'')+(x.detail?' · '+x.detail:''));}
      lines.push('',...(d.notes||[]),'','С уважением, команда ХвостМаркет');return lines.join('\n');
    }
    // One button per verified recipient. Do not simulate a combined
    // payment by confirming several independent client-side requests.
    function paymentActions(parent,members,card,person=null){
      const payable=members.filter(r=>available(r)>0);
      if(!payable.length)return;
      const actions=node('div',parent);
      actions.style.cssText='display:grid;gap:6px;margin:10px 0;min-width:0';
      const amount=payable.reduce((sum,r)=>sum+available(r),0);
      button(actions,'Рассчитать выплату · '+money(amount),()=>showQuote(payable[0],'all',card,person),true);
    }
    async function showReport(r,card,person=null,members=[r]){
      if(busy||locked()||!valid())return;
      var box=section(card);box.id='scReport';node('h3',box,'Отчёт · '+(person?person.name:r.name));
      // Closing a read-only report must not depend on network availability.
      // Ignore responses for a dismissed/replaced panel; never clear an
      // uncertain payment quote from an old report's handler.
      var generation=0,reportLoading=false;
      function closeReport(){
        if(busy||locked()||openPanel!==box)return;
        generation++;closePanel();
        card.scrollIntoView?.({block:'start'});
      }
      button(box,'Закрыть отчёт',closeReport);
      var select=node('select',box,undefined,'work-register-input');select.setAttribute('aria-label','Период отчёта');
      options(select,[['cycle','Последний закрытый период 25–24'],['calendar','Предыдущий календарный месяц']],x=>x[1],x=>x[0]);
      var local=panelStatus(box),content=node('div',box);
      function renderReport(d){
        content.replaceChildren();node('h4',content,d.period.start+' — '+d.period.end+' · Красноярск');text(content,d.recipient.role_label);
        var summary=reportSummary(d);
        node('h4',content,'Начисления за период');
        var breakdown=node('div',content);
        breakdown.style.cssText='padding:12px;border:1px solid #d5e0d6;border-radius:12px';
        function amountRow(parent,x,total=false){
          var row=node('div',parent);
          row.style.cssText='display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:8px 0;'+(total?'border-top:1px solid #aebfb3;margin-top:4px;color:#234e3d;font-weight:700;':'');
          var label=node('span',row,x.label);label.style.cssText='min-width:0;overflow-wrap:anywhere';
          var value=node('strong',row,money(x.amount));value.style.cssText='flex:none;white-space:nowrap;'+(total?'font-size:1.2em':'');
        }
        for(var x of summary.components)amountRow(breakdown,x);
        if(!summary.components.length&&summary.total===0)text(breakdown,'Нет начислений за период.');
        else amountRow(breakdown,{label:'Итого начислено',amount:summary.total},true);
        if(!summary.reconciled)text(content,summary.mismatchNote);
        function showGroup(title,rows,note){
          if(!rows.length)return;
          node('h4',content,title);
          var group=node('div',content);
          group.style.cssText='padding:4px 12px;border:1px solid #d5e0d6;border-radius:12px';
          for(var x of rows)amountRow(group,x);
          if(note)text(content,note);
        }
        showGroup('Требует отдельной сверки',summary.review);
        showGroup('Выплаты и движения авансов за период',summary.settlements,summary.settlementNote);
        showGroup('Текущие остатки',summary.current,summary.currentNote);
        if(d.current&&!summary.current.length)text(content,'На сегодня нет незакрытых начислений и авансовых остатков.');
        var compact=d.compact_accruals;
        if(compact?.sales?.length){
          var saleDetails=node('details',content);saleDetails.open=true;node('summary',saleDetails,'Продажи ('+compact.sales.length+')');
          if(compact.point)text(saleDetails,'Точка: '+compact.point);
          var scroll=node('div',saleDetails);scroll.style.cssText='max-width:100%;overflow-x:auto';
          var table=node('table',scroll);table.style.cssText='border-collapse:collapse;font-size:12px;width:max-content;min-width:100%;white-space:nowrap';
          function tableRow(fields,header=false){
            var tr=node('tr',table);
            for(var value of fields){var td=node(header?'th':'td',tr,value);td.style.cssText='padding:7px 8px;text-align:left;border-bottom:1px solid #dce5dc;white-space:nowrap';}
          }
          tableRow(['Дата / время','Товар','База, ₽','Ставка','Начисление','Статус','Уточнение'],true);
          for(var s of compact.sales)tableRow(saleFields(s,compact.point));
          text(saleDetails,saleLegend());
        }
        for(var [title,items] of [['Другие начисления',compact?compact.other:d.accruals||[]],['Все операции',d.operations||[]]]){
          if(!items.length)continue;
          var details=node('details',content);details.open=true;node('summary',details,title+' ('+items.length+')');
          for(var x of items){var line=node('div',details);line.style.cssText='padding:9px 0;border-bottom:1px solid #dce5dc';node('strong',line,x.label+' · '+money(x.amount));text(line,reportDate(x)+' · '+x.status+(x.role_label?' · '+x.role_label:'')+(x.point?' · '+x.point:''));if(reportProducts(x))text(line,reportProducts(x));if(x.detail)text(line,x.detail);}
        }
        if(d.notes?.length){var notes=node('details',content);node('summary',notes,'Примечания к отчёту');for(var n of d.notes)text(notes,n);}
        var full=reportText(d);
        button(content,'Скопировать полный отчёт',async()=>{
          if(!valid()||openPanel!==box)return;
          try{await navigator.clipboard.writeText(full);message(local,'Отчёт скопирован.');}
          catch(_){var field=content.querySelector('textarea');if(!field){field=node('textarea',content);field.className='work-register-input';field.readOnly=true;field.rows=12;field.value=full;}field.focus();field.select();message(local,'Выделите и скопируйте отчёт вручную.');}
        });
      }
      async function generate(){
        if(busy||locked()||!valid()||openPanel!==box||reportLoading)return;
        reportLoading=true;const request=++generation,period=select.value;
        const current=()=>valid()&&openPanel===box&&generation===request;
        message(local,'Формируем отчёт…');
        try{
          const d=await api(person?{action:'person_report',role:r.role,id:r.id,person_key:person.key,period}:{action:'monthly_report',role:r.role,id:r.id,period});
          if(!current())return;
          if(!d?.period||!d?.recipient)throw Error('Отчёт не получен.');
          renderReport(d);message(local,'Отчёт сформирован. Выплаты не изменены.');
        }catch(e){if(current())message(local,e.message||'Не удалось сформировать отчёт',true);}
        finally{if(generation===request)reportLoading=false;}
      }
      button(box,'Сформировать отчёт',generate,true);
      if(members.some(r=>available(r)>0)){
        node('h4',box,'Перейти к выплате');
        text(box,'Текущий доступный остаток. Сумма будет заново проверена перед фиксацией; новый перевод не выполняется.');
        paymentActions(box,members,card,person);
      }
      button(box,'Закрыть отчёт',closeReport);
      select.addEventListener('change',()=>{generation++;reportLoading=false;content.replaceChildren();message(local,'Выберите «Сформировать отчёт».');});
      box.scrollIntoView?.({block:'start'});await generate();
    }
    function showPdf(r,card,person=null){
      if(busy||locked()||!valid())return;
      var box=section(card);node('h3',box,'PDF · '+(person?person.name:r.name));
      text(box,'Отчёт формируется на Яндексе только по нажатию кнопки и отправляется в ваш личный чат MAX. Партнёру не отправляется.');
      var select=node('select',box,undefined,'work-register-input');select.setAttribute('aria-label','Период PDF');
      options(select,[['cycle','Последний закрытый период 25–24'],['calendar','Предыдущий календарный месяц']],x=>x[1],x=>x[0]);
      var local=panelStatus(box);
      button(box,'Сформировать и получить PDF',()=>run(async()=>{
        const body={action:'person_pdf',role:r.role,id:r.id,period:select.value,...(person?{person_key:person.key}:{})};
        const d=await api(body);
        if(!valid()||openPanel!==box)return;
        if(d?.ok!==true||d.delivery!=='private_max')throw Error('Отправка PDF не подтверждена. Проверьте личный чат MAX.');
        message(local,'PDF за '+d.start+' — '+d.end+' отправлен в ваш личный чат с ботом MAX.');
      },local,'Формируем PDF на Яндексе и отправляем в MAX…'),true);
      button(box,'Закрыть',()=>{if(!busy)closePanel();});
      box.scrollIntoView?.({block:'start'});
    }
    function renderRole(r,card,grouped=false){
      if(!grouped){node('h3',card,r.name);if(!(r.deposits||[]).length)text(card,'Остаток депозита: '+money(0));depositCards(card,r);if(isClosed({members:[r]}))text(card,'Нет незакрытых начислений');}
      text(card,roleLabel(r)+(r.point?' · '+r.point:'')+(r.active===0?' · Неактивен':''));
        paymentBlocks.set(r.role+':'+r.id,usualPayment(card,r.ordinary_payment,true,r.transfer_phone_custom));
        var cash=available(r),headline=node('div',card);headline.style.cssText='display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 0';
        node('span',headline,cash>0?'К выплате':r.review?'Требует сверки':r.blocked?'Депозит':'Нет суммы к выплате');node('strong',headline,money(cash)).style.fontSize='1.35rem';
        var breakdown=[['Комиссия',r.commission],['Рекомендации',r.referral],['Бонусы',Number(r.manual||0)+Number(r.launch||0)],['Часы',r.hours]].filter(x=>x[1]>0);
        if(breakdown.length)text(card,breakdown.map(x=>x[0]+' '+money(x[1])).join(' · '));
        if(r.blocked||hasDeposit(r)&&r.deposits.some(d=>d.balance_kopecks>0))text(card,'Депозит: комиссия закрывается зачётом, не денежной выплатой.');
        if(r.review)text(card,'Возвраты требуют сверки; комиссия исключена из доступной выплаты.');
        if(cash>0&&!grouped)paymentActions(card,[r],card);
        var kinds=[['commission',r.blocked||r.review?0:r.commission],['referral_bonus',r.referral],['manual_bonus',r.manual],['launch_bonus',r.launch],['hours',r.hours]].filter(x=>x[1]>0);
        if(kinds.length>1){var more=node('details',card);node('summary',more,'Выплатить отдельно');for(var [kind,amount] of kinds){let k=kind;button(more,labels[k]+' · '+money(amount),()=>showQuote(r,k,card));}}
        if(!grouped){button(card,'📄 Отчёт за прошедший месяц',()=>showReport(r,card));button(card,'📥 PDF за прошедший период',()=>showPdf(r,card));}
        button(card,'История выплат',()=>{if(busy||locked())return;var box=section(card);node('h4',box,'История · '+r.name);var local=panelStatus(box);run(async()=>{var d=await api({action:'history',role:r.role,id:r.id});if(valid()&&openPanel===box){renderHistory(box,d.rows||[]);message(local,'История обновлена.');}},local,'Загружаем историю…');});
    }
    function render(){
      if(locked())return;closePanel();paymentBlocks.clear();rows.replaceChildren();
      var q=search.value.trim().toLowerCase(),groups=allGroups();
      function roleMatch(r){return !filter.value||(filter.value==='referral'?r.referral>0||r.partner_type==='referrer':r.role===filter.value);}
      function stateMatch(g){
        switch(stateFilter.value){
          case 'cash':return g.members.some(r=>available(r)>0);
          case 'deposit':return remainingDeposit(g)>0;
          case 'closed':return isClosed(g);
          case 'review':return g.members.some(needsReview);
          case 'due':return g.members.some(r=>r.total>0||r.blocked||hasDeposit(r)||needsReview(r));
          default:return true;
        }
      }
      var visible=groups.filter(g=>g.members.some(roleMatch)&&stateMatch(g)&&(!q||(g.person?.name||'').toLowerCase().includes(q)||g.members.some(r=>(r.name+' '+(r.point||'')).toLowerCase().includes(q)||(r.deposits||[]).some(d=>String(d.point_name||'').toLowerCase().includes(q)))));
      get('scCount').textContent='Показано '+visible.length+' из '+groups.length+' получателей';
      if(!visible.length)text(rows,'Нет получателей по выбранным условиям. Для отчётов выберите «Все получатели».');
      for(const g of visible){
        const card=node('article',rows,undefined,'work-surface');card.style.cssText='padding:14px;margin:12px 0;border:1px solid #d5e0d6;border-radius:12px';
        if(!g.person){renderRole(g.members[0],card);continue;}
        const person=g.person, c=person.current||{};
        node('h3',card,person.name);
        text(card,[...new Set(g.members.map(roleLabel))].join(' + ')+(g.members.some(r=>r.point)?' · '+[...new Set(g.members.map(r=>r.point).filter(Boolean))].join(', '):''));
        var grid=node('div',card);grid.style.cssText='display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px';
        metric(grid,'Незакрытые начисления',c.pending);metric(grid,'К отдельной выплате',c.cash);
        metric(grid,'Остаток депозита',remainingDeposit(g)/100);metric(grid,'Зачтено авансом за всё время',Number(c.deposit_settled_kopecks||0)/100);
        if(isClosed(g))text(card,'Нет незакрытых начислений');
        if(g.members.every(r=>r.active===0))text(card,'Все роли неактивны');
        if(g.members.some(needsReview))text(card,'Требуется сверка начислений или депозита.');
        text(card,'Заработок за выбранный период и полный состав начислений — в общем отчёте.');
        for(const {r,deposit} of depositPools(g.members).values())depositCards(card,{...r,deposits:[deposit]});
        paymentActions(card,g.members,card,person);
        button(card,'📄 Общий отчёт за период',()=>showReport(g.members[0],card,person,g.members),true);
        button(card,'📥 PDF за прошедший период',()=>showPdf(g.members[0],card,person));
        var details=node('details',card);details.open=g.members.length===1;
        node('summary',details,'Расчёты и история по ролям ('+g.members.length+')');
        for(const r of g.members){
          var roleCard=node('section',details,undefined,'work-surface');roleCard.style.cssText='margin-top:10px;padding:10px;border:1px solid #dce5dc;border-radius:10px';
          renderRole(r,roleCard,true);
        }
      }
    }
    async function load(){
      var d=await api({action:'list'});if(!valid())return;data=d;closePanel();
      var grid=get('scTotal');grid.replaceChildren();metric(grid,'Всего начислено',d.total);metric(grid,'К обычной выплате',d.cash_total);metric(grid,'Заблокировано / зачёт',Math.max(0,d.total-d.cash_total));var groups=allGroups();metric(grid,'Получателей к выплате',groups.filter(g=>g.members.some(r=>available(r)>0)).length,true);metric(grid,'Остаток депозитов по сети',(d.deposits?.balance_kopecks||0)/100);metric(grid,'Депозитов с остатком',d.deposits?.people||0,true);metric(grid,'Всего получателей',groups.length,true);metric(grid,'Без незакрытых начислений',groups.filter(isClosed).length,true);
      var keep=manager.value;options(manager,d.managers||[],r=>r.full_name,r=>String(r.id),'Выберите менеджера');if(keep)manager.value=keep;
      day.max=d.today;if(!day.value)day.value=d.today;day.min='2026-12-19';
      get('scRate').textContent='Ставка '+money(d.rate)+'/час. Одна подтверждённая запись на менеджера за дату.';
      var person=historyPerson.value;options(historyPerson,d.accounts||[],r=>roleLabel(r)+' · '+r.name,r=>r.role+':'+r.id,'Выберите получателя');if(person)historyPerson.value=person;
      render();
    }
    back.addEventListener('click',()=>{if(!busy&&!locked())config.onBack();});
    get('scDeposits').addEventListener('click',()=>{if(!busy&&!locked())openDeposits({...config,onBack:()=>openSettlements(config)});});
    get('scReports').addEventListener('click',()=>{if(!busy&&!locked())open({...config,onBack:()=>openSettlements(config)});});
    get('scPointNames').addEventListener('click',()=>run(async()=>{
      if(locked())return;
      closePanel();const target=get('scPointEditor');target.replaceChildren();
      const box=node('div',target,undefined,'work-surface');openPanel=box;
      node('h3',box,'Изменить название точки');text(box,'ID точки, QR-коды, товары, адрес и история заказов сохраняются.');
      const local=panelStatus(box),result=await api({action:'point_names'});if(!valid()||openPanel!==box)return;
      const points=result.points||[],choose=node('select',box,undefined,'work-register-input');
      choose.setAttribute('aria-label','Выберите точку');
      options(choose,points,p=>p.name+' · '+p.addr+(p.active===0?' · неактивна':''),p=>p.id,'Выберите точку');
      const name=node('input',box,undefined,'work-register-input');name.placeholder='Новое название';name.maxLength=120;
      const ack=checkbox(box,'Подтверждаю изменение названия точки');
      choose.addEventListener('change',()=>{name.value=points.find(p=>p.id===choose.value)?.name||'';ack.checked=false;});
      button(box,'Сохранить название',()=>run(async()=>{
        const p=points.find(p=>p.id===choose.value);
        if(!p||!name.value.trim()||!ack.checked)throw Error('Выберите точку, введите название и подтвердите изменение.');
        const d=await api({action:'rename_point',point:p.id,expected_name:p.name,name:name.value.trim(),confirmed:true});
        if(!valid()||!d?.ok)throw Error('Название не подтверждено.');
        await load();message(status,'Название точки сохранено: '+d.name);
      },local,'Сохраняем название…'),true);
      button(box,'Закрыть',()=>{if(!busy)closePanel();});
    },status,'Загружаем точки…'));
    get('scRefresh').addEventListener('click',()=>{if(!locked())run(load,status,'Обновляем расчёты…');});
    for(var el of [filter,stateFilter,search])el.addEventListener(el===search?'input':'change',()=>{if(!busy&&!locked())render();});
    get('scRecord').addEventListener('click',()=>run(async()=>{
      var h=Number(get('scHours').value),m=Number(get('scMinutes').value),minutes=h*60+m,id=Number(manager.value);
      if(!Number.isInteger(h)||h<0||h>24||!Number.isInteger(m)||m<0||m>59||minutes<=0||minutes>1440||!id||!day.value||!get('scHoursAck').checked)throw Error('Введите время и подтвердите, что оно отработано.');
      var result=await api({action:'record_hours',id,day:day.value,minutes,confirmed:true});
      if(!valid())return;get('scHoursAck').checked=false;message(get('scHourStatus'),(result.inserted?'Начислено: ':'Уже начислено: ')+money(result.amount));await load();
    },get('scHourStatus'),'Начисляем часы…'));
    async function loadHourEntries(){
      var id=Number(manager.value),target=get('scHourRows');target.replaceChildren();if(!id)throw Error('Выберите менеджера.');
      var result=await api({action:'hour_entries',id});if(!valid())return;
      for(var row of result.rows){
        let w=row,line=node('div',target);text(line,w.work_day+' · '+w.minutes+' мин · '+money(w.amount)+(w.payout_id?' · выплачено':' · ожидает выплаты'));
        if(!w.payout_id)button(line,'Исправить часы',()=>{
          if(busy||locked()||line.querySelector('input'))return;
          var input=node('input',line,undefined,'work-register-input');input.type='number';input.min='1';input.max='1440';input.value=String(w.minutes);input.setAttribute('aria-label','Количество минут');
          var reason=node('input',line,undefined,'work-register-input');reason.placeholder='Причина исправления';reason.maxLength=300;
          var ack=checkbox(line,'Подтверждаю исправление часов');
          button(line,'Сохранить исправление',()=>run(async()=>{
            if(!ack.checked||!Number.isInteger(Number(input.value))||Number(input.value)<1||Number(input.value)>1440||reason.value.trim().length<3)throw Error('Укажите минуты, причину и подтвердите исправление.');
            await api({action:'correct_hours',entry_id:w.id,expected_minutes:w.minutes,minutes:Number(input.value),reason:reason.value.trim(),confirmed:true});
            await load();await loadHourEntries();message(get('scHourStatus'),'Часы исправлены.');
          },get('scHourStatus'),'Исправляем часы…'),true);
        });
      }
      if(!result.rows.length)text(target,'Нет записей.');
    }
    get('scHourEntries').addEventListener('click',()=>run(loadHourEntries,get('scHourStatus'),'Загружаем табель…'));
    manager.addEventListener('change',()=>get('scHourRows').replaceChildren());
    get('scHistory').addEventListener('click',()=>run(async()=>{
      var [role,id]=historyPerson.value.split(':');if(!role)throw Error('Выберите получателя.');
      var result=await api({action:'history',role,id:Number(id)});if(!valid())return;
      var target=get('scHistoryRows');target.replaceChildren();renderHistory(target,result.rows||[]);
    }));
    run(load,status,'Загружаем расчёты…');
  }
  window.HvostMaxRewardReports={open:open,openDeposits:openDeposits,openSettlements:openSettlements};
})();
