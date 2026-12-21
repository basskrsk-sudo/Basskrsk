'use strict';
// A versioned, aggregate-only report. Neither names nor IDs are permitted.
const DAY=86400000,OFFSET=7*3600000;
const date=ms=>new Date(ms).toISOString().slice(0,10);
function decadeStart(ms){const d=new Date(ms),n=d.getUTCDate();return Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),n<=10?1:n<=20?11:21);}
function periods(now){
  if(!(now instanceof Date)||!Number.isFinite(+now))throw TypeError('Invalid report date');
  const local=new Date(+now+OFFSET),today=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate());
  const monday=today-((local.getUTCDay()+6)%7)*DAY;
  const dec=decadeStart(today),last=decadeStart(dec-DAY),before=decadeStart(last-DAY);
  const win=(start,end)=>({start:date(start),end:date(end-DAY)});
  return {week:{current_period:win(monday-7*DAY,monday),previous_period:win(monday-14*DAY,monday-7*DAY)},
    decade:{current_period:win(last,dec),previous_period:win(before,last)}};
}
function fail(){throw Object.assign(Error('Invalid operational report'),{code:'OWNER_OPERATIONAL_DTO'});}
function exact(x,keys){if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==keys.length||keys.some(k=>!Object.hasOwn(x,k)))fail();}
function number(x){if(typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>1e12)fail();}
function count(x){number(x);if(!Number.isSafeInteger(x)||x<0)fail();}
function metrics(x,withProfit){
  const keys=['revenue','orders','active_points'];if(withProfit)keys.push('profit_with_point','unassigned_orders');
  exact(x,keys);number(x.revenue);if(x.revenue<0)fail();count(x.orders);count(x.active_points);
  if(x.active_points>x.orders)fail();
  if(withProfit){number(x.profit_with_point);count(x.unassigned_orders);if(x.unassigned_orders>x.orders)fail();}
}
function validateOperationalReport(x){
  exact(x,['as_of','week','decade','coverage']);
  if(typeof x.as_of!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x.as_of)||!Number.isFinite(Date.parse(x.as_of))||new Date(x.as_of).toISOString()!==x.as_of)fail();
  const expected=periods(new Date(x.as_of));
  for(const kind of ['week','decade']){
    const p=x[kind];exact(p,['current_period','previous_period','current','previous']);
    for(const k of ['current_period','previous_period']){
      exact(p[k],['start','end']);if(p[k].start!==expected[kind][k].start||p[k].end!==expected[kind][k].end)fail();
    }
    metrics(p.current,kind==='week');metrics(p.previous,kind==='week');
  }
  const c=x.coverage;exact(c,['threshold_rub','total','covered','below','zero']);
  if(c.threshold_rub!==2000)fail();for(const k of ['total','covered','below','zero'])count(c[k]);
  if(c.covered+c.below!==c.total||c.zero>c.below)fail();
  return x;
}
module.exports={periods,validateOperationalReport};
