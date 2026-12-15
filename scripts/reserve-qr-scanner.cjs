/* Reserve checkout QR scanner. No requests to the primary shop or third-party decoder.
 * Browser and Node share the same strict parser and basket planner. */
(function(root,factory){
  'use strict';
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else if(root&&root.document)api.mount(root);
})(typeof window==='undefined'?null:window,function(){
  'use strict';
  const MAIN='xn--80adktilqfjfx.xn--p1ai';
  const LEGACY=new URL('https://тайга-корм.рф').hostname;
  const HOSTS=new Set([MAIN,'www.'+MAIN,LEGACY,'www.'+LEGACY,
    'xn----7sbal3ajopsm.xn--p1ai','www.xn----7sbal3ajopsm.xn--p1ai',
    'taiga-feed.ru','www.taiga-feed.ru','pay.'+MAIN,'qr.'+MAIN]);
  const TRACKING=new Set(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','yclid','fbclid','msclkid']);
  const pointOk=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
  const productOk=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v!=='.'&&v!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f]/u.test(v);
  function parseCode(raw){
    try{
      if(typeof raw!=='string'||raw.length>2048||/[\u0000-\u001f\u007f\\]/.test(raw))return null;
      const u=new URL(raw.trim());
      if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.port||u.hash||!HOSTS.has(u.hostname))return null;
      const params=new URLSearchParams(u.search);
      const tracking=[];
      for(const [key,value] of params){
        if(params.getAll(key).length!==1)return null;
        if(TRACKING.has(key)){
          if(value.length>512||/[\u0000-\u001f\u007f]/.test(value))return null;
          tracking.push(key);
        }else if(!['ref','product'].includes(key))return null;
      }
      for(const key of tracking)params.delete(key);
      const path=u.pathname;
      let point,product;
      const m=path.match(/^\/(?:q\/)?p\/([^/]+)\/([^/]+)\/?$/);
      if(m){
        if([...params.keys()].length)return null;
        point=decodeURIComponent(m[1]);product=decodeURIComponent(m[2]);
      }else if(['/','/p','/p/','/q','/q/'].includes(path)&&Array.from(params.keys()).length===2){
        point=params.get('ref');product=params.get('product');
      }else return null;
      if(!pointOk(point)||!productOk(product)||product==='__sample__')return null;
      return {point,product};
    }catch(_){return null;}
  }
  const bad=message=>({ok:false,message});
  function planScan({code,points,variants,selectedPoint='',rows,variantId}){
    if(!code||!Array.isArray(points)||!Array.isArray(variants)||!Array.isArray(rows)||rows.length!==5)
      return bad('Не удалось прочитать товар. Выберите его вручную.');
    if(!points.some(p=>p.id===code.point))return bad('Эта точка не найдена в резервном каталоге. Уточните у сотрудника.');
    if(rows.some(r=>r.id)&&selectedPoint!==code.point)
      return bad('Этот QR относится к другой точке. Завершите текущую покупку или очистите товары вручную.');
    const matches=variants.filter(v=>v.productId===code.product||v.slug===code.product);
    if(!matches.length)return bad('Товар не найден в резервном каталоге. Уточните у сотрудника.');
    if(matches.length>1&&variantId===undefined)
      return {ok:false,choices:matches.map(v=>({id:v.id,name:v.name})),message:'Выберите фасовку с упаковки.'};
    const variant=variantId===undefined?matches[0]:matches.find(v=>v.id===variantId);
    if(!variant)return bad('Выберите фасовку именно этого товара.');
    const duplicate=rows.findIndex(r=>r.id===variant.id);
    if(duplicate>=0){
      const qty=Number(rows[duplicate].qty);
      if(!Number.isSafeInteger(qty)||qty<1||qty>=20)return bad('Проверьте количество: не более 20 упаковок одной позиции.');
      if(rows.filter(r=>r.id===variant.id).length>1)return bad('Одинаковые товары выбраны в нескольких строках. Объедините их вручную.');
      return {ok:true,point:code.point,row:duplicate,id:variant.id,qty:qty+1};
    }
    const empty=rows.findIndex(r=>!r.id);
    if(empty<0)return bad('В резервной оплате можно выбрать до пяти разных позиций.');
    return {ok:true,point:code.point,row:empty,id:variant.id,qty:1};
  }
  function visibleRows(rows,expanded=-1){
    const visible=rows.map(r=>!!r.id);
    if(Number.isInteger(expanded)&&expanded>=0&&expanded<rows.length&&!rows[expanded].id)visible[expanded]=true;
    if(!visible.some(Boolean)&&visible.length)visible[0]=true;
    return visible;
  }
  function mount(win){
    const doc=win.document,form=doc.getElementById('reserve-checkout-form'),panel=doc.getElementById('reserve-qr-panel');
    if(!form||!panel)return;
    const find=id=>doc.getElementById(id);
    const point=form.elements.point,advisor=form.elements.advisor;
    const items=Array.from(form.querySelectorAll('select[name="item"]')),qty=Array.from(form.querySelectorAll('input[name="qty"]'));
    const open=find('reserve-qr-open'),close=find('reserve-qr-close'),camera=find('reserve-qr-camera'),video=find('reserve-qr-video');
    const status=find('reserve-qr-status'),paste=find('reserve-qr-link'),pasteButton=find('reserve-qr-paste');
    const choiceBox=find('reserve-qr-choices'),choice=find('reserve-qr-choice'),addChoice=find('reserve-qr-add-choice');
    const total=find('reserve-qr-total');
    const cartFields=Array.from(form.querySelectorAll('[data-reserve-cart-row]'));
    const removeButtons=Array.from(form.querySelectorAll('[data-reserve-cart-remove]'));
    const addManual=find('reserve-cart-add');
    // Old cached pages lack compact controls; keep their original layout.
    const compact=!!addManual&&cartFields.length===5&&removeButtons.length===5;
    let expanded=-1;
    const rows=()=>items.map((s,i)=>({id:s.value,qty:qty[i].value}));
    function syncCart(){
      if(!compact)return;
      if(expanded>=0&&items[expanded].value)expanded=-1;
      const visible=visibleRows(rows(),expanded);
      cartFields.forEach((f,i)=>{
        if(!visible[i]&&!items[i].value)qty[i].value='1';
        f.hidden=!visible[i];
        removeButtons[i].hidden=!visible[i]||(!items[i].value&&visible.filter(Boolean).length===1);
      });
      addManual.hidden=items.every(s=>s.value)||items.some((s,i)=>!s.value&&visible[i]);
    }
    if(!point||!advisor||items.length!==5||qty.length!==5||[open,close,camera,video,status,paste,pasteButton,choiceBox,choice,addChoice,total].some(v=>!v))return;
    const points=Array.from(point.options).filter(o=>o.value).map(o=>({id:o.value,name:o.textContent}));
    const variants=Array.from(items[0].options).filter(o=>o.value).map(o=>({id:o.value,productId:o.dataset.product,slug:o.dataset.slug,name:o.textContent,cents:Number(o.dataset.cents)}));
    const prices=new Map(variants.map(v=>[v.id,v.cents]));
    let stream=null,timer=null,generation=0,decoderPromise=null,pendingChoice=null,submitting=false,currentPoint=point.value;
    const say=message=>{status.textContent=message;};
    function stop(){
      generation++;
      if(timer!==null){win.clearTimeout(timer);timer=null;}
      if(stream){for(const track of stream.getTracks())track.stop();stream=null;}
      video.srcObject=null;camera.hidden=true;open.disabled=submitting;
    }
    function clearChoice(){pendingChoice=null;choiceBox.hidden=true;choice.replaceChildren();}
    function makeOption(value,label){const o=doc.createElement('option');o.value=value;o.textContent=label;return o;}
    function updateAdvisor(){
      const opt=point.options[point.selectedIndex],defaultId=opt?.dataset.default||'';
      let partners=[];
      try{partners=JSON.parse(opt?.dataset.partners||'[]');if(!Array.isArray(partners))partners=[];}catch(_){}
      advisor.replaceChildren(makeOption('auto','Автоматически'),makeOption('self','Выбрал всё сам'));
      for(const p of partners)if(p&&typeof p.id==='string'&&typeof p.name==='string')advisor.appendChild(makeOption(p.id,p.name));
      if(defaultId&&partners.some(p=>p.id===defaultId))advisor.value=defaultId;
      else if(partners.length){
        advisor.prepend(makeOption('','Выберите грумера или «Выбрал всё сам»'));
        advisor.value='';
      }else advisor.value='auto';
    }
    function updateTotal(){
      let cents=0,valid=true;
      for(let i=0;i<items.length;i++){
        if(!items[i].value)continue;
        const n=Number(qty[i].value),p=prices.get(items[i].value);
        if(!Number.isSafeInteger(n)||n<1||n>20||!Number.isSafeInteger(p)||p<1){valid=false;break;}
        cents+=p*n;
      }
      total.textContent=valid?'Итого: '+(cents/100).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽':'Проверьте количество товаров';
      syncCart();
    }
    function apply(code,variantId){
      if(submitting)return;
      const result=planScan({code,points,variants,selectedPoint:point.value,rows:items.map((s,i)=>({id:s.value,qty:qty[i].value})),variantId});
      clearChoice();
      if(result.choices){
        stop();pendingChoice=code;
        choice.appendChild(makeOption('','Выберите фасовку'));
        for(const v of result.choices)choice.appendChild(makeOption(v.id,v.name));
        choiceBox.hidden=false;say(result.message);return;
      }
      if(!result.ok){say(result.message);return;}
      if(point.value!==result.point){point.value=result.point;currentPoint=result.point;updateAdvisor();}
      items[result.row].value=result.id;qty[result.row].value=String(result.qty);
      expanded=-1;
      stop();updateTotal();
      say('Добавлено: '+items[result.row].options[items[result.row].selectedIndex].textContent+'. Количество: '+result.qty+'. Можно сканировать следующий товар.');
    }
    function decoder(){
      if(typeof win.jsQR==='function')return Promise.resolve(win.jsQR);
      if(!decoderPromise)decoderPromise=new Promise((resolve,reject)=>{
        const script=doc.createElement('script');script.src='/?hm_asset=qr-decoder-v1';
        script.onload=()=>typeof win.jsQR==='function'?resolve(win.jsQR):reject(new Error('decoder'));
        script.onerror=()=>{script.remove();reject(new Error('decoder'));};
        doc.head.appendChild(script);
      }).catch(e=>{decoderPromise=null;throw e;});
      return decoderPromise;
    }
    async function start(){
      if(submitting)return;
      stop();clearChoice();const token=generation;open.disabled=true;camera.hidden=false;
      say('Разрешите доступ к задней камере.');
      const current=()=>token===generation&&!submitting;
      try{
        if(!win.navigator.mediaDevices?.getUserMedia)throw Error('camera');
        const acquired=await win.navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:720}}});
        if(!current()){for(const t of acquired.getTracks())t.stop();return;}
        stream=acquired;video.srcObject=stream;await video.play();
        if(!current())return;
        const decode=await decoder();if(!current())return;
        const canvas=doc.createElement('canvas'),ctx=canvas.getContext('2d',{willReadFrequently:true});
        if(!ctx)throw Error('canvas');
        say('Наведите камеру на QR-код упаковки.');
        function tick(){
          if(!current())return;
          try{
            if(video.readyState>=2&&video.videoWidth&&video.videoHeight){
              const scale=Math.min(1,720/Math.max(video.videoWidth,video.videoHeight));
              canvas.width=Math.max(1,Math.round(video.videoWidth*scale));canvas.height=Math.max(1,Math.round(video.videoHeight*scale));
              ctx.drawImage(video,0,0,canvas.width,canvas.height);
              const pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
              const read=decode(pixels.data,pixels.width,pixels.height,{inversionAttempts:'attemptBoth'});
              if(read){
                const parsed=parseCode(read.data);
                if(parsed){stop();apply(parsed);return;} // one scan per deliberate opening
                say('Это не товарный QR ХвостМаркет. Попробуйте другую упаковку.');
              }
            }
          }catch(_){stop();say('Не удалось прочитать QR. Вставьте ссылку или выберите товар вручную.');return;}
          if(current())timer=win.setTimeout(tick,220);
        }
        tick();
      }catch(_){if(current()){stop();say('Камера недоступна. Разрешите доступ, откройте страницу в Safari/Chrome или выберите товар вручную.');}}
    }
    open.addEventListener('click',start);
    close.addEventListener('click',()=>{stop();say('Камера закрыта.');});
    pasteButton.addEventListener('click',()=>{stop();const parsed=parseCode(paste.value);if(!parsed){clearChoice();say('Вставьте полную ссылку товарного QR ХвостМаркет.');return;}paste.value='';apply(parsed);});
    addChoice.addEventListener('click',()=>{if(pendingChoice&&choice.value)apply(pendingChoice,choice.value);else say('Выберите фасовку.');});
    point.addEventListener('change',()=>{
      stop();clearChoice();
      if(currentPoint&&point.value!==currentPoint&&items.some(s=>s.value)){
        point.value=currentPoint;
        say('Чтобы сменить точку, сначала очистите выбранные товары.');
        return;
      }
      currentPoint=point.value;updateAdvisor();
    });
    if(compact){
      addManual.addEventListener('click',()=>{
        if(submitting)return;
        stop();clearChoice();
        expanded=items.findIndex(s=>!s.value);
        if(expanded<0)return;
        syncCart();items[expanded].focus();
      });
      removeButtons.forEach((button,i)=>button.addEventListener('click',()=>{
        if(submitting)return;
        stop();clearChoice();
        items[i].value='';qty[i].value='1';
        expanded=-1;updateTotal();
        say('Позиция удалена. Можно сканировать или добавить другой товар.');
      }));
    }
    for(const element of items)element.addEventListener('change',()=>{
      if(compact&&!element.value){
        const i=items.indexOf(element);qty[i].value='1';expanded=-1;
      }
      updateTotal();
    });
    for(const element of qty){
      element.addEventListener('change',updateTotal);
      element.addEventListener('input',updateTotal);
    }
    form.addEventListener('submit',()=>{submitting=true;stop();clearChoice();});
    doc.addEventListener('visibilitychange',()=>{if(doc.hidden)stop();});
    win.addEventListener('pagehide',stop);
    win.addEventListener('pageshow',e=>{if(e.persisted){submitting=false;stop();updateTotal();}});
    advisor.required=true;
    if(point.value&&advisor.value==='auto'){
      const option=point.options[point.selectedIndex];
      if(option?.dataset.partners&&option.dataset.partners!=='[]'&&!option.dataset.default)updateAdvisor();
    }
    panel.hidden=false;updateTotal();
  }
  return {parseCode,planScan,visibleRows,mount};
});
