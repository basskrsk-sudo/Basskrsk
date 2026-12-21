'use strict';
// Candidate renderer. Not connected to a cloud entry point or live reports.
// Use the original seven-page composition, but render vector text and shapes
// in memory rather than invoking ImageMagick or writing intermediate JPEGs.
const path=require('node:path');
const {WeeklyPageBase,buildWeeklyPages}=require('./weekly-report-layout.cjs');
const WIDTH=1240,HEIGHT=1754,PW=595.28,PH=841.89,SX=PW/WIDTH,SY=PH/HEIGHT;
const MAX_PDF=1024*1024;
function makePage(doc,boldFont){
  let pages=0,commands=0;
  const geometry=(...values)=>{if(values.some(x=>typeof x!=='number'||!Number.isFinite(x)||Math.abs(x)>100000))throw Error('Invalid weekly geometry');};
  function color(x){if(typeof x!=='string'||!/^#[0-9A-Fa-f]{6}$/.test(x))throw Error('Invalid weekly color');return x;}
  return class VectorPage extends WeeklyPageBase{
    constructor(font,title,subtitle){
      super();if(++pages>7)throw Error('Weekly page limit');this.font=font;
      doc.addPage({size:[PW,PH],margin:0});
      this.rect(0,0,WIDTH,HEIGHT,'#F7F5EF');
      this.rect(0,0,WIDTH,175,'#1C3A2F');
      this.text(62,78,title,38,'#FFFFFF');
      this.text(62,128,subtitle,22,'#D9F0E5');
    }
    rect(x1,y1,x2,y2,fill,radius=0){
      geometry(x1,y1,x2,y2,radius);
      if(++commands>5000||x1<0||y1<0||x2>x1+WIDTH||y2>y1+HEIGHT||x2<x1||y2<y1)throw Error('Invalid weekly rectangle');
      const x=x1*SX,y=y1*SY,w=(x2-x1)*SX,h=(y2-y1)*SY;
      if(!w||!h)return;
      if(x2>WIDTH||y2>HEIGHT)throw Error('Weekly rectangle overflow');
      if(radius)doc.roundedRect(x,y,w,h,Math.min(radius*SX,w/2,h/2)).fill(color(fill));
      else doc.rect(x,y,w,h).fill(color(fill));
    }
    text(x,y,value,size,fill,bold=false){
      geometry(x,y,size);if(++commands>5000||x<0||x>=WIDTH||y<0||y>HEIGHT-12||size<=0||size>100)throw Error('Weekly text overflow');
      if(value!=null&&!['string','number','boolean','undefined'].includes(typeof value))throw Error('Invalid weekly text');
      const label=String(value??'').replace(/[\r\n]/g,' ');
      if(label.length>1500||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(label))throw Error('Weekly text limit');
      const width=(WIDTH-x-28)*SX,pt=size*SY;
      if(width<=0)throw Error('Weekly text width');
      doc.font(bold?boldFont:this.font).fontSize(pt).fillColor(color(fill||'#2A2218'));
      // Preserve the shared layout's explicit lines and avoid accidental
      // PDFKit overflow pages; only shorten a line that would leave the page.
      let line=label;
      if(doc.widthOfString(line)>width){
        const chars=[...line];while(chars.length&&doc.widthOfString(chars.join('')+'…')>width)chars.pop();
        line=chars.join('')+'…';
      }
      doc.text(line,x*SX,y*SY,{lineBreak:false,baseline:'alphabetic'});
    }
    finish(){return pages;}
  };
}
async function renderWeeklyVector(report,{font=path.join(__dirname,'fonts','DejaVuSans.ttf'),boldFont=path.join(__dirname,'fonts','DejaVuSans-Bold.ttf')}={}){
  const PDFDocument=require('pdfkit'),doc=new PDFDocument({autoFirstPage:false,margin:0,compress:true,
    info:{Title:'ХвостМаркет — управленческий отчёт',Author:'HvostMarket'}});
  const chunks=[];let total=0,pages=0;
  const output=new Promise((resolve,reject)=>{
    doc.on('pageAdded',()=>{pages++;});
    doc.on('data',buf=>{total+=buf.length;if(total>MAX_PDF){doc.destroy(Error('Weekly PDF size limit'));return;}chunks.push(buf);});
    doc.once('error',reject);doc.once('end',()=>resolve(Buffer.concat(chunks,total)));
  });
  try{
    const composed=buildWeeklyPages(report,font,makePage(doc,boldFont));
    if(composed.length!==7||pages!==7)throw Error('Weekly page count');
    doc.end();
  }catch(error){doc.destroy(error);}
  const pdf=await output;
  if(pages!==7||pdf.length<1000||pdf.length>MAX_PDF||pdf.subarray(0,5).toString()!=='%PDF-')throw Error('Weekly PDF integrity');
  return {pdf,pages};
}
module.exports={renderWeeklyVector};
