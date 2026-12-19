'use strict';
// A single bounded DTO for both ends. No order IDs, customer/partner contacts,
// payment information, raw rows or arbitrary extra properties on the wire.
const MAX_REQUEST=128*1024,MAX_PDF=1024*1024,MAX_POINTS=45,MAX_PAGES=8;
const fail=()=>{throw Object.assign(Error('Invalid owner PDF data'),{code:'OWNER_PDF_DTO_INVALID'});};
function obj(x){if(!x||typeof x!=='object'||Array.isArray(x))fail();return x;}
function number(x){if(typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>1e12)fail();return x;}
function count(x){number(x);if(!Number.isSafeInteger(x)||x<0)fail();return x;}
function bool(x){if(typeof x!=='boolean')fail();return x;}
function str(x,max=100){if(typeof x!=='string'||!x.length||x.length>max||/[\u0000-\u001f\u007f]/.test(x))fail();return x;}
function date(x){if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x))fail();const d=new Date(x+'T00:00:00Z');if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==x)fail();return x;}
function month(x){if(typeof x!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(x))fail();return x;}
function monthLabel(x){str(x);if(!/^(Январь|Февраль|Март|Апрель|Май|Июнь|Июль|Август|Сентябрь|Октябрь|Ноябрь|Декабрь) \d{4}$/.test(x))fail();return x;}
function time(x){if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)||!Number.isFinite(Date.parse(x)))fail();return x;}
function freeLabel(x){str(x,100);if(/@|https?:|(?:\d[\s().+-]*){7,}/i.test(x))fail();return x;}
function array(x,max,fn){if(!Array.isArray(x)||x.length>max)fail();return x.map(fn);}
function makeProject({exact=false,approved=null}={}){
  function pick(input,fields){
    const x=obj(input),out={};
    if(exact&&(Object.keys(x).length!==Object.keys(fields).length||Object.keys(x).some(k=>!Object.hasOwn(fields,k))))fail();
    for(const [k,fn] of Object.entries(fields)){
      if(!Object.hasOwn(x,k))fail();
      out[k]=fn(x[k]);
    }
    return out;
  }
  function label(x,kind,nullable=false){
    if(nullable&&x===null)return null;
    const s=freeLabel(x);
    if(approved&&!approved[kind]?.has(s))throw Object.assign(Error('Report contains unreviewed display labels'),{code:'OWNER_PDF_LABEL_REVIEW'});
    return s;
  }
  const metrics=x=>pick(x,{revenue:number,sales:count,average_check:number,self_orders:count,self_revenue:number,refunds:number});
  return input=>{
    const out=pick(input,{
      period:x=>pick(x,{key:month,label:monthLabel,start_local:date,end_local:date,days:x=>{count(x);if(x<28||x>31)fail();return x;},
        previous:x=>pick(x,{label:monthLabel})}),
      generated_at:time,current:metrics,previous:metrics,
      network:x=>pick(x,{selling:count,new_points:count,top_two_share:number,zero_sales_active_now:count,
        registered_known:count,unknown_dates:count,active_now:count,stocked_now:count}),
      points:x=>array(x,MAX_POINTS,p=>pick(p,{name:v=>label(v,'points'),active:bool,created_date:v=>v===null?null:date(v),
        sales:count,revenue:number,previous_revenue:number,sku:count})),
      other:x=>pick(x,{sales:count,revenue:number,previous_revenue:number}),
      trend:x=>array(x,3,t=>pick(t,{label:monthLabel,revenue:number,sales:count,average_check:number})),
      daily:x=>array(x,31,d=>pick(d,{day:date,revenue:number,sales:count})),
      customers:x=>pick(x,{unique:count,with_phone:count,repeat:count,repeat_7d:count}),
      products:x=>array(x,8,p=>pick(p,{name:v=>label(v,'products'),weight:v=>v==null||v===''?'':label(v,'weights'),units:count})),
      expenses:x=>array(x,100,e=>pick(e,{category:v=>label(v,'expenses',true),amount:number})),
      expense_total:number,previous_expense_total:number,max_check:number,
      forecast:x=>pick(x,{base_count:count,base_revenue:number,per_point_30d:v=>v===null?null:number(v)})
    });
    if(out.daily.length!==out.period.days||out.trend.length<1||out.period.start_local.slice(0,7)!==out.period.key||
       out.period.end_local.slice(0,7)!==out.period.key)fail();
    if(Buffer.byteLength(JSON.stringify(out))>MAX_REQUEST-256)fail();
    return out;
  };
}
function projectReport(input,approved){if(!approved)fail();return makeProject({approved})(input);}
const validateReport=makeProject({exact:true});
function parseApproved(raw){
  if(typeof raw!=='string'||Buffer.byteLength(raw)>32768)fail();
  let o;try{o=JSON.parse(raw);}catch{fail();}
  obj(o);const kinds=['points','products','weights','expenses'];
  if(Object.keys(o).length!==kinds.length||Object.keys(o).some(k=>!kinds.includes(k)))fail();
  const result={};for(const k of kinds)result[k]=new Set(array(o[k],500,freeLabel));
  return result;
}
function pageCount(report){return 5+Math.max(1,Math.ceil(report.points.length/15));}
module.exports={MAX_REQUEST,MAX_PDF,MAX_POINTS,MAX_PAGES,projectReport,validateReport,parseApproved,pageCount};
