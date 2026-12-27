(function(){
  var config=null;
  function close(){
    if(!config)return;
    var sidebar=document.getElementById(config.sidebarId);
    var overlay=document.getElementById(config.overlayId);
    var button=document.querySelector('[data-cabinet-menu-button]');
    if(sidebar)sidebar.classList.remove('mobile-open');
    if(overlay)overlay.classList.remove('mobile-open');
    document.body.classList.remove('cabinet-menu-open');
    if(button)button.setAttribute('aria-expanded','false');
  }
  function toggle(){
    if(!config)return;
    var sidebar=document.getElementById(config.sidebarId);
    var open=!(sidebar&&sidebar.classList.contains('mobile-open'));
    if(sidebar)sidebar.classList.toggle('mobile-open',open);
    var overlay=document.getElementById(config.overlayId);
    if(overlay)overlay.classList.toggle('mobile-open',open);
    document.body.classList.toggle('cabinet-menu-open',open);
    var button=document.querySelector('[data-cabinet-menu-button]');
    if(button)button.setAttribute('aria-expanded',open?'true':'false');
  }
  function activate(sectionId){
    if(!config)return;
    var group=config.sectionGroups[sectionId];
    document.querySelectorAll('#'+config.sidebarId+' .nav-item[data-group]').forEach(function(button){
      button.classList.toggle('active',button.dataset.group===group);
    });
    var holder=document.getElementById(config.tabsId);
    var tabs=config.tabs[group]||[];
    if(holder){
      holder.style.display=tabs.length>1?'flex':'none';
      holder.innerHTML=tabs.map(function(tab){
        return '<button class="cabinet-context-tab '+(tab[0]===sectionId?'active':'')+'" type="button" onclick="showSec(\''+tab[0]+'\')">'+tab[1]+'</button>';
      }).join('');
    }
    close();
  }
  function init(options){config=options;activate(options.initialSection||'home')}
  document.addEventListener('keydown',function(event){if(event.key==='Escape')close()});
  window.addEventListener('resize',function(){if(window.innerWidth>768)close()});
  window.HvostCabinetNavigation={init:init,activate:activate,toggle:toggle,close:close};
})();


// Optional charts: only request the pinned CDN bundle after authenticated
// data is available. Text, tables, QR tools and login never wait for it.
(function(){
  'use strict';
  const URL='https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js';
  const charts=new Map();
  let pending=null,retryAfter=0;
  function load(){
    if(typeof window.Chart==='function')return Promise.resolve(window.Chart);
    if(pending)return pending;
    if(Date.now()<retryAfter)return Promise.resolve(null);
    const attempt=new Promise(resolve=>{
      const script=document.createElement('script');
      let settled=false,timer=null;
      function finish(ctor){
        if(settled)return;
        settled=true;clearTimeout(timer);script.onload=null;script.onerror=null;
        if(!ctor){script.remove();retryAfter=Date.now()+60000;}
        resolve(ctor);
      }
      script.src=URL;script.async=true;
      script.onload=()=>finish(typeof window.Chart==='function'?window.Chart:null);
      script.onerror=()=>finish(null);
      timer=setTimeout(()=>finish(null),8000);
      try{document.head.appendChild(script);}catch{finish(null);}
    });
    pending=attempt;
    attempt.then(()=>{if(pending===attempt)pending=null;});
    return attempt;
  }
  function dispose(record){
    if(!record)return;
    try{record.chart?.destroy();}catch{}
    record.note?.remove();
    record.canvas.hidden=false;
  }
  function fallback(record,config){
    const note=record.note;
    note.replaceChildren();
    const header=document.createElement('div');
    header.textContent='График временно недоступен. Данные:';
    note.appendChild(header);
    const labels=config.data?.labels||[],datasets=config.data?.datasets||[];
    if(!labels.length){const empty=document.createElement('div');empty.textContent='Нет данных за выбранный период';note.appendChild(empty);}
    for(let i=0;i<Math.min(labels.length,90);i++){
      const row=document.createElement('div');
      row.textContent=String(labels[i])+': '+datasets.map(ds=>{
        const value=ds.data?.[i];
        return typeof value==='number'&&Number.isFinite(value)?value.toLocaleString('ru-RU')+' ₽':'—';
      }).join(' / ');
      note.appendChild(row);
    }
    record.canvas.hidden=true;
  }
  function draw(canvasId,config,isCurrent=()=>true){
    const canvas=document.getElementById(canvasId);
    if(!canvas||!canvas.parentNode||!isCurrent())return Promise.resolve(false);
    dispose(charts.get(canvasId));
    const note=document.createElement('div');
    note.setAttribute('role','status');
    note.textContent='Загрузка графика…';
    Object.assign(note.style,{fontSize:'.76rem',color:'var(--muted)',height:'100%',overflowY:'auto',padding:'.25rem'});
    canvas.parentNode.appendChild(note);canvas.hidden=true;
    const record={canvas,note,chart:null};
    charts.set(canvasId,record);
    function active(){return charts.get(canvasId)===record&&isCurrent();}
    return load().then(ChartCtor=>{
      if(!active()){
        if(charts.get(canvasId)===record){dispose(record);charts.delete(canvasId);}
        return false;
      }
      if(!ChartCtor){fallback(record,config);return false;}
      note.remove();canvas.hidden=false;
      try{record.chart=new ChartCtor(canvas,config);return true;}
      catch{
        // A constructor may register the chart before throwing.
        try{ChartCtor.getChart?.(canvas)?.destroy();}catch{}
        canvas.parentNode.appendChild(note);fallback(record,config);return false;
      }
    });
  }
  function reset(){
    for(const record of charts.values())dispose(record);
    charts.clear();
  }
  window.HvostCabinetCharts={draw,reset};
})();
