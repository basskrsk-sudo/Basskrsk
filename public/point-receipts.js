// One direct receipt screen for web, MAX and Telegram. No stock overwrite,
// warehouse dependency, background refresh or automatic POST retries.
(function(){
'use strict';
const mounts=new WeakMap(),URL='/api/point-receipts',MAX=100000;
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function key(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');}
function normalizeInput(point,items,comment,confirmed){
 if(typeof point!=='string'||!point||confirmed!==true||!Array.isArray(items)||items.length<1||items.length>200)
  throw Error('Выберите точку, товары и подтвердите фактическое поступление.');
 if(typeof comment!=='string'||comment.length>500)throw Error('Комментарий — не более 500 символов.');
 const seen=new Set();
 for(const x of items){
  if(!Number.isSafeInteger(x.variant_id)||x.variant_id<=0||seen.has(x.variant_id)||
   !Number.isSafeInteger(x.qty)||x.qty<1||x.qty>MAX)throw Error('Укажите целое количество от 1 до 100 000 для каждой позиции.');
  seen.add(x.variant_id);
 }
 return {point_id:point,items,comment:comment.trim(),confirmed:true};
}
function storageKey(id){
 if(!Number.isSafeInteger(id)||id<1)throw Error('Не удалось подтвердить кабинет менеджера.');
 return 'hm_pending_point_receipt_v1:'+id;
}
function readPending(storage,k){
 const raw=storage.getItem(k);
 if(!raw)return null;
 const x=JSON.parse(raw);
 if(!x||typeof x.receipt_key!=='string'||!/^[a-f0-9]{32}$/.test(x.receipt_key))throw Error('Сохранённый приход повреждён. Обратитесь к администратору.');
 return {...normalizeInput(x.point_id,x.items,x.comment,x.confirmed),receipt_key:x.receipt_key};
}
function savePending(storage,k,payload){
 storage.setItem(k,JSON.stringify(payload));
 if(storage.getItem(k)!==JSON.stringify(payload))throw Error('Не удалось сохранить черновик для защиты от повторного прихода.');
}
async function request(token,payload,fetchImpl=fetch){
 const res=await fetchImpl(URL,{method:payload?'POST':'GET',cache:'no-store',redirect:'error',
  headers:{Authorization:'Bearer '+token,...(payload?{'Content-Type':'application/json'}:{})},
  ...(payload?{body:JSON.stringify(payload)}:{})});
 let data;
 try{data=await res.json();}catch{throw Error('Ответ сервера не подтверждён.');}
 if(!res.ok){
  const error=new Error(typeof data?.error==='string'?data.error:'Не удалось получить подтверждение.');
  error.status=res.status;error.code=data?.code;throw error;
 }
 return data;
}
const definite=new Set(['INVALID_RECEIPT','INVALID_COMMENT','INVALID_QUANTITY','POINT_UNAVAILABLE','VARIANT_UNAVAILABLE','STOCK_LIMIT','MANAGER_UNAVAILABLE']);
async function open({root,token,isValid=()=>true,onBack=null,storage,fetchImpl=fetch}){
 const mount={};mounts.set(root,mount);
 const valid=()=>mounts.get(root)===mount&&isValid();
 if(!valid())return;
 const back=onBack?'<button type="button" class="work-secondary" data-pr-back>← В кабинет менеджера</button>':'';
 let pending=null,k,model,busy=false;
 const status=msg=>{if(valid()){const el=root.querySelector('[data-pr-status]');if(el)el.textContent=msg;}};
 const addBack=()=>{const el=root.querySelector('[data-pr-back]');if(el)el.addEventListener('click',()=>{if(valid()&&!busy)onBack();});};
 function render(){
  if(!valid())return;
  const points=model.points,products=model.products.flatMap(p=>(p.variants||[]).map(v=>({id:Number(v.id),name:p.name,weight:v.weight})));
  const history=(model.history||[]).map(h=>{
   const state=h.status==='approved'?'Проведено':h.status==='pending'?'Ожидает проверки':'Отклонено';
   return '<div style="padding:.65rem 0;border-bottom:1px solid #ddd"><strong>#'+esc(h.id)+' · '+esc(h.point_name)+'</strong><br><small>'+esc(h.reported_at)+' UTC · '+esc(h.source_type==='direct_receipt'?'Прямой приход':'Старое перемещение со склада')+' · '+esc(state)+' · '+esc(h.quantity)+' шт.</small></div>';
  }).join('')||'<p>История пока пуста.</p>';
  const pendingText=pending?'<p><strong>Есть приход без подтверждения.</strong> '+esc((points.find(p=>p.id===pending.point_id)||{}).name||pending.point_id)+' · '+esc(pending.items.reduce((s,x)=>s+x.qty,0))+' шт. Повторите именно этот отчёт: товар не будет зачислен дважды.</p>':'';
  root.innerHTML=back+'<section class="work-surface card"><h2>📦 Приход товара на точку</h2><p class="work-note">Фиксируйте только новый товар, который физически размещён на полке и ещё не учтён на складе или точке. Количество прибавляется к остатку. Склад и согласование не нужны.</p>'+
    pendingText+(pending?'<button class="work-primary btn-primary" type="button" data-pr-retry>Повторить сохранённый приход</button>':
    (!points.length||!products.length?'<p>Нет доступных точек или товаров.</p>':
    '<form data-pr-form><label style="display:block">Моя точка<select name="point" class="work-register-input" style="width:100%" required><option value="">Выберите точку</option>'+
    points.map(p=>'<option value="'+esc(p.id)+'">'+esc(p.name)+' · '+esc(p.addr||'')+'</option>').join('')+'</select></label>'+
    '<label style="display:block;margin:.7rem 0">Поиск товара<input type="search" data-pr-search class="work-register-input" placeholder="Название или фасовка" style="width:100%"></label>'+
    '<div style="display:grid;gap:.55rem">'+products.map(v=>'<label data-pr-row="'+esc((v.name+' '+v.weight).toLocaleLowerCase('ru'))+'" style="display:flex;align-items:center;gap:.7rem;justify-content:space-between"><span>'+esc(v.name)+' · '+esc(v.weight)+'</span><input type="number" inputmode="numeric" min="0" max="100000" step="1" value="0" data-pr-variant="'+esc(v.id)+'" aria-label="'+esc(v.name+' '+v.weight+', количество')+'" style="width:5.5rem;min-width:5.5rem"></label>').join('')+'</div>'+
    '<label style="display:block;margin:.8rem 0">Комментарий (необязательно)<textarea name="comment" maxlength="500" rows="2" class="work-register-input" style="width:100%"></textarea></label>'+
    '<label style="display:flex;align-items:center;gap:.6rem;margin:.9rem 0"><input type="checkbox" name="confirmed" required> Подтверждаю: товар размещён на точке и ранее не оприходован.</label>'+
    '<button type="submit" class="work-primary btn-primary">Оприходовать товар</button></form>'))+
    '<p role="status" aria-live="polite" data-pr-status></p></section>'+
    '<section class="work-surface card"><h2>Последние 20 операций</h2>'+history+'</section>';
  addBack();
  const search=root.querySelector('[data-pr-search]');
  if(search)search.addEventListener('input',()=>{
   const q=search.value.toLocaleLowerCase('ru').trim();
   root.querySelectorAll('[data-pr-row]').forEach(row=>{row.style.display=row.dataset.prRow.includes(q)?'flex':'none';});
  });
  const form=root.querySelector('[data-pr-form]');
  if(form)form.addEventListener('submit',async e=>{
   e.preventDefault();if(!valid()||busy)return;
   try{
    const items=[];
    for(const input of form.querySelectorAll('[data-pr-variant]')){
     const raw=input.value.trim(),qty=raw===''?0:Number(raw);
     if(!Number.isSafeInteger(qty)||qty<0||qty>MAX)throw Error('Проверьте количество всех товаров.');
     if(qty)items.push({variant_id:Number(input.dataset.prVariant),qty});
    }
    const p={...normalizeInput(form.elements.point.value,items,form.elements.comment.value,form.elements.confirmed.checked),receipt_key:key()};
    // Never submit an unsaved draft. An outstanding request must be resolved
    // using the SAME key even after a reload or a lost response.
    const existing=readPending(storage,k);
    if(existing){pending=existing;render();return;}
    savePending(storage,k,p);pending=p;render();await submit();
   }catch(error){status(error.message||'Не удалось сохранить приход.');}
  });
  const retry=root.querySelector('[data-pr-retry]');if(retry)retry.addEventListener('click',()=>submit());
 }
 async function submit(){
  if(!valid()||busy||!pending)return;
  busy=true;
  const button=root.querySelector('[data-pr-retry]');if(button)button.disabled=true;
  status('Проводим приход…');
  const sent=pending;
  try{
   const result=await request(token,sent,fetchImpl);
   if(result?.ok!==true||result.source_type!=='direct_receipt'||result.status!=='approved'||!Number.isSafeInteger(result.movement_id)||result.movement_id<1)
    throw Error('Сервер не подтвердил приход.');
   // Only clear our own pending draft, not a later draft in another view.
   if(readPending(storage,k)?.receipt_key===sent.receipt_key)storage.removeItem(k);
   pending=null;
   if(!valid())return;
   const message='✅ Товар оприходован. Отчёт №'+result.movement_id+'. Остатки обновлены.';
   try{model=await request(token,null,fetchImpl);}catch{if(valid()){render();status(message+' История будет обновлена при следующем открытии.');}return;}
   if(valid()){render();status(message);}
  }catch(error){
   if(definite.has(error.code)&&[400,403,409].includes(error.status)){
    // Server reports a known transaction rejection with no applied receipt.
    if(readPending(storage,k)?.receipt_key===sent.receipt_key)storage.removeItem(k);
    pending=null;if(valid())render();
    status(error.message+' Приход не проведён.');
   }else status((error.message||'Связь прервана.')+' Не создавайте новый приход: повторите сохранённый отчёт.');
  }finally{busy=false;if(valid()){const b=root.querySelector('[data-pr-retry]');if(b)b.disabled=false;}}
 }
 root.innerHTML=back+'<p>Загружаем ваши точки и каталог…</p>';addBack();
 try{
  model=await request(token,null,fetchImpl);
  if(!valid())return;
  if(!Array.isArray(model.points)||!Array.isArray(model.products)||!Array.isArray(model.history))throw Error('Не удалось загрузить список точек.');
  storage=storage||window.localStorage;k=storageKey(model.manager_id);pending=readPending(storage,k);
  render();
 }catch(error){if(valid()){root.innerHTML=back+'<p role="status">'+esc(error.message||'Не удалось загрузить приход.')+'</p>';addBack();}}
}
const api={open,normalizeInput,storageKey,readPending,savePending,request};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
if(typeof window!=='undefined')window.HvostPointReceipts=api;
})();
