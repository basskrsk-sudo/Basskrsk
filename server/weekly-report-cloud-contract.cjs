'use strict';
// Exact bounded wire contract. Dynamic display labels require local approval;
// other text must match audited business vocabulary or fixed numeric templates.
// No arbitrary rows, customer/partner contacts, notes or identifiers.
const MAX_REQUEST=128*1024;
const vocabulary={
  "perspectives": [
    "Финансы",
    "Клиенты и партнёры",
    "Внутренние процессы",
    "Команда и развитие"
  ],
  "kpis": [
    "Маржинальность",
    "Рост выручки",
    "Средний чек",
    "Конверсия в оплату",
    "Вернувшиеся покупатели",
    "Рост оплаченных заказов",
    "Доступность ассортимента",
    "Критически низкие остатки",
    "Ожидающие перемещения",
    "Полнота данных заказов",
    "Точки закреплены за менеджерами",
    "Грумеры подключены к уведомлениям",
    "Точки с активными грумерами"
  ],
  "readiness": [
    [
      "Можно ускорять расширение",
      "Система показателей подтверждает готовность к следующей партии точек."
    ],
    [
      "Развиваться текущим темпом",
      "Критических ограничений нет, но отклонения нужно держать под контролем."
    ],
    [
      "Ограничить новые открытия",
      "Сначала исправьте красные показатели и завершите планы улучшения."
    ],
    [
      "Приостановить масштабирование",
      "Текущая модель требует стабилизации до открытия новых точек."
    ]
  ],
  "gates": [
    "Продажи активной точки / 30 дней",
    "Маржинальность после переменных затрат",
    "Окупаемость запуска",
    "Доля активных точек",
    "Готовность чек-листов запуска",
    "Отсутствие товара на точках",
    "Покрытие потребности лидами"
  ],
  "scenarios": [
    "Консервативный",
    "Базовый",
    "Ускоренный"
  ]
};
const fail=()=>{throw Object.assign(Error('Invalid GD report data'),{code:'WEEKLY_PDF_DTO'});};
const unapproved=()=>{throw Object.assign(Error('Unapproved GD display label'),{code:'OWNER_PDF_LABEL_REVIEW'});};
function shape(x,fields){
  if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==Object.keys(fields).length)fail();
  for(const [key,validate] of Object.entries(fields)){
    if(!Object.hasOwn(x,key))fail();
    validate(x[key]);
  }
}
function number(x){if(typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>1e12)fail();}
function nonnegative(x){number(x);if(x<0)fail();}
function count(x){nonnegative(x);if(!Number.isSafeInteger(x))fail();}
function nullable(fn){return x=>{if(x!==null)fn(x);};}
function text(x,max=100){if(typeof x!=='string'||!x.trim()||x.length>max||/[\u0000-\u001f\u007f]/.test(x))fail();}
function label(x){text(x);if(/@|https?:|(?:\d[\s().+-]*){7,}/i.test(x))fail();}
function weight(x){if(x===null||x==='')return;label(x);}
function enumOf(values){return x=>{if(!values.includes(x))fail();};}
function array(fn,max,min=0){return x=>{if(!Array.isArray(x)||x.length<min||x.length>max)fail();for(const v of x)fn(v);};}
function fields(keys,fn=number){return Object.fromEntries(keys.split(' ').map(k=>[k,fn]));}
function obj(schema){return x=>shape(x,schema);}
function date(x){if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x))fail();const d=new Date(x+'T00:00:00Z');if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==x)fail();}
function timestamp(x){if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)||!Number.isFinite(Date.parse(x))||new Date(x).toISOString()!==x)fail();}
function quarter(x){if(typeof x!=='string'||!/^(20[2-9]\d|2100) (?:· )?Q[1-4]$/.test(x))fail();}
function year(x){count(x);if(x<2020||x>2100)fail();}
const status=enumOf(['green','yellow','red','unknown','no_data']);
const numeric='-?(?:0|[1-9][0-9]{0,12})(?:\\.[0-9]{1,10})?';
const integer='(?:0|[1-9][0-9]{0,12})';
const template=(s)=>new RegExp('^'+s.replaceAll('%N%',numeric).replaceAll('%I%',integer)+'$','u');
const normalAlerts=[
  'Выручка снизилась на %N%% к предыдущей неделе\\.',
  'Конверсия созданных заказов в оплату ниже 85%: %N%%\\.',
  'Неделя закрыта с отрицательной расчётной маржой: %N%%\\.',
  'На активных точках отсутствуют %I% товарных позиций\\.',
  'Критически низкий остаток \\(1–2 шт\\.\\) у %I% позиций\\.',
  'Ожидают проверки отчёты о перемещении товара: %I%\\.',
  'План 1000 точек: отставание от цели на текущую дату — %N% активных точек\\.',
  'Критических отклонений по данным системы за неделю не выявлено\\.'
].map(template);
const growthDetails={
  'Темп сети ниже плана':template('Отставание на %N% активных точек\\. Требуется %N% запуска в месяц\\.'),
  'Темп сети требует внимания':template('Выполнение текущей цели ниже 95%\\.'),
  'Есть точки без продаж 30 дней':template('Не продают: %I%\\. Нужен план развития или закрытия\\.'),
  'Недостаточная воронка встреч':template('В работе %I%, для темпа желательно не менее %I%\\.'),
  'Маржинальность модели ниже стоп-порога':template('После переменных затрат остаётся %N%%\\.'),
  'Недостаточно менеджеров для темпа роста':template('Требуется %N%, активно %I%\\. Дефицит: %N%\\.'),
  'База лидов не обеспечивает план запусков':template('Покрытие месячной потребности: %N%%\\.')
};
function zeroNames(x){
  const m=/^Без продаж: (.+?)(?: и ещё ([1-9][0-9]{0,12}))?\.$/u.exec(x);
  if(!m)fail();
  const names=m[1].split(', ');
  if(names.length<1||names.length>5||m[2]&&names.length!==5)fail();
  for(const name of names)label(name);
  return names;
}
function alert(x){text(x,620);if(x.startsWith('Без продаж: ')){zeroNames(x);return;}if(!normalAlerts.some(r=>r.test(x)))fail();}
function growthAlert(x){
  shape(x,{title:v=>text(v),detail:v=>text(v,650)});
  if(x.title==='Не выполнены условия масштабирования'){
    const suffix='. Сначала устранить отклонения, затем увеличивать темп.';
    if(!x.detail.endsWith(suffix))fail();
    const names=x.detail.slice(0,-suffix.length).split('; ');
    if(!names.length||names.length>7||names.some(n=>!vocabulary.gates.includes(n)))fail();
  }else if(!Object.hasOwn(growthDetails,x.title)||!growthDetails[x.title].test(x.detail))fail();
}
function readiness(x){
  shape(x,{title:v=>text(v),description:v=>text(v,200)});
  if(!vocabulary.readiness.some(([t,d])=>t===x.title&&d===x.description))fail();
}
const growth=obj({
  facts:obj(fields('active_30d',count)),
  progress:obj(fields('target_to_date forecast_year_end required_per_month')),
  financial:obj({
    totals:obj(fields('expansion_investment external_funding')),
    rows:array(obj({year,...fields('new_points target_points launches_per_month expansion_investment net_cash')}),5,5)
  }),
  scenarios:array(obj({name:enumOf(vocabulary.scenarios),...fields('target_2031 external_funding net_cash')}),3,3),
  capacity:obj({...fields('active_managers required_managers manager_gap'),leads:obj(fields('actual required coverage_percent'))}),
  alerts:array(growthAlert,1),
  quarterly:obj({
    first_funding:nullable(obj({period:quarter})),
    totals:obj(fields('external_funding')),
    quarters:array(obj({period:quarter,...fields('new_points target_points expansion_investment net_cash investor_tranche')}),20,20)
  }),
  gates:obj({decision:enumOf(['stop','caution','not_ready','go']),
    title:enumOf(['Приостановить ускорение','Масштабировать осторожно','Недостаточно данных для ускорения','Можно масштабировать']),
    gates:array(obj({status,name:enumOf(vocabulary.gates)}),7,7)})
});
function validateWeeklyCloudModel(x){
  shape(x,{
    period:obj({start_local:date,end_local:date}),generated_at:timestamp,
    current:obj({...fields('revenue average_check net_profit margin_percent unique_customers payment_conversion refunds'),
      orders:obj({length:count}),paidOrders:obj({length:count}),
      costs:obj(fields('partnerCommission managerCommission ownerCommission tax acquiring manualExpenses totalCosts'))}),
    comparison:obj(fields('revenue_change_percent orders_change_percent average_check_change_percent customers_change_percent',nullable(number))),
    daily:array(obj({date,revenue:nonnegative,previous_revenue:nonnegative}),31,1),
    alerts:array(alert,8,1),
    points:array(obj({name:label,city:label,revenue:nonnegative,orders_count:count,change_percent:nullable(number),out_count:count,low_count:count}),12),
    products:array(obj({name:label,weight,units:number,revenue:number,change_percent:nullable(number)}),9),
    customers:obj(fields('unique new_customers returning_customers returning_share repeat_within_week bones_accrued bones_spent')),
    bsc:obj({overall_score:nullable(number),readiness,
      perspectives:array(obj({name:enumOf(vocabulary.perspectives),weight:number,score:nullable(number),
        kpis:array(obj({status,score:nullable(number),name:enumOf(vocabulary.kpis),actual:nullable(number),target:number,unit:enumOf(['%','₽','шт.'])}),4,1)}),4,4),
      initiatives_summary:obj(fields('open overdue',count))}),
    operations:obj({
      team:obj(fields('active_points new_partners new_owners new_managers',count)),
      stock:obj(fields('out_positions low_positions retail_value cost_value')),
      warehouse:obj(fields('units retail_value')),
      movements:obj(fields('approved_week pending',count)),
      payouts:obj(fields('partner owner'))
    }),
    growth_plan:growth
  });
  const start=Date.parse(x.period.start_local+'T00:00:00Z'),end=Date.parse(x.period.end_local+'T00:00:00Z');
  if((end-start)/86400000+1!==x.daily.length||x.current.paidOrders.length>x.current.orders.length)fail();
  for(let i=0;i<x.daily.length;i++)if(x.daily[i].date!==new Date(start+i*86400000).toISOString().slice(0,10))fail();
  if(Buffer.byteLength(JSON.stringify(x))>MAX_REQUEST-256)fail();
  return x;
}
function parseWeeklyApprovedCities(list){
  if(!Array.isArray(list)||list.length>80||new Set(list).size!==list.length||
     Buffer.byteLength(JSON.stringify(list))>8192)fail();
  list.forEach(label);
  return new Set(['—',...list]);
}
// Kept for historical local callers/tests; deployment now uses a JSON array
// inside the existing compact configuration, not a separate environment key.
function parseWeeklyCities(raw){
  if(raw===undefined||raw==='')return new Set(['—']);
  if(typeof raw!=='string'||Buffer.byteLength(raw)>8192)fail();
  const list=raw.split(';');if(list.length>80||new Set(list).size!==list.length)fail();
  list.forEach(label);return new Set(['—',...list]);
}
function requiredWeeklyLabels(x){
  validateWeeklyCloudModel(x);
  return {points:[...new Set([...x.points.map(p=>p.name),...x.alerts.filter(a=>a.startsWith('Без продаж: ')).flatMap(zeroNames)])],
    products:[...new Set(x.products.map(p=>p.name))],
    weights:[...new Set(x.products.map(p=>p.weight).filter(Boolean))],
    cities:[...new Set(x.points.map(p=>p.city).filter(c=>c!=='—'))]};
}
function approveWeeklyCloudModel(x,approved,cities){
  const labels=requiredWeeklyLabels(x);
  for(const [kind,values] of Object.entries(labels)){
    const allowed=kind==='cities'?cities:approved?.[kind];
    if(!(allowed instanceof Set)||values.some(v=>!allowed.has(v)))unapproved();
  }
  return x;
}
module.exports={validateWeeklyCloudModel,parseWeeklyApprovedCities,parseWeeklyCities,requiredWeeklyLabels,approveWeeklyCloudModel};
