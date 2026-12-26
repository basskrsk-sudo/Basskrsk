'use strict';
// Runs only as a privately invoked, pinned Yandex Cloud Functions version.
// No DB, payment credentials, external requests, persistent files or logs.
const crypto=require('node:crypto'),path=require('node:path');
const {validate,compactSale,salePoint,MAX_REQUEST,MAX_PDF,MAX_PAGES}=require('./contract.cjs');
const TAG='settlement-pdf-v1';
const reply=(statusCode,payload)=>({statusCode,headers:{'Content-Type':'application/json','Cache-Control':'no-store'},body:JSON.stringify(payload)});
const fmt=n=>Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
// The wire labels are the stable accounting contract, not display labels.
// Only the renderer groups/relabels them: it never changes the ledger totals.
function summaryGroups(items){
 const byLabel=new Map(items.map(x=>[x.label,x]));
 const take=(label,shown)=>{
  const x=byLabel.get(label);
  if(!x)throw Error('missing_summary_item');
  byLabel.delete(label);
  return {label:shown,amount:x.amount};
 };
 const components=[
  take('Комиссия','Вознаграждение за продажи'),
  take('Бонусы','Дополнительные бонусы'),
  take('Оплата часов','Оплата рабочих часов')
 ];
 const total=take('Начислено','Итого начислено');
 const review=[take('Требует сверки','Начисления, требующие сверки (не входят в итог)')];
 const settlements=[
  take('Денежные выплаты','Выплачено за период'),
  take('Зачтено авансом','Зачтено из аванса'),
  take('Внесено авансов','Внесено авансов за период'),
  take('Аннулировано авансов','Аннулировано авансов'),
  take('Удержания за возвраты','Удержано за возвраты')
 ];
 if(byLabel.size)throw Error('unknown_summary_item');
 return {components,total,review,settlements};
}
async function render(report){
 validate(report);
 const PDFDocument=require('pdfkit');
 const doc=new PDFDocument({size:'A4',autoFirstPage:false,margin:44,compress:true,info:{Title:'ХвостМаркет — отчёт по расчётам',Author:'ХвостМаркет'}});
 const chunks=[];let bytes=0,pages=0;
 const completed=new Promise((resolve,reject)=>{
  doc.on('data',chunk=>{bytes+=chunk.length;if(bytes>MAX_PDF){doc.destroy(Error('pdf_size'));return;}chunks.push(chunk);});
  doc.once('error',reject);doc.once('end',()=>resolve(Buffer.concat(chunks,bytes)));
 });
 const font=path.join(__dirname,'fonts','DejaVuSans.ttf'),bold=path.join(__dirname,'fonts','DejaVuSans-Bold.ttf');
 function addPage(){
  if(++pages>MAX_PAGES)throw Error('page_limit');
  doc.addPage();doc.font(bold).fontSize(12).fillColor('#124D38').text('ХВОСТМАРКЕТ  |  ЦЕНТР РАСЧЁТОВ',44,38,{lineBreak:false});
  doc.font(font).fontSize(8).fillColor('#527064').text(report.period.start+' — '+report.period.end+'  ·  Красноярск  ·  Стр. '+pages,44,55,{lineBreak:false});
  doc.moveTo(44,72).lineTo(551,72).strokeColor('#D6E4DC').stroke();
  doc.x=44;doc.y=86;
 }
 function room(h){if(doc.y+h>790)addPage();}
 function line(value,{size=10,weight=false,color='#24352D',gap=4}={}){
  const opts={width:507,lineGap:2};doc.font(weight?bold:font).fontSize(size).fillColor(color);
  const h=doc.heightOfString(value,opts)+gap;
  room(h);doc.font(weight?bold:font).fontSize(size).fillColor(color);doc.text(value,44,doc.y,opts);doc.y+=gap;
 }
 function heading(t){room(36);doc.y+=7;line(t,{size:13,weight:true,color:'#124D38',gap:7});}
 function totals(title,items){
  const nonzero=items.filter(x=>x.amount!==0);
  if(!nonzero.length)return;
  heading(title);
  for(const x of nonzero)line(x.label+': '+fmt(x.amount),{size:10,gap:2});
 }
 // A sale's financial cells are always on the same baseline. On portrait
 // A4 a long basket is referenced by * and printed in full below the table.
 // Never let PDFKit wrap a financial cell or cut off a recorded amount.
 function salesTable(sales){
  if(!sales.length)return;
  const common=salePoint(sales),notes=[];
  const compactDate=s=>String(s||'').replace(/^(\d\d\.\d\d)\.\d\d(\d\d)(?:, (\d\d:\d\d))?$/u,(_,d,y,t)=>d+'.'+y+(t?' '+t:''));
  function measure(value,size,weight=false){
   doc.font(weight?bold:font).fontSize(size);
   return doc.widthOfString(String(value));
  }
  const numbers=sales.map(s=>Number(s.amount).toLocaleString('ru-RU',{maximumFractionDigits:2}));
  const baseWidth=Math.max(47,...sales.map(s=>Math.ceil(measure(s.base||'—',8))+2));
  const amountWidth=Math.max(58,...numbers.map(s=>Math.ceil(measure(s,8,true))+2));
  const dateWidth=Math.max(69,...sales.map(s=>Math.ceil(measure(compactDate(s.date),8))+2));
  const rateWidth=65,statusWidth=23,gap=4;
  const productWidth=507-dateWidth-baseWidth-rateWidth-amountWidth-statusWidth-gap*5;
  if(productWidth<90)throw Error('sale_columns_overflow');
  const widths=[dateWidth,productWidth,baseWidth,rateWidth,amountWidth,statusWidth];
  const starts=widths.map((_,i)=>44+widths.slice(0,i).reduce((a,b)=>a+b,0)+gap*i);
  function fit(value,width,weight=false,min=8){
   let size=9;
   while(size>min&&measure(value,size,weight)>width)size-=0.5;
   return {size,ok:measure(value,size,weight)<=width};
  }
  function cell(value,i,y,{weight=false,right=false,header=false}={}){
   const s=String(value),width=widths[i],f=fit(s,width,weight,header?7:8);
   if(!f.ok)throw Error('sale_cell_overflow');
   doc.font(weight?bold:font).fontSize(f.size).fillColor(header?'#527064':'#24352D');
   const x=starts[i]+(right?width-measure(s,f.size,weight):0);
   doc.text(s,x,y,{lineBreak:false});
  }
  function tableHeader(continued=false){
   heading(continued?'Продажи — продолжение':'Продажи ('+sales.length+')');
   if(common&&!continued)line('Точка: '+common,{size:9,color:'#52665C',gap:4});
   const y=doc.y;
   ['Дата / время','Товар','База, ₽','Ставка','Начисл., ₽','Ст.'].forEach((v,i)=>cell(v,i,y,{weight:true,right:[2,4].includes(i),header:true}));
   doc.y=y+14;doc.moveTo(44,doc.y).lineTo(551,doc.y).strokeColor('#D6E4DC').stroke();doc.y+=5;doc.x=44;
  }
  room(92);tableHeader();
  for(let i=0;i<sales.length;i++){
   const s=sales[i],ref=s.ref||'стр. '+(i+1);
   const fullProducts=[s.products,!common?s.point:''].filter(Boolean).join(' · ');
   const full=ref+' '+fullProducts;
   let product=full,rate=s.rate||'—',detail=[];
   if(!fit(product,productWidth).ok){
    const chars=Array.from(full);
    while(chars.length&&!fit(chars.join('')+'…',productWidth).ok)chars.pop();
    product=chars.join('').trimEnd()+'…';
    detail.push(fullProducts);
   }
   if(!fit(rate,rateWidth).ok){detail.push('Ставка '+rate);rate='—';}
   if(s.extra)detail.push(s.extra);
   const mark=s.status+(detail.length?'*':'');
   if(detail.length)notes.push(ref+': '+detail.join(' · '));
   if(doc.y+15>790){addPage();tableHeader(true);}
   const y=doc.y;
   [compactDate(s.date),product,s.base||'—',rate,numbers[i],mark].forEach((v,j)=>cell(v,j,y,{weight:j===4,right:[2,4].includes(j)}));
   doc.y=y+15;doc.x=44;
  }
  line('Без отметки — не закрыто; В — выплачено по учёту; А — зачтено авансом; ! — особый статус; * — уточнение ниже. Прочерк — нет подтверждённых данных.',{size:8,color:'#52665C',gap:4});
  if(notes.length){heading('Уточнения к продажам');for(const n of notes)line(n,{size:9,gap:3});}
 }
 function rows(title,items){
  if(!items.length)return;
  heading(title+' ('+items.length+')');
  for(const x of items){
   room(58);
   line(x.date+'  |  '+x.label+'  |  '+fmt(x.amount),{size:10,weight:true,gap:2});
   const info=[x.status,x.role,x.point,x.detail].filter(Boolean).join(' · ');
   if(info)line(info,{size:9,color:'#52665C',gap:5});
  }
 }
 try{
  addPage();line('Отчёт по расчётам',{size:22,weight:true,color:'#124D38',gap:8});
  line(report.recipient,{size:15,weight:true});line(report.roles,{size:11});
  line('Сформирован: '+new Date(report.generated).toLocaleString('ru-RU',{timeZone:'Asia/Krasnoyarsk'})+' (Красноярск)',{size:9,color:'#52665C'});
  const due=report.current.find(x=>x.label==='К отдельной выплате');
  if(!due)throw Error('missing_payable_amount');
  room(80);doc.y+=6;
  line('К оплате: '+fmt(due.amount),{size:24,weight:true,color:'#124D38',gap:6});
  line('На дату формирования по всем незакрытым начислениям, не только за выбранный период. Не подтверждение перевода.',{size:9,color:'#52665C',gap:8});
  const groups=summaryGroups(report.totals);
  const components=groups.components.filter(x=>x.amount!==0);
  if(components.length||groups.total.amount!==0){
   room(42+components.length*18);
   heading('Начисления за закрытый период');
   for(const x of components)line(x.label+': '+fmt(x.amount),{size:10,gap:2});
   room(34);doc.y+=3;doc.moveTo(44,doc.y).lineTo(551,doc.y).strokeColor('#D6E4DC').stroke();doc.y+=7;
   line(groups.total.label+': '+fmt(groups.total.amount),{size:13,weight:true,color:'#124D38',gap:6});
  }
  totals('Требует отдельной сверки',groups.review);
  totals('Выплаты и движения авансов за период',groups.settlements);
  if(groups.settlements.some(x=>x.amount!==0))
   line('Выплаты и зачёты не входят в сумму начислений за этот период.',{size:9,color:'#52665C'});
  totals('Текущие остатки на дату отчёта',report.current.filter(x=>x.label!=='К отдельной выплате'&&!(x.label==='Незакрытые начисления'&&x.amount===due.amount)));
  totals('Начисления по ролям',report.sections);
  if(![...report.totals,...report.current,...report.sections].some(x=>x.amount!==0))
   line('Ненулевых итогов и остатков нет.',{size:10});
  const sales=[],other=[];
  for(const x of report.accruals){const sale=compactSale(x);if(sale)sales.push(sale);else other.push(x);}
  salesTable(sales);rows('Другие начисления',other);rows('Операции',report.operations);
  heading('Примечания');for(const n of report.notes)line(n,{size:9});
  line('С уважением, команда ХвостМаркет',{size:10,weight:true,color:'#124D38'});doc.end();
 }catch(e){doc.destroy(e);}
 return {pdf:await completed,pages};
}
function parse(event){
 let input=event;
 if(event&&Object.hasOwn(event,'httpMethod')){if(event.httpMethod!=='POST'||event.isBase64Encoded===true||typeof event.body!=='string'||Buffer.byteLength(event.body)>MAX_REQUEST)throw Error();input=JSON.parse(event.body);}
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==3||input.action!==TAG||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.requestId||'')||Buffer.byteLength(JSON.stringify(input))>MAX_REQUEST)throw Error();
 return {requestId:input.requestId,report:validate(input.report)};
}
function createHandler({renderPdf=render,enabled=()=>process.env.HM_SETTLEMENT_PDF_ENABLED==='1'}={}){
 return async event=>{
  if(!enabled())return reply(503,{ok:false,code:'disabled'});
  let p;try{p=parse(event);}catch{return reply(400,{ok:false,code:'invalid_report'});}
  try{
   const {pdf,pages}=await renderPdf(p.report);
   if(!Buffer.isBuffer(pdf)||pdf.length<1000||pdf.length>MAX_PDF||!Number.isInteger(pages)||pages<1||pages>MAX_PAGES||pdf.subarray(0,5).toString()!=='%PDF-')throw Error();
   return reply(200,{ok:true,requestId:p.requestId,start:p.report.period.start,end:p.report.period.end,pages,bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')});
  }catch{return reply(500,{ok:false,code:'render_failed'});}
 };
}
module.exports={handler:createHandler(),createHandler,render,summaryGroups};
