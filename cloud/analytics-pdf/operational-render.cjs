'use strict';
const path=require('node:path');
const {validateOperationalReport}=require('./owner-operational-contract.cjs');
const fmt=n=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(n);
const rub=n=>fmt(n)+' ₽';
const delta=(a,b)=>b===0?(a===0?'0%':'нет базы'):fmt(Math.round((a-b)/Math.abs(b)*1000)/10)+'%';
const days=w=>Math.round((Date.parse(w.end)-Date.parse(w.start))/86400000)+1;
const average=m=>m.orders?m.revenue/m.orders:0;
function pageModel(report){
  const r=validateOperationalReport(report),w=r.week,d=r.decade,c=r.coverage;
  const row=(name,a,b,f)=>[name,f(a),f(b),delta(a,b)];
  function comparison(p){return [
    row('Выручка после возвратов',p.current.revenue,p.previous.revenue,rub),
    row('Оплаченные продажи',p.current.orders,p.previous.orders,fmt),
    row('Средний чек',average(p.current),average(p.previous),rub),
    row('Точки с продажами',p.current.active_points,p.previous.active_points,fmt)];}
  const range=w=>w.start+' — '+w.end;
  return [
    {title:'Оперативная сводка',subtitle:'Завершённая неделя · Красноярск',period:range(w.current_period),
      sections:[
        {title:'Сравнение с предыдущей неделей',rows:[...comparison(w),row('Вклад продаж с точкой',w.current.profit_with_point,w.previous.profit_with_point,rub)],
          note:'Ранее: '+range(w.previous_period)+'. Вклад продаж — управленческая оценка после себестоимости, налога, комиссий и других переменных затрат, до постоянных расходов. Продажи без точки: '+w.current.unassigned_orders+' / '+w.previous.unassigned_orders+'.'},
        {title:'Содержание точек · последние 30 суток',rows:[
          ['Активные розничные точки',fmt(c.total),'',''],
          ['Достигли 2 000 ₽ выручки',fmt(c.covered),'',''],
          ['Ниже порога',fmt(c.below),'',''],
          ['Из них без выручки',fmt(c.zero),'','']
        ],note:'Порог — ориентир содержания, а не окупаемость оборудования или бухгалтерская прибыль.'}
      ]},
    {title:'Данные для рассылки',subtitle:'Последняя завершённая календарная декада',period:range(d.current_period),
      sections:[{title:'Сравнение с предыдущей декадой',rows:[...comparison(d),row('Выручка в день',d.current.revenue/days(d.current_period),d.previous.revenue/days(d.previous_period),rub)],
        note:'Ранее: '+range(d.previous_period)+'. Дней: '+days(d.current_period)+' / '+days(d.previous_period)+'. При разной длине периодов ориентируйтесь на показатели за день.'},
        {title:'Для внутреннего согласования',rows:[],note:'Используйте динамику продаж и спроса при подготовке сообщения партнёрам. Точные финансовые данные предназначены для собственника. Автоматической публикации и рассылки нет.'}]}
  ];
}
async function renderOperational(report,{font=path.join(__dirname,'fonts','DejaVuSans.ttf'),extraPages=[]}={}){
  const PDFDocument=require('pdfkit'),pages=[...pageModel(report),...extraPages],doc=new PDFDocument({autoFirstPage:false,margin:0,compress:true,info:{Title:'ХвостМаркет — оперативная сводка',Author:'HvostMarket'}});
  const chunks=[];let total=0;
  const result=new Promise((resolve,reject)=>{doc.on('data',b=>{total+=b.length;if(total>1024*1024){doc.destroy(Error('PDF limit'));return;}chunks.push(b);});doc.once('error',reject);doc.once('end',()=>resolve(Buffer.concat(chunks,total)));});
  try{for(let i=0;i<pages.length;i++){
    const p=pages[i];doc.addPage({size:'A4',margin:0});doc.font(font);
    doc.rect(0,0,595.28,112).fill('#163A36');doc.fillColor('#FFFFFF').fontSize(13).text('ХВОСТМАРКЕТ  /  АНАЛИТИКА',36,24);
    doc.fontSize(24).text(p.title,36,47);doc.fontSize(11).text(p.subtitle,36,82);
    doc.fillColor('#163A36').fontSize(14).text(p.period,36,130);
    let y=166;
    for(const s of p.sections){
      doc.fillColor('#163A36').fontSize(14).text(s.title,36,y);y+=26;
      if(s.rows.length&&(s.headers||s.rows[0][2]!=='')){const h=s.headers||['Сейчас','Ранее','Изм.'];doc.fillColor('#536A65').fontSize(9);for(let k=0;k<3;k++)doc.text(h[k],270+k*100,y,{width:k===2?89:95,align:'right'});y+=20;}
      for(let j=0;j<s.rows.length;j++){
        const row=s.rows[j];doc.fontSize(10);
        const height=s.wrapLabels?Math.max(30,doc.heightOfString(row[0],{width:222,lineGap:1})+10):30;
        if(y+height>750)throw Error('Operational PDF row overflow');
        if(j%2===0)doc.rect(36,y-4,523,height).fill('#EDF4F1');
        doc.fillColor('#203C36').fontSize(10).text(row[0],43,y,s.wrapLabels?{width:222,lineGap:1}:{width:222,lineBreak:false});
        for(let k=1;k<=3;k++)doc.text(row[k],270+(k-1)*100,y,{width:k===3?89:95,align:'right',lineBreak:false});
        y+=height;
      }
      doc.fillColor('#536A65').fontSize(10).text(s.note,36,y+6,{width:523,lineGap:3});y=doc.y+31;
      if(y>780)throw Error('Operational PDF page overflow');
    }
    doc.moveTo(36,790).lineTo(559,790).strokeColor('#CFDED9').stroke();
    doc.fillColor('#536A65').fontSize(9).text('Внутренний отчёт · С уважением, команда ХвостМаркет',36,803,{width:480,lineBreak:false}).text((i+1)+' / '+pages.length,510,803,{width:49,align:'right',lineBreak:false});
  }doc.end();}catch(e){doc.destroy(e);}
  return {pdf:await result,pages:pages.length};
}
module.exports={pageModel,renderOperational};
