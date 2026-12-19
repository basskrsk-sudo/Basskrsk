'use strict';
// Separate, private IAM-only production candidate. Default disabled.
// No local data stores, outbound requests, payment/Telegram credentials or logs.
const crypto=require('node:crypto');
const {validateReport,MAX_REQUEST,MAX_PDF,pageCount}=require('./owner-pdf-contract.cjs');
const {renderSyntheticMonth}=require('./render.cjs');
function reply(statusCode,payload){return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(payload)};}
function parse(event){
  if(!event||typeof event!=='object'||Array.isArray(event))throw Error();
  let input=event;
  if(Object.hasOwn(event,'httpMethod')||Object.hasOwn(event,'requestContext')){
    if(event.httpMethod!=='POST'||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>MAX_REQUEST)throw Error();
    input=JSON.parse(event.body);
  }
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==3||
     input.action!=='owner-month-v1'||typeof input.requestId!=='string'||
     !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.requestId)||
     Buffer.byteLength(JSON.stringify(input))>MAX_REQUEST)throw Error();
  return {requestId:input.requestId,report:validateReport(input.report)};
}
function createHandler({render=(r)=>renderSyntheticMonth(r,{synthetic:false})}={}){
  return async function handler(event){
    if(process.env.HM_OWNER_PDF_ENABLED!=='1')return reply(503,{ok:false,code:'disabled'});
    let input;try{input=parse(event);}catch{return reply(400,{ok:false,code:'invalid_report'});}
    try{
      const {pdf,pages}=await render(input.report);
      if(!Buffer.isBuffer(pdf)||pdf.length<1000||pdf.length>MAX_PDF||pdf.subarray(0,5).toString()!=='%PDF-'||
         pages!==pageCount(input.report))throw Error();
      return reply(200,{ok:true,synthetic:false,requestId:input.requestId,period:input.report.period.key,pages,bytes:pdf.length,
        sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')});
    }catch{return reply(500,{ok:false,code:'render_failed'});}
  };
}
module.exports={handler:createHandler(),createHandler,parse};
