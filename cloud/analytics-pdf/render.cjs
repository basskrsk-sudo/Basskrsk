'use strict';
const path=require('node:path');
const {buildMonthPages}=require('./owner-month-layout.cjs');
const MAX_PDF_BYTES=1024*1024;
const MAX_PAGES=8;
const FONT=path.join(__dirname,'fonts','DejaVuSans.ttf');
const SCALE=595.28/1240;
async function renderSyntheticMonth(report,{font=FONT,synthetic=true}={}){
  const pdfkit=require('pdfkit');
  const PDFDocument=pdfkit.PDFDocument||pdfkit;
  const pages=buildMonthPages(report);
  if(!Array.isArray(pages)||pages.length<1||pages.length>MAX_PAGES)throw Error('page_limit');
  const doc=new PDFDocument({autoFirstPage:false,margin:0,compress:true,
    info:{Title:synthetic?'ХвостМаркет — тестовый PDF':'ХвостМаркет — отчёт собственникам',Author:'HvostMarket',Subject:synthetic?'Синтетические данные':'Внутренний отчёт'}});
  const chunks=[];let total=0;
  const completed=new Promise((resolve,reject)=>{
    doc.on('data',chunk=>{
      total+=chunk.length;
      if(total>MAX_PDF_BYTES){doc.destroy(Error('pdf_size_limit'));return;}
      chunks.push(chunk);
    });
    doc.once('error',reject);
    doc.once('end',()=>resolve(Buffer.concat(chunks,total)));
  });
  try{
    for(const commands of pages){
      doc.addPage({size:[595.28,841.89],margin:0});
      doc.font(font);
      for(const op of commands){
        if(![op.x,op.y].every(Number.isFinite))throw Error('invalid_coordinate');
        if(op.type==='rect'){
          if(![op.w,op.h].every(Number.isFinite))throw Error('invalid_shape');
          doc.rect(op.x*SCALE,op.y*SCALE,op.w*SCALE,op.h*SCALE).fill(op.fill);
        }else if(op.type==='text'){
          if(!Number.isFinite(op.size)||op.value.length>300)throw Error('invalid_text');
          doc.fontSize(op.size*SCALE).fillColor(op.fill);
          doc.text(op.value,op.x*SCALE,op.y*SCALE,{lineBreak:false,baseline:'alphabetic'});
        }else throw Error('invalid_operation');
      }
    }
    doc.end();
  }catch(e){doc.destroy(e);}
  return {pdf:await completed,pages:pages.length};
}
module.exports={renderSyntheticMonth,MAX_PDF_BYTES,MAX_PAGES};
