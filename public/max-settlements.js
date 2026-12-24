(function(){
'use strict';
function open(c){
 if(!c.isValid())return;
 c.root.innerHTML='<button class="work-back" type="button" id="settBack">← В кабинет</button><div class="work-surface"><h2>Расчёты с партнёрами</h2><p class="work-note">Предварительный реестр. Депозиты ещё не учитываются в сумме задолженности. Выплаты здесь не фиксируются.</p><form id="settForm"><label for="settSearch">Имя, точка или код</label><input class="work-register-input" id="settSearch" maxlength="100"><label for="settRole">Роль</label><select class="work-register-input" id="settRole"><option value="all">Все</option><option value="partner">Грумеры</option><option value="owner">Владельцы</option></select><button class="work-primary">Найти</button></form><p id="settStatus" role="status"></p><div id="settRows"></div><button type="button" class="work-secondary" id="settPrev">← Назад</button><button type="button" class="work-secondary" id="settNext">Далее →</button></div>';
 const get=id=>c.root.querySelector('#'+id),form=get('settForm'),rows=get('settRows'),status=get('settStatus'),prev=get('settPrev'),next=get('settNext');
 let page=1,epoch=0,search='',role='all';
 const valid=()=>form.isConnected&&c.isValid();
 const money=n=>Number(n||0).toLocaleString('ru-RU')+' ₽';
 async function load(){
  const n=++epoch;prev.disabled=next.disabled=true;rows.replaceChildren();status.textContent='Загрузка…';
  try{
   const r=await c.identity.settlementRegistry({page,search,role},c.token);
   if(!valid()||n!==epoch)return;
   status.textContent='Партнёров: '+r.total+' · страница '+page;
   for(const p of r.rows){
    const card=document.createElement('div');card.className='work-surface';
    const title=document.createElement('strong');title.textContent=p.full_name;
    const desc=document.createElement('p');desc.textContent=(p.role==='partner'?'Грумер':'Владелец')+' · '+p.point+' · '+(p.code||'');
    const due=document.createElement('p');due.textContent='Комиссия по прежнему учёту: '+money(p.legacy_commission_due);
    const advance=document.createElement('p');advance.textContent='Депозит: '+money(p.balance)+(p.enabled?' · включён':' · отключён');
    card.append(title,desc,due,advance);rows.append(card);
   }
   prev.disabled=page<=1;next.disabled=page*30>=r.total;
  }catch(e){if(valid()&&n===epoch)status.textContent=e.message||'Ошибка загрузки';}
 }
 get('settBack').onclick=c.onBack;
 form.onsubmit=e=>{e.preventDefault();search=get('settSearch').value.trim();role=get('settRole').value;page=1;load();};
 prev.onclick=()=>{if(page>1){page--;load();}};next.onclick=()=>{page++;load();};load();
}
window.HvostMaxSettlements={open};
})();
