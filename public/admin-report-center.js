'use strict';
// Only actual report requests and otherwise hard-to-reach analytical screens.
// All generated reports require the existing Telegram approval.
const HM_REPORTS=Object.freeze([
 {type:'salesweek',cat:'Продажи',title:'Продажи за 7 дней',
  detail:'Короткая сводка по выручке и заказам',mode:'telegram'},
 {type:'nogroomer',cat:'Продажи',title:'Заказы без грумера',
  detail:'Оплаченные заказы без назначенного грумера',mode:'telegram',days:true},
 {type:'weekcompare',cat:'Продажи',title:'Сравнение периодов',
  detail:'Интерактивная динамика двух периодов',target:'week-comparison',mode:'view'},
 {type:'business',cat:'Финансы',title:'Итоги бизнеса за год',
  detail:'Выручка, прибыль и расходы',mode:'telegram',year:true},
 {type:'payouts',cat:'Выплаты',title:'Сводка выплат',
  detail:'Общий CSV после подтверждения; персональные текстовые расшифровки в Telegram',mode:'telegram'},
 {type:'debts',cat:'Выплаты',title:'Вся задолженность · за всё время',
  detail:'Все невыплаченные комиссии и бонусы на дату запроса, включая текущий период; общий CSV',mode:'telegram'},
 {type:'economics',cat:'Финансы',title:'Экономика сети',
  detail:'Действующая экономическая модель',target:'economics',mode:'view'},
 {type:'businesspoints',cat:'Сеть',title:'Реестр точек · CSV',
  detail:'Сводный реестр действующих точек',mode:'telegram',year:true},
 {type:'payoutarchive',cat:'Выплаты',title:'Архив выплат партнёрам',
  detail:'История и подтверждённые выплаты',target:'payout-reports',mode:'view'},
]);

const HM_REPORT_GROUPS=['Продажи','Финансы','Сеть','Выплаты'];
const hmReportState={selected:'salesweek'};
function currentReport(){
 return HM_REPORTS.find(r=>r.type===hmReportState.selected);
}
function reportCenterSelect(type){
 const report=HM_REPORTS.find(r=>r.type===type);
 if(!report)return;
 hmReportState.selected=type;
 const selector=document.getElementById('rc-report-type');
 if(selector)selector.value=type;
 const helper=document.getElementById('rc-report-detail');
 if(helper)helper.textContent=report.detail+
   (report.mode==='telegram'?' · требуется подтверждение в личном Telegram.':
   ' · откроется интерактивный экран.');
 for(const field of ['year','days']){
  const container=document.getElementById('rc-filter-'+field);
  if(container)container.hidden=!report[field];
 }
 const action=document.getElementById('rc-request');
 if(action)action.textContent=report.mode==='telegram'?
   'Запросить формирование в Telegram':'Открыть отчёт';
 const result=document.getElementById('rc-result');
 if(result)result.textContent='';
}
async function loadReportCenter(){
 const select=document.getElementById('rc-report-type');
 if(!select)return;
 select.replaceChildren();
 for(const cat of HM_REPORT_GROUPS){
   const group=document.createElement('optgroup');group.label=cat;
   for(const report of HM_REPORTS.filter(r=>r.cat===cat)){
     const option=document.createElement('option');
     option.value=report.type;option.textContent=report.title;
     group.append(option);
   }
   select.append(group);
 }
 reportCenterSelect(hmReportState.selected);
}
async function reportCenterRun(){
 const report=currentReport();
 if(!report)return;
 const output=document.getElementById('rc-result');
 const button=document.getElementById('rc-request');
 if(report.mode==='view'){
   await showSection(report.target);
   return;
 }
 const body={type:report.type};
 if(report.year){
   body.year=document.getElementById('rc-year')?.value||'';
 }
 if(report.days)body.days=Number(document.getElementById('rc-days')?.value||30);
 if(button)button.disabled=true;
 if(output)output.textContent='Отправляем запрос на согласование в Telegram…';
 try{
   const res=await authFetch('/api/admin/report-center/request',
     {method:'POST',body});
   const data=await res.json();
   if(!res.ok)throw new Error(data.error||'Не удалось запросить отчёт');
   if(output)output.textContent=data.message||
     'Подтвердите формирование в личном Telegram. До этого отчёт не создаётся.';
 }catch(error){
   if(output)output.textContent='Ошибка: '+error.message;
 }finally{if(button)button.disabled=false;}
}
