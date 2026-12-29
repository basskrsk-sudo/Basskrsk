'use strict';
const {maxOwnerReadAccess}=require('./report-access');
const money=n=>Number(n||0).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
const clean=s=>String(s||'Без точки').replace(/[\r\n]/g,' ').slice(0,100);
function format(report){
 const points=new Map();
 function add(point,name,role,amount){
  const key=clean(point);if(!points.has(key))points.set(key,new Map());
  const rows=points.get(key),k=JSON.stringify([name,role]);
  rows.set(k,(rows.get(k)||0)+Number(amount||0));
 }
 for(const p of report.people)for(const s of p.statements){
  let allocated=0;
  for(const x of s.points||[]){add(x.point,p.name,s.role_label,x.amount);allocated+=Number(x.amount||0);}
  for(const x of s.bonuses||[]){add(x.point,p.name,s.role_label,x.amount);allocated+=Number(x.amount||0);}
  const delta=Number(s.total)-allocated;
  if(Math.abs(delta)>0.000001)add('Корректировки / без распределения',p.name,s.role_label,delta);
 }
 const lines=['ХвостМаркет · расчёт выплат',report.period?.label||'Вся невыплаченная задолженность','Срез: '+new Date(report.generated_at).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)','Всего: '+money(report.total),'Грумеры: '+money(report.role_totals.partner),'Владельцы: '+money(report.role_totals.owner),'Менеджеры: '+money(report.role_totals.manager),'Бонусы включены: '+money(report.bonus),'Возвраты учтены. Выплаты не отмечаются.','При авансе сумма начислений не равна сумме к переводу: сначала проверьте /deposit или раздел «Депозиты и зачёт» в MAX.'];
 if(report.held_orders)lines.push('Требуют проверки возвраты: '+report.held_orders);
 if(report.identities_to_verify?.length)lines.push('Есть совпадающие ФИО без подтверждения личности; получатели не объединены.');
 for(const [point,rows] of points){
  lines.push('',point+' — '+money([...rows.values()].reduce((a,b)=>a+b,0)));
  for(const [key,amount] of rows){const [name,role]=JSON.parse(key);lines.push('• '+clean(name)+' · '+clean(role)+' — '+money(amount));}
 }
 const pages=[];let page='';
 for(const line of lines){if(page.length+line.length+1>2600){pages.push(page);page='';}page+=(page?'\n':'')+line;}
 if(page)pages.push(page);return pages;
}
function formatPage(report,command,page=1){
 const pages=format(report),n=Math.min(page,pages.length);
 return pages[n-1]+'\n\nСтраница '+n+'/'+pages.length+(n<pages.length?' · далее /'+command+' '+(n+1):'');
}
let busy=false;
async function handle(message,command,send,options={}){
 const match=String(command).match(/^\/(payouts|debts)(?:\s+([1-9]\d{0,5}))?$/i);
 if(!match)return false;
 const {database,collect,now=()=>new Date()}=options;
 const access=options.readAccess||maxOwnerReadAccess(database);
 const identity=await access.identify(message);if(!identity)return true;
 const reply=async text=>{if(await access.recheck(message,identity))await send(identity.chatId,text);};
 if(busy){await reply('Расчёт уже выполняется. Повторите запрос позже.');return true;}
 const allow=options.allow||(()=>database!==undefined||typeof collect==='function'||require('./site-health').canInspectPersistentStorage());
 const kind=match[1].toLowerCase(),monthly=kind==='payouts',page=Number(match[2]||1);
 busy=true;
 try{
  let text;
  try{
   if(!allow())text='Расчёт пока недоступен: защитный допуск SQLite /data закрыт. Проверьте /diskplan status. Новых замеров не запускали.';
   else{
    const stamp=now();
    const read=options.read||(collect?async()=>({status:'ok',text:formatPage(await collect(stamp,{monthly}),kind,page)}):
     database!==undefined?async()=>({status:'ok',text:formatPage(require('./payout-brief').collectPayoutPointSummary(database,stamp,{monthly}),kind,page)}):
     ()=>require('./max-payout-reader.cjs').readMaxPayoutPage(
      require('node:path').resolve(require('./db').DB_PATH),stamp,{monthly,page}));
    const result=await read(stamp,{monthly,page});
    if(result?.status==='ok'&&typeof result.text==='string'&&result.text.length>0&&result.text.length<=2800)text=result.text;
    else if(result?.status==='busy')text='Предыдущий расчёт ещё выполняется. Повторный запуск не нужен.';
    else if(result?.status==='timeout')text='Хранилище отвечает слишком долго. Суммы не сформированы. Повторите позже.';
    else text='Не удалось сформировать расчёт. Повторите позже.';
   }
  }catch{text='Не удалось сформировать расчёт. Повторите позже.';}
  await reply(text);
 }finally{busy=false;}
 return true;
}
module.exports={format,formatPage,handle};
