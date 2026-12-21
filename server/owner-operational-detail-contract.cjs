'use strict';
const {validateOperationalReport}=require('./owner-operational-contract.cjs');
const MAX_RANK=6;
function fail(){throw Object.assign(Error('Invalid detail'),{code:'OWNER_OPERATIONAL_DTO'});}
function exact(x,keys){if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==keys.length||keys.some(k=>!Object.hasOwn(x,k)))fail();}
function num(x,integer=false){if(typeof x!=='number'||!Number.isFinite(x)||x<0||x>1e12||(integer&&!Number.isSafeInteger(x)))fail();}
function label(x,empty=false){
  if(empty&&x==='')return;
  if(typeof x!=='string'||!x.trim()||x.length>100||/[\u0000-\u001f\u007f]|@|https?:|(?:\d[\s().+-]*){7,}/i.test(x))fail();
}
function rows(x){if(!Array.isArray(x)||x.length>MAX_RANK)fail();}
function validateOperationalDetail(x){
  exact(x,['summary','decade_units','points','products']);validateOperationalReport(x.summary);
  exact(x.decade_units,['current','previous']);num(x.decade_units.current,true);num(x.decade_units.previous,true);
  rows(x.points);rows(x.products);
  for(const p of x.points){exact(p,['name','sales','revenue']);label(p.name);num(p.sales,true);num(p.revenue);if(!p.sales||!p.revenue)fail();}
  for(const p of x.products){exact(p,['name','weight','units']);label(p.name);label(p.weight,true);num(p.units,true);if(!p.units)fail();}
  if(x.points.reduce((n,p)=>n+p.sales,0)>x.summary.decade.current.orders||
     x.points.reduce((n,p)=>n+p.revenue,0)>x.summary.decade.current.revenue+0.07||
     x.products.reduce((n,p)=>n+p.units,0)>x.decade_units.current)fail();
  for(let i=1;i<x.points.length;i++)if(x.points[i-1].revenue<x.points[i].revenue)fail();
  for(let i=1;i<x.products.length;i++)if(x.products[i-1].units<x.products[i].units)fail();
  return x;
}
function requiredLabels(report){
  const r=validateOperationalDetail(report);
  return {points:[...new Set(r.points.map(p=>p.name))],products:[...new Set(r.products.map(p=>p.name))],
    weights:[...new Set(r.products.map(p=>p.weight).filter(Boolean))],expenses:[]};
}
function projectOperationalDetail(report,approved){
  const labels=requiredLabels(report);
  for(const [kind,values] of Object.entries(labels)){
    if(!(approved?.[kind] instanceof Set)||values.some(s=>!approved[kind].has(s)))
      throw Object.assign(Error('Unapproved label'),{code:'OWNER_PDF_LABEL_REVIEW'});
  }
  return report;
}
module.exports={MAX_RANK,validateOperationalDetail,requiredLabels,projectOperationalDetail};
