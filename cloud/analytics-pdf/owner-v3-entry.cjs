'use strict';
// A separate pinned version: the existing owner-month-v1 contract is unchanged.
const crypto=require('node:crypto');
const {handler:legacyHandler}=require('./owner-v2-entry.cjs');
const {validateOperationalDetail}=require('./owner-operational-detail-contract.cjs');
const {renderOperationalDetail}=require('./operational-detail-render.cjs');
const {MAX_REQUEST,MAX_PDF}=require('./owner-pdf-contract.cjs');
const reply=(statusCode,payload)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(payload)});
function unpack(event){
  if(!event||typeof event!=='object'||Array.isArray(event))throw Error();
  if(Object.hasOwn(event,'httpMethod')||Object.hasOwn(event,'requestContext')){
    if(event.httpMethod!=='POST'||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>MAX_REQUEST)throw Error();
    return JSON.parse(event.body);
  }return event;
}
function createHandler({render=renderOperationalDetail,legacy=legacyHandler}={}){
  return async event=>{
    if(process.env.HM_OWNER_PDF_ENABLED!=='1')return reply(503,{ok:false,code:'disabled'});
    let x;try{x=unpack(event);if(!x||typeof x!=='object'||Array.isArray(x)||Buffer.byteLength(JSON.stringify(x))>MAX_REQUEST)throw Error();}catch{return reply(400,{ok:false,code:'invalid_report'});}
    if(x.action==='owner-month-v1'||x.action==='owner-operational-v2')return legacy(event);
    try{if(Object.keys(x).length!==3||x.action!=='owner-operational-v3'||typeof x.requestId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x.requestId))throw Error();validateOperationalDetail(x.report);}
    catch{return reply(400,{ok:false,code:'invalid_report'});}
    try{const {pdf,pages}=await render(x.report);
      if(!Buffer.isBuffer(pdf)||pdf.length<1000||pdf.length>MAX_PDF||pdf.subarray(0,5).toString()!=='%PDF-'||pages!==4)throw Error();
      return reply(200,{ok:true,synthetic:false,requestId:x.requestId,period:x.report.summary.decade.current_period.end,pages,bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')});
    }catch{return reply(500,{ok:false,code:'render_failed'});}
  };
}
module.exports={handler:createHandler(),createHandler};
