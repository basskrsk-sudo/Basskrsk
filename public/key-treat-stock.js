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
  return {KEYS,TARGET,matchingVariantIds,buildSummary,fromManager,fromAdmin,visibleRows,mount};
});
