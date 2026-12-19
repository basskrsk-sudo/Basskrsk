'use strict';
// Stage 2 only: private IAM invocation and a fixed synthetic fixture.
// No DB, payment APIs, Telegram/MAX credentials, timers, storage or outbound calls.
const crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {syntheticReport}=require('./synthetic.cjs');
const {renderSyntheticMonth}=require('./render.cjs');
function reply(statusCode,payload){return {statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(payload)};}
function parse(event){
  if(!event||typeof event!=='object'||Array.isArray(event))return null;
  let input=event;
  if(Object.hasOwn(event,'httpMethod')||Object.hasOwn(event,'requestContext')){
    if(event.httpMethod!=='POST'||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>256)return null;
    try{input=JSON.parse(event.body);}catch{return null;}
  }
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==1||input.action!=='synthetic-pdf')return null;
  return input;
}
function createHandler({render=renderSyntheticMonth}={}){
  return async function handler(event){
    if(process.env.HM_PDF_PILOT_ENABLED!=='1')return reply(503,{ok:false,code:'pilot_disabled'});
    const expires=process.env.HM_PDF_PILOT_EXPIRES_MS;
    if(expires!==undefined&&(!/^\d{13}$/.test(expires)||Date.now()>=Number(expires)))
      return reply(503,{ok:false,code:'pilot_expired'});
    if(!parse(event))return reply(400,{ok:false,code:'synthetic_action_only'});
    const start=performance.now();
    try{
      const {pdf,pages}=await render(syntheticReport());
      if(!Buffer.isBuffer(pdf)||pdf.length<1000||pdf.length>1024*1024||!pdf.subarray(0,5).equals(Buffer.from('%PDF-'))||
         !Number.isInteger(pages)||pages<1||pages>8)throw Error('invalid_pdf');
      return reply(200,{ok:true,synthetic:true,pages,bytes:pdf.length,
        sha256:crypto.createHash('sha256').update(pdf).digest('hex'),
        durationMs:Math.round(performance.now()-start),
        rssMiB:Math.ceil(process.memoryUsage().rss/1024/1024),
        pdfBase64:pdf.toString('base64')});
    }catch{return reply(500,{ok:false,code:'render_failed'});}
  };
}
module.exports={handler:createHandler(),createHandler,parse};
