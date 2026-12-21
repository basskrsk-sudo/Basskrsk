'use strict';
const {validateOperationalDetail}=require('./owner-operational-detail-contract.cjs');
const {renderOperational}=require('./operational-render.cjs');
const fmt=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n);
function detailPages(report){
  const r=validateOperationalDetail(report),d=r.summary.decade;
  const period=d.current_period.start+' — '+d.current_period.end;
  const pointRows=r.points.map((p,i)=>[(i+1)+'. '+p.name,fmt(p.sales),fmt(p.revenue)+' ₽','']);
  const productRows=r.products.map((p,i)=>[(i+1)+'. '+p.name+(p.weight?' · '+p.weight:''),fmt(p.units),'','']);
  const a=r.decade_units.current,b=r.decade_units.previous;
  const change=b?fmt((a-b)/b*100)+'%':(a?'нет базы':'0%');
  return [
    {title:'Рейтинг точек',subtitle:'Последняя завершённая декада · до 6 лидеров',period,
      sections:[{title:'По выручке после возвратов',rows:pointRows,headers:['Продажи','Выручка',''],wrapLabels:true,
        note:'В рейтинге только заказы с существующей точкой и положительной выручкой. Продажи без точки входят в общие итоги, но не в рейтинг. При отсутствии продаж рейтинг пуст.'}]},
    {title:'Рейтинг товаров',subtitle:'Последняя завершённая декада · до 6 лидеров',period,
      sections:[{title:'Количество единиц в заказах',rows:[['Единицы товара',fmt(a),fmt(b),change]],
          note:'Ранее: '+d.previous_period.start+' — '+d.previous_period.end+'. При разной длине декад учитывайте число дней.'},
        {title:'По количеству единиц',rows:productRows,headers:['Штук','',''],wrapLabels:true,
          note:'Учтены исходные количества позиций в заказах с положительной выручкой после возвратов. Полные возвраты исключены; количество частично возвращённых товаров не вычитается. Это показатель спроса, а не остаток или чистые продажи в штуках.'}]}
  ];
}
function renderOperationalDetail(report,options={}){return renderOperational(report.summary,{...options,extraPages:detailPages(report)});}
module.exports={detailPages,renderOperationalDetail};
