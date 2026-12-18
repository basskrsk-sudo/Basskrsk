/* Shared, read-only key treat stock dashboard for staff cabinets. */
(function(root,factory){
  'use strict';
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  if(root)root.HvostKeyStock=api;
})(typeof window==='undefined'?null:window,function(){
  'use strict';
  const TARGET=5;
  const KEYS=[
    {label:'Лёгкое мелкое',slug:'legkoe-melkoe',name:'Лёгкое говяжье (мелкое)',weight:'50 г'},
    {label:'Сердце',slug:'serdce',name:'Сердце говяжье',weight:'50 г'},
    {label:'Печень',slug:'pechen',name:'Печень говяжья',weight:'50 г'},
    {label:'Кроличьи лапки',name:'Кроличьи лапки',weight:'5 шт.'},
    {label:'Лёгкое мелкое',slug:'legkoe-melkoe',name:'Лёгкое говяжье (мелкое)',weight:'20 г'},
    {label:'Трахея колечки',slug:'tracheya-kolechki',name:'Трахея говяжья (колечки)',weight:'50 г'}
  ];
  const norm=v=>String(v??'').toLowerCase().replace(/ё/g,'е').replace(/[^a-zа-я0-9]+/g,' ').trim();
  const name=v=>norm(v).split(' ').sort().join(' ');
  const weight=v=>norm(v).replace(/\s/g,'');
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function matchingVariantIds(catalog){
    return KEYS.map(k=>[...new Set((catalog||[]).filter(v=>
      weight(v.weight)===weight(k.weight)&&((k.slug&&k.slug===v.slug)||name(k.name)===name(v.name))
    ).map(v=>String(v.variant_id)))]);
  }
  function buildSummary(points,catalog){
    const matches=matchingVariantIds(catalog);
    const missing=KEYS.filter((_,i)=>!matches[i].length);
    const rows=(points||[]).map(p=>{
      const cells=matches.map(ids=>{
        if(!ids.length)return {qty:null,need:0,state:'unknown'};
        const qty=ids.reduce((sum,id)=>sum+Math.max(0,Number(p.stock[id])||0),0);
        const need=Math.max(0,TARGET-qty);
        return {qty,need,state:qty===0?'out':need?'low':'ok'};
      });
      return {id:p.id,name:p.name,city:p.city||'',cells,out:cells.filter(c=>c.state==='out').length,need:cells.reduce((s,c)=>s+c.need,0)};
    }).sort((a,b)=>b.out-a.out||b.need-a.need||String(a.name).localeCompare(String(b.name),'ru'));
    return {rows,missing,needsPoints:rows.filter(r=>r.need>0).length,outPoints:rows.filter(r=>r.out>0).length,need:rows.reduce((s,r)=>s+r.need,0)};
  }
  function fromManager(data){
    return buildSummary((data.points||[]).filter(p=>p.active&&!p.is_hub).map(p=>({
      id:p.point_id,name:p.point_name,stock:Object.fromEntries((p.items||[]).map(v=>[String(v.variant_id),v.qty]))
    })),data.key_catalog||[]);
  }
  function fromAdmin(points,products,cities){
    const variants=(products||[]).filter(p=>p.active&&!p.archived&&p.category==='treats')
      .flatMap(p=>(p.variants||[]).filter(v=>v.active).map(v=>({variant_id:v.id,slug:p.slug,name:p.name,weight:v.weight,stock:v.stock||{}})));
    return buildSummary((points||[]).filter(p=>p.active&&!p.is_hub).map(p=>({
      id:p.id,name:p.name,city:(cities||[]).find(c=>c.id===p.city_id)?.name||p.city_id||'',
      stock:Object.fromEntries(variants.map(v=>[String(v.variant_id),v.stock[p.id]||0]))
    })),variants);
  }
  function visibleRows(rows,query,filter){
    const q=norm(query);
    return rows.filter(r=>(!q||norm(r.name+' '+r.city).includes(q))&&(filter==='out'?r.out>0:filter==='need'?r.need>0:true));
  }
  function mount(el,data,refresh){
    if(!el)return;
    const query=el.querySelector('[data-ks-search]')?.value||'',filter=el.querySelector('[data-ks-filter]')?.value||'all';
    el.innerHTML='<section class="ks-panel" aria-label="Ключевые лакомства"><div class="ks-head"><div><h2>Ключевые лакомства</h2><p>Стартовый набор · норма 5 упаковок каждой фасовки</p></div>'+
      '<button type="button" class="ks-button" data-ks-refresh>Обновить</button></div>'+
      '<div class="ks-kpis">'+[[data.rows.length,'Точек'],[data.needsPoints,'Нужно пополнить'],[data.outPoints,'Есть нулевые остатки'],[data.need,'Довезти упаковок']].map(([n,label])=>'<div><strong>'+n+'</strong><span>'+label+'</span></div>').join('')+'</div>'+
      '<div class="ks-controls"><input type="search" data-ks-search aria-label="Поиск точки" placeholder="Поиск точки"><select data-ks-filter aria-label="Фильтр по остаткам"><option value="all">Все точки</option><option value="need">Нужно пополнить</option><option value="out">Есть нулевые остатки</option></select></div>'+
      '<p class="ks-legend"><span class="ks-out">0 · нет</span><span class="ks-low">1–4 · пополнить</span><span class="ks-ok">5+ · достаточно</span><span class="ks-unknown">— · нет активной фасовки</span></p>'+
      (data.missing.length?'<p class="ks-notice">Проверьте каталог: '+data.missing.map(k=>esc(k.label+' '+k.weight)).join(', ')+'. Эти позиции не включены в расчёт пополнения.</p>':'')+
      '<div data-ks-status role="status" class="ks-status"></div><div data-ks-list class="ks-list"></div><p class="ks-foot">По данным учётной системы; фактическое наличие на полке может отличаться. Пробники и центральный склад не учитываются.</p></section>';
    const search=el.querySelector('[data-ks-search]'),select=el.querySelector('[data-ks-filter]'),list=el.querySelector('[data-ks-list]');
    search.value=query;select.value=filter;
    function draw(){
      const rows=visibleRows(data.rows,search.value,select.value);
      list.innerHTML=rows.length?rows.map(r=>'<article class="ks-point"><div class="ks-head"><div><strong>'+esc(r.name)+'</strong>'+(r.city?'<small>'+esc(r.city)+'</small>':'')+'</div><span class="ks-total '+(r.out?'ks-out':r.need?'ks-low':data.missing.length?'ks-unknown':'ks-ok')+'">'+
        (r.need?'Довезти '+r.need+' уп.':data.missing.length?'Сверить каталог':'В норме')+'</span></div><div class="ks-grid">'+
        r.cells.map((c,i)=>'<div class="ks-cell ks-'+c.state+'"><span>'+esc(KEYS[i].label)+'</span><small>'+esc(KEYS[i].weight)+'</small><strong>'+(c.qty===null?'—':c.qty)+'</strong><small>'+(c.qty===null?'Нет фасовки':c.need?'+'+c.need+' довезти':'уп.')+'</small></div>').join('')+
        '</div></article>').join(''):'<p class="ks-foot">'+(data.rows.length?'Нет точек по выбранному фильтру.':'Нет активных точек.')+'</p>';
    }
    search.addEventListener('input',draw);select.addEventListener('change',draw);draw();
    const button=el.querySelector('[data-ks-refresh]'),status=el.querySelector('[data-ks-status]');
    button.addEventListener('click',async()=>{
      button.disabled=true;status.textContent='Обновляем остатки…';
      try{await refresh();}catch(e){status.textContent='Не удалось обновить остатки. Повторите попытку.';}
      finally{button.disabled=false;}
    });
  }

  // Full catalog dashboard. The legacy six-key summary remains unchanged for
  // bot reports and existing callers. Only established targets are used.
  const GIFT_SLUG='strizhka-so-vkusom-gift-lung-30g';
  const CATEGORY_NAMES={treats:'Лакомства',toys:'Игрушки',accessories:'Аксессуары',care:'Уход',grooming:'Уход',gifts:'Бесплатные подарки и пробники',other:'Другие товары'};
  const CATEGORY_ORDER=['treats','toys','accessories','care','grooming','gifts','other'];
  const categoryLabel=c=>Object.prototype.hasOwnProperty.call(CATEGORY_NAMES,c)?CATEGORY_NAMES[c]:String(c||'Другие товары');
  const numberQty=v=>Number.isFinite(Number(v))?Number(v):0;
  const catOrder=c=>CATEGORY_ORDER.includes(c)?CATEGORY_ORDER.indexOf(c):CATEGORY_ORDER.length;
  const titleOf=v=>[v.name,v.weight].filter(Boolean).join(' · ');
  function buildCatalogSummary(points,catalog,complete=true){
    const variants=[...new Map((catalog||[]).filter(v=>v.variant_id!=null).map(v=>[String(v.variant_id),{
      variant_id:String(v.variant_id),name:String(v.name||v.product_name||'Товар'),slug:v.slug||'',weight:v.weight||'',category:v.category||'other'
    }])).values()].sort((a,b)=>catOrder(a.category)-catOrder(b.category)||a.category.localeCompare(b.category,'ru')||a.name.localeCompare(b.name,'ru')||String(a.weight).localeCompare(String(b.weight),'ru',{numeric:true})||a.variant_id.localeCompare(b.variant_id,'ru',{numeric:true}));
    const matches=matchingVariantIds(variants.filter(v=>v.category==='treats'));
    const groupById=new Map();
    matches.forEach((ids,i)=>ids.forEach(id=>groupById.set(id,i)));
    const columns=variants.map(v=>({...v,keyIndex:groupById.has(v.variant_id)?groupById.get(v.variant_id):null}));
    const rows=(points||[]).map(p=>{
      const stock=p.stock||{};
      const groupQty=matches.map(ids=>ids.reduce((sum,id)=>sum+Math.max(0,numberQty(stock[id])),0));
      const delivery=matches.flatMap((ids,i)=>{
        const qty=groupQty[i],need=Math.max(0,TARGET-qty);
        return ids.length&&need?[{label:KEYS[i].label,weight:KEYS[i].weight,qty,need,target:TARGET,aliases:ids.length}]:[];
      });
      const cells=columns.map(v=>{
        const qty=numberQty(stock[v.variant_id]),i=v.keyIndex;
        const groupNeed=i===null?null:Math.max(0,TARGET-groupQty[i]);
        const target=i!==null&&matches[i].length===1?TARGET:null;
        return {qty,target,need:target===null?null:groupNeed,groupNeed,sharedTarget:i!==null&&matches[i].length>1,
          state:qty<=0?'out':i===null?'unknown':groupNeed?'low':'ok'};
      });
      return {id:String(p.id),name:p.name,city:p.city||'',cells,delivery,
        zero:cells.filter(c=>c.qty<=0).length,
        unplannedZero:cells.filter(c=>c.qty<=0&&c.groupNeed===null).length,
        need:delivery.reduce((s,d)=>s+d.need,0),qty:cells.reduce((s,c)=>s+c.qty,0)};
    }).sort((a,b)=>b.need-a.need||String(a.name).localeCompare(String(b.name),'ru'));
    return {columns,rows,complete,missing:KEYS.filter((_,i)=>!matches[i].length),
      needsPoints:rows.filter(r=>r.need>0).length,need:rows.reduce((s,r)=>s+r.need,0),outPoints:rows.filter(r=>r.zero>0).length};
  }
  function fromManagerCatalog(data){
    const complete=Array.isArray(data.stock_catalog);
    const catalog=complete?data.stock_catalog:[
      ...(data.points||[]).flatMap(p=>(p.items||[]).map(v=>({...v,name:v.product_name}))),
      ...(data.key_catalog||[]).map(v=>({...v,category:'treats'}))
    ];
    return buildCatalogSummary((data.points||[]).filter(p=>p.active&&!p.is_hub).map(p=>({
      id:p.point_id,name:p.point_name,city:p.city_name||'',
      stock:Object.fromEntries((p.items||[]).map(v=>[String(v.variant_id),v.qty]))
    })),catalog,complete);
  }
  function fromAdminCatalog(points,products,cities){
    const variants=(products||[]).filter(p=>!p.archived&&!p.archived_at&&(p.active||p.slug===GIFT_SLUG))
      .flatMap(p=>(p.variants||[]).filter(v=>p.slug===GIFT_SLUG?weight(v.weight)==='30г'&&Number(v.price)===0:p.active&&v.active)
        .map(v=>({variant_id:v.id,name:p.name,slug:p.slug,weight:v.weight,category:p.slug===GIFT_SLUG?'gifts':p.category,stock:v.stock||{}})));
    return buildCatalogSummary((points||[]).filter(p=>p.active&&!p.is_hub).map(p=>({
      id:p.id,name:p.name,city:(cities||[]).find(c=>c.id===p.city_id)?.name||p.city_id||'',
      stock:Object.fromEntries(variants.map(v=>[String(v.variant_id),v.stock[p.id]??0]))
    })),variants);
  }
  function catalogSelection(data,options={}){
    const pointQuery=norm(options.pointQuery),productQuery=norm(options.productQuery);
    const matchesCell=c=>options.filter==='out'?c.qty<=0:options.filter==='need'?c.groupNeed>0:
      options.filter==='unplanned'?c.qty<=0&&c.groupNeed===null:true;
    let indices=data.columns.flatMap((v,i)=>
      (!options.category||v.category===options.category)&&(!productQuery||norm(titleOf(v)+' '+categoryLabel(v.category)).includes(productQuery))?[i]:[]);
    let rows=data.rows.filter(r=>!pointQuery||norm(r.name+' '+r.city).includes(pointQuery));
    if(options.filter&&options.filter!=='all'&&options.mode!=='delivery'){
      rows=rows.filter(r=>indices.some(i=>matchesCell(r.cells[i])));
      if(options.mode==='summary')indices=indices.filter(i=>rows.some(r=>matchesCell(r.cells[i])));
    }
    if(options.mode==='delivery')rows=rows.filter(r=>r.need>0);
    return {rows,indices,matchesCell};
  }
  function deliveryText(rows){
    return rows.filter(r=>r.need>0).map(r=>[r.name+(r.city?' · '+r.city:''),
      ...r.delivery.map(d=>d.label+' '+d.weight+' — довезти '+d.need+' шт. (остаток '+d.qty+')'),
      'Итого: '+r.need+' шт.'].join('\n')).join('\n\n');
  }
  function deliveryCsv(rows){
    // Quote every field and neutralize spreadsheet formulas in names.
    const quote=value=>{let s=String(value??'');if(/^[\s]*[=+\-@]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
    return '\uFEFF'+[['Точка','Город','Товар','Фасовка','Остаток','Норма','Довезти'],
      ...rows.flatMap(r=>r.delivery.map(d=>[r.name,r.city,d.label,d.weight,d.qty,d.target,d.need]))]
      .map(row=>row.map(quote).join(';')).join('\r\n');
  }
  // Replenishment is a recommendation based on the existing six group
  // targets, not a forecast of demand or a warehouse stock reservation.
  // Never sum the same historical SKU alias twice.
  const deliveryPriority=d=>d.qty<=0?1:d.qty<=2?2:3;
  const priorityTitle=n=>n===1?'Закончилось':n===2?'Осталось 1–2':'Пополнение до нормы';
  function prioritySelection(data,options={}){
    const q=norm(options.pointQuery),filter=options.priority||'all';
    const scoped=data.rows.filter(r=>!q||norm(r.name+' '+r.city).includes(q));
    const levelNeeds=[0,0,0],levelPoints=[0,0,0],pick=new Map();
    const rows=[];
    for(const r of scoped){
      const delivery=r.delivery.map(d=>({...d,priority:deliveryPriority(d)}));
      const levels=new Set();
      for(const d of delivery){levelNeeds[d.priority-1]+=d.need;levels.add(d.priority);}
      for(const level of levels)levelPoints[level-1]++;
      const selected=delivery.filter(d=>filter==='critical'?d.priority===1:
        filter==='urgent'?d.priority<=2:filter==='planned'?d.priority===3:true)
        .sort((a,b)=>a.priority-b.priority||b.need-a.need||a.label.localeCompare(b.label,'ru')||a.weight.localeCompare(b.weight,'ru',{numeric:true}));
      if(!selected.length)continue;
      const critical=selected.filter(d=>d.priority===1).length;
      const urgent=selected.filter(d=>d.priority===2).length;
      rows.push({...r,delivery:selected,need:selected.reduce((sum,d)=>sum+d.need,0),
        priority:selected[0].priority,critical,urgent});
      for(const d of selected){
        const key=JSON.stringify([d.label,d.weight]);
        if(!pick.has(key))pick.set(key,{label:d.label,weight:d.weight,need:0,critical:0,urgent:0,points:0});
        const item=pick.get(key);
        item.need+=d.need;item.points++;
        if(d.priority===1)item.critical+=d.need;
        if(d.priority<=2)item.urgent+=d.need;
      }
    }
    rows.sort((a,b)=>a.priority-b.priority||b.critical-a.critical||b.urgent-a.urgent||
      b.need-a.need||a.name.localeCompare(b.name,'ru')||a.id.localeCompare(b.id,'ru'));
    const pickList=[...pick.values()].sort((a,b)=>b.critical-a.critical||b.urgent-a.urgent||
      b.need-a.need||a.label.localeCompare(b.label,'ru')||a.weight.localeCompare(b.weight,'ru',{numeric:true}));
    return {rows,pickList,total:rows.reduce((sum,r)=>sum+r.need,0),levelNeeds,levelPoints,
      unplannedZero:scoped.reduce((sum,r)=>sum+r.unplannedZero,0)};
  }
  function pickingText(plan){
    if(!plan.pickList.length)return '';
    return ['ХвостМаркет · потребность к сборке (без сверки со складом)',
      ...plan.pickList.map(d=>d.label+' '+d.weight+' — '+d.need+' шт. (срочно '+d.urgent+'; точек '+d.points+')'),
      'Итого: '+plan.total+' шт. · '+plan.rows.length+' точек'].join('\n');
  }
  const catalogPreferences=new Map();
  const PAGE_SIZE=25;
  function mountCatalog(el,data,refresh){
    if(!el)return;
    const state=catalogPreferences.get(el.id)||{mode:'delivery',priority:'all',pointQuery:'',productQuery:'',category:'',filter:'all',pointId:'',page:0};
    catalogPreferences.set(el.id,state);
    const categories=[...new Set(data.columns.map(v=>v.category))];
    if(state.category&&!categories.includes(state.category))state.category='';
    el.innerHTML='<section class="ks-panel ks-full" aria-label="Остатки и довоз"><div class="ks-head"><div><h2>Остатки и довоз</h2><p>Сначала срочный довоз. Норма стартового набора — 5 упаковок каждой ключевой фасовки.</p></div><button type="button" class="ks-button" data-ks-refresh>Обновить</button></div>'+
      '<div class="ks-kpis">'+[[data.rows.length,'Точек'],[data.columns.length,'Позиций каталога'],[data.needsPoints,'Точек к довозу'],[data.need,'Довезти, шт.']].map(([n,label])=>'<div><strong>'+n+'</strong><span>'+label+'</span></div>').join('')+'</div>'+
      '<div class="ks-modes" role="group" aria-label="Режим просмотра">'+[['delivery','Приоритетный довоз'],['point','По точке'],['summary','Сводная']].map(([v,label])=>'<button type="button" class="ks-button" data-ks-mode="'+v+'" aria-pressed="false">'+label+'</button>').join('')+'</div>'+
      '<div class="ks-controls ks-full-controls"><input type="search" data-ks-point-search aria-label="Поиск точки" placeholder="Поиск точки">'+
      '<div data-ks-product-controls class="ks-product-controls"><input type="search" data-ks-product-search aria-label="Поиск товара" placeholder="Поиск товара или фасовки">'+
      '<select data-ks-category aria-label="Категория"><option value="">Все категории</option>'+categories.map(c=>'<option value="'+esc(c)+'">'+esc(categoryLabel(c))+'</option>').join('')+'</select>'+
      '<select data-ks-stock-filter aria-label="Фильтр остатков"><option value="all">Все позиции</option><option value="out">Нет товара</option><option value="need">Ниже нормы</option><option value="unplanned">Нулевые без нормы</option></select></div>'+
      '<div class="ks-priority-control" data-ks-priority-controls><label for="ks-priority-'+esc(el.id)+'">Срочность</label><select id="ks-priority-'+esc(el.id)+'" data-ks-priority aria-label="Срочность довоза"><option value="all">Весь довоз по приоритету</option><option value="critical">Только закончилось (0)</option><option value="urgent">Срочно (0–2)</option><option value="planned">Плановый (3–4)</option></select></div></div>'+
      '<div data-ks-point-controls class="ks-point-controls" hidden><label>Точка<select data-ks-point aria-label="Выбрать точку"></select></label></div>'+
      '<p class="ks-legend"><span class="ks-out">0 · нет</span><span class="ks-low">Ниже нормы</span><span class="ks-ok">В норме</span><span class="ks-unknown">Без нормы / норма не задана</span></p>'+
      (!data.complete?'<p class="ks-notice">Получены неполные данные каталога. Обновите страницу после обновления сервера.</p>':'')+
      (data.missing.length?'<p class="ks-notice">Нет активной фасовки в каталоге: '+data.missing.map(k=>esc(k.label+' '+k.weight)).join(', ')+'. Не включена в довоз.</p>':'')+
      '<div data-ks-status role="status" class="ks-status"></div><div data-ks-list></div><div data-ks-pages class="ks-pages"></div>'+
      '<div data-ks-copy-fallback hidden><label>Список для копирования<textarea readonly rows="6" class="ks-copy-text"></textarea></label></div>'+
      '<p class="ks-foot">По данным учётной системы; отсутствие записи об остатке считается нулём. Норма 5 шт. действует только для шести ключевых фасовок. Для остальных товаров и подарков норма не назначена. Довоз — рекомендация, не списание со склада.</p></section>';
    const get=sel=>el.querySelector(sel);
    const pointSearch=get('[data-ks-point-search]'),productSearch=get('[data-ks-product-search]'),category=get('[data-ks-category]'),filter=get('[data-ks-stock-filter]'),pointSelect=get('[data-ks-point]'),list=get('[data-ks-list]'),pages=get('[data-ks-pages]'),status=get('[data-ks-status]');
    pointSearch.value=state.pointQuery;productSearch.value=state.productQuery;category.value=state.category;filter.value=state.filter;
    const prioritySelect=get('[data-ks-priority]');
    prioritySelect.value=state.priority||'all';
    let selection={rows:[]},plan=null;
    function empty(message){return '<p class="ks-notice">'+esc(message)+'</p>';}
    function qtyCell(c){return '<span class="ks-qty ks-'+c.state+'" title="'+esc(c.sharedTarget?'Общая норма группы':c.target===null?'Норма не задана':'Норма '+c.target)+'">'+c.qty+'</span>';}
    function needCell(c){return c.sharedTarget?'<span title="Общая норма группы; см. Довоз">гр.</span>':c.need===null?'—':c.need?'<strong class="ks-due">+'+c.need+'</strong>':'—';}
    function pointList(r,indices,match){
      let last=null;
      const body=indices.filter(i=>match(r.cells[i])).map(i=>{
        const v=data.columns[i],c=r.cells[i],heading=last===v.category?'':'<tr class="ks-category-row"><th colspan="3" scope="rowgroup">'+esc(categoryLabel(v.category))+'</th></tr>';last=v.category;
        return heading+'<tr><th scope="row">'+esc(v.name)+(v.weight?'<small>'+esc(v.weight)+'</small>':'')+'</th><td>'+qtyCell(c)+'</td><td>'+needCell(c)+'</td></tr>';
      }).join('');
      return '<div class="ks-point-title"><strong>'+esc(r.name)+'</strong><span>'+r.qty+' шт. · '+r.zero+' без остатка · довоз '+r.need+' шт.</span></div>'+
        (body?'<table class="ks-compact-table"><thead><tr><th scope="col">Товар</th><th scope="col">Ост.</th><th scope="col">Довоз</th></tr></thead><tbody>'+body+'</tbody></table>':empty('Нет товаров по выбранному фильтру.'))+
        '<div class="ks-actions">'+(r.need?'<button type="button" class="ks-button" data-ks-copy-point="'+esc(r.id)+'">Скопировать довоз точки</button>':'')+
        '<button type="button" class="ks-button" data-ks-mode-action="delivery">Приоритетный довоз</button></div>';
    }
    function draw(){
      const deliveryMode=state.mode==='delivery',pointMode=state.mode==='point';
      for(const b of el.querySelectorAll('[data-ks-mode]'))b.setAttribute('aria-pressed',String(b.dataset.ksMode===state.mode));
      get('[data-ks-product-controls]').hidden=deliveryMode;
      get('[data-ks-priority-controls]').hidden=!deliveryMode;
      get('[data-ks-point-controls]').hidden=!pointMode;
      selection=catalogSelection(data,state);
      plan=deliveryMode?prioritySelection(data,state):null;
      if(plan)selection={...selection,rows:plan.rows};
      const {rows,indices,matchesCell}=selection;
      const pageCount=Math.max(1,Math.ceil(rows.length/PAGE_SIZE));
      state.page=Math.max(0,Math.min(state.page,pageCount-1));
      const visible=rows.slice(state.page*PAGE_SIZE,(state.page+1)*PAGE_SIZE);
      pages.innerHTML=pointMode||pageCount===1?'':'<button type="button" class="ks-button" data-ks-page="-1" '+(state.page===0?'disabled':'')+'>Назад</button><span>Страница '+(state.page+1)+' из '+pageCount+' · '+rows.length+' точек</span><button type="button" class="ks-button" data-ks-page="1" '+(state.page+1===pageCount?'disabled':'')+'>Далее</button>';
      if(pointMode){
        if(!rows.some(r=>r.id===state.pointId))state.pointId=rows[0]?.id||'';
        pointSelect.innerHTML=rows.map(r=>'<option value="'+esc(r.id)+'">'+esc(r.name+(r.city?' · '+r.city:''))+'</option>').join('');
        pointSelect.value=state.pointId;
        const r=rows.find(r=>r.id===state.pointId);
        list.innerHTML=r?pointList(r,indices,matchesCell):empty('Нет точек по выбранному фильтру.');
      }else if(deliveryMode){
        const labels=['Нет товара · 0','Скоро закончится · 1–2','До нормы · 3–4'];
        const classes=['ks-out','ks-low','ks-ok'];
        const urgentNeed=plan.pickList.reduce((sum,d)=>sum+d.urgent,0);
        list.innerHTML='<div class="ks-priority-totals" aria-label="Потребность по срочности">'+
          labels.map((label,i)=>'<div class="'+classes[i]+'"><strong>'+plan.levelNeeds[i]+' уп.</strong><span>'+label+'</span><small>'+plan.levelPoints[i]+' точек</small></div>').join('')+'</div>'+
          '<div class="ks-delivery-summary"><strong>К довозу: '+plan.total+' уп. · '+rows.length+' точек</strong><small>По выбранному фильтру · срочных упаковок: '+urgentNeed+'. Точки с нулевым остатком выше остальных; внутри точки самые срочные позиции первые.</small></div>'+
          (rows.length?'<div class="ks-actions"><button type="button" class="ks-button" data-ks-copy-all>Скопировать довоз по точкам</button><button type="button" class="ks-button" data-ks-export>CSV для Excel</button></div>'+
            '<details class="ks-picking"><summary>Сборка по товарам · '+plan.total+' уп.</summary><p class="ks-foot">Сумма по выбранным точкам, включая другие страницы списка. Наличие на центральном складе не проверено.</p>'+
            '<table class="ks-compact-table"><thead><tr><th scope="col">Товар</th><th scope="col">Срочно</th><th scope="col">Всего</th></tr></thead><tbody>'+
            plan.pickList.map(d=>'<tr><th scope="row">'+esc(d.label)+'<small>'+esc(d.weight)+' · '+d.points+' точек</small></th><td>'+d.urgent+'</td><td><strong class="ks-due">'+d.need+'</strong></td></tr>').join('')+
            '</tbody></table><div class="ks-actions"><button type="button" class="ks-button" data-ks-copy-picking>Скопировать список сборки</button></div></details>':'')+
          (visible.length?visible.map(r=>'<article class="ks-delivery-point"><div class="ks-point-title"><div><strong>'+esc(r.name)+'</strong>'+(r.city?'<small>'+esc(r.city)+'</small>':'')+'</div><span class="ks-priority-tag '+classes[r.priority-1]+'">'+priorityTitle(r.priority)+'</span></div>'+
            '<p class="ks-foot">Довезти '+r.need+' уп.'+(r.critical?' · '+r.critical+' закончилось':'')+(r.urgent?' · '+r.urgent+' скоро закончатся':'')+'</p>'+
            '<table class="ks-compact-table"><thead><tr><th scope="col">Товар</th><th scope="col">Ост.</th><th scope="col">Довоз</th></tr></thead><tbody>'+
            r.delivery.map(d=>'<tr><th scope="row">'+esc(d.label)+'<small>'+esc(d.weight)+(d.aliases>1?' · общая норма':'')+'</small><small>'+priorityTitle(d.priority)+'</small></th><td><span class="ks-qty '+classes[d.priority-1]+'">'+d.qty+'</span></td><td><strong class="ks-due">+'+d.need+'</strong></td></tr>').join('')+
            '</tbody></table><div class="ks-actions"><button type="button" class="ks-button" data-ks-copy-point="'+esc(r.id)+'">Скопировать довоз</button><button type="button" class="ks-button" data-ks-open-point="'+esc(r.id)+'">Все остатки точки</button></div></article>').join(''):empty('Нет довоза по выбранному приоритету.'))+
          (plan.unplannedZero?'<div class="ks-unplanned"><p class="ks-foot">Нулевые остатки без нормы: '+plan.unplannedZero+'. Это повод проверить ассортимент, а не автоматически довозить товар.</p><button type="button" class="ks-button" data-ks-check-unplanned>Проверить нули без нормы</button></div>':'');
      }else{
        list.innerHTML=visible.length&&indices.length?'<p class="ks-foot">Нажмите название точки для просмотра всех её остатков. Таблица прокручивается по горизонтали.</p><div class="ks-matrix-scroll" tabindex="0" role="region" aria-label="Сводная таблица остатков"><table class="ks-matrix"><thead><tr><th scope="col">Точка</th>'+
          indices.map(i=>'<th scope="col">'+esc(data.columns[i].name)+'<small>'+esc(data.columns[i].weight)+'</small></th>').join('')+
          '<th scope="col">Довоз, шт.</th></tr></thead><tbody>'+visible.map(r=>'<tr><th scope="row"><button type="button" class="ks-point-link" data-ks-open-point="'+esc(r.id)+'">'+esc(r.name)+'</button>'+(r.city?'<small>'+esc(r.city)+'</small>':'')+'</th>'+
          indices.map(i=>'<td>'+qtyCell(r.cells[i])+'</td>').join('')+'<td><strong class="'+(r.need?'ks-due':'')+'">'+r.need+'</strong></td></tr>').join('')+
          '</tbody></table></div>':empty('Нет точек или товаров по выбранному фильтру.');
      }
    }
    const change=(key,value)=>{state[key]=value;state.page=0;get('[data-ks-copy-fallback]').hidden=true;draw();};
    pointSearch.addEventListener('input',()=>change('pointQuery',pointSearch.value));
    productSearch.addEventListener('input',()=>change('productQuery',productSearch.value));
    category.addEventListener('change',()=>change('category',category.value));
    filter.addEventListener('change',()=>change('filter',filter.value));
    prioritySelect.addEventListener('change',()=>change('priority',prioritySelect.value));
    pointSelect.addEventListener('change',()=>change('pointId',pointSelect.value));
    async function copy(value){
      if(!value)return;
      const fallback=get('[data-ks-copy-fallback]');fallback.hidden=true;
      try{await navigator.clipboard.writeText(value);status.textContent='Список довоза скопирован.';}
      catch(e){fallback.hidden=false;const area=fallback.querySelector('textarea');area.value=value;area.focus();area.select();status.textContent='Автокопирование недоступно. Скопируйте выделенный текст.';}
    }
    el.querySelector('.ks-full').addEventListener('click',async event=>{
      const b=event.target.closest('button');
      if(!b||b.disabled)return;
      const d=b.dataset;
      if(d.ksMode||d.ksModeAction){change('mode',d.ksMode||d.ksModeAction);return;}
      if(d.ksOpenPoint!==undefined){
        state.pointId=d.ksOpenPoint;state.mode='point';state.filter='all';state.productQuery='';state.category='';state.page=0;
        productSearch.value='';category.value='';filter.value='all';draw();return;
      }
      if(d.ksPage!==undefined){state.page+=Number(d.ksPage);draw();return;}
      if(d.ksCheckUnplanned!==undefined){
        state.mode='point';state.filter='unplanned';state.category='';state.productQuery='';state.pointId='';state.page=0;
        filter.value='unplanned';category.value='';productSearch.value='';get('[data-ks-copy-fallback]').hidden=true;draw();return;
      }
      if(d.ksCopyPicking!==undefined&&plan){await copy(pickingText(plan));return;}
      if(d.ksCopyPoint!==undefined){await copy(deliveryText((plan?plan.rows:data.rows).filter(r=>r.id===d.ksCopyPoint)));return;}
      if(d.ksCopyAll!==undefined){await copy(deliveryText(selection.rows));return;}
      if(d.ksExport!==undefined){
        try{
          const url=URL.createObjectURL(new Blob([deliveryCsv(selection.rows)],{type:'text/csv;charset=utf-8'}));
          const a=document.createElement('a');a.href=url;a.download='hvostmarket-dovoz.csv';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
        }catch(e){await copy(deliveryText(selection.rows));}
        return;
      }
      if(d.ksRefresh!==undefined){
        b.disabled=true;status.textContent='Обновляем остатки…';
        try{await refresh();status.textContent='Остатки обновлены.';}
        catch(e){status.textContent='Не удалось обновить остатки. Повторите попытку.';}
        finally{b.disabled=false;}
      }
    });
    draw();
  }

  return {KEYS,TARGET,matchingVariantIds,buildSummary,fromManager,fromAdmin,visibleRows,mount,buildCatalogSummary,fromManagerCatalog,fromAdminCatalog,catalogSelection,deliveryText,deliveryCsv,prioritySelection,pickingText,mountCatalog};
});
