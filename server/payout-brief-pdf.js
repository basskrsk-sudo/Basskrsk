// Print-ready consolidated payout statement: one independent section per payee.
// Uses the same DejaVu/ImageMagick + JPEG PDF pipeline as other HvostMarket reports.
'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const {money,clean,formatSaleDateTime,payoutMethodGroups,payoutMethodDescription}=require('./payout-brief');
const {payoutMethodLabel}=require('./payout-methods');

const LABELS={partner:'Грумер',owner:'Владелец салона',manager:'Менеджер'};
const W=1240,H=1754;
function esc(value){
  return String(value??'').replace(/\\/g,'\\\\').replace(/'/g,"\\'")
    .replace(/[\x00-\x1f\x7f]/g,' ');
}
function wrap(value,width){
  const words=String(value??'').replace(/\s+/g,' ').trim().split(' ').filter(Boolean);
  const lines=[];let current='';
  for(let word of words){
    if(word.length>width){
      if(current){lines.push(current);current='';}
      while(word.length>width){lines.push(word.slice(0,width));word=word.slice(width);}
    }
    if(current && current.length+1+word.length>width){lines.push(current);current='';}
    current+=(current?' ':'')+word;
  }
  if(current)lines.push(current);
  return lines.length?lines:[''];
}
function payoutBriefPdfPages(report,font,options={}){
  const pages=[];
  let lines=[],y=0,person=null,pageNo=0;
  function rectangle(x1,y1,x2,y2,fill){
    lines.push("fill '"+fill+"' rectangle "+x1+","+y1+" "+x2+","+y2);
  }
  function text(x,yy,value,size=19,color='#22382C'){
    lines.push("font '"+esc(font)+"' font-size "+size+" fill '"+color+
      "' text "+x+","+yy+" '"+esc(value)+"'");
  }
  function startPage(recipient,continuation=false){
    person=recipient || person;
    lines=['push graphic-context',"viewbox 0 0 "+W+" "+H,
      "fill '#FFFFFF' rectangle 0,0 "+W+","+H];
    pages.push(lines);pageNo++;
    rectangle(0,0,W,166,'#1C3A2F');
    text(60,69,'ХвостМаркет',36,'#FFFFFF');
    text(60,115,'Справка для подготовки выплат',29,'#FFFFFF');
    text(60,147,'Срез начислений: '+formatSaleDateTime(report.generated_at)+' (Красноярск)',18,'#FFFFFF');
    y=218;
    if(person){
      for(const part of wrap('Получатель: '+clean(person.name,110),62)){
        text(60,y,part,part.startsWith('Получатель:')?27:25);y+=38;
      }
      text(60,y,person.roles_label+(continuation?' (продолжение)':''),19,'#52695A');
      y+=39;
      text(60,y,(person.monthly?'Расчётный период: ':'Даты начислений: ')+(person.period?.label || 'не указаны'),20,'#1C3A2F');
      y+=29;
      text(60,y,'Дата продажи — по времени создания оплаченного заказа.',16,'#64766B');
      y+=35;
    }
  }
  function footer(){
    for(let i=0;i<pages.length;i++){
      const p=pages[i];
      p.push("font '"+esc(font)+"' font-size 15 fill '#66776A' text 60,1695 'Подготовлено в ХвостМаркете. Не является подтверждением перевода денег.'");
      p.push("font '"+esc(font)+"' font-size 15 fill '#66776A' text 1035,1695 'Лист "+(i+1)+" из "+pages.length+"'");
      p.push('pop graphic-context');
    }
  }
  function ensure(height=58){
    if(y+height>1625)startPage(person,true);
  }
  function paragraph(value,color='#52695A',size=18){
    for(const part of wrap(value,Math.max(37,Math.floor(1075/(size*.56))))){
      ensure(size*1.55);
      text(65,y,part,size,color);y+=size*1.4;
    }
    y+=7;
  }
  function line(label,amount,style='normal'){
    const labelLines=wrap(label,style==='total'?49:70);
    const height=Math.max(58,24+labelLines.length*25);
    ensure(height+16);
    const background=style==='total'?'#E4F1E5':style==='heading'?'#F1F6F0':'#FFFFFF';
    rectangle(58,y-25,1180,y+height-28,background);
    for(let i=0;i<labelLines.length;i++)text(75,y+i*25,labelLines[i],style==='total'?22:19);
    text(965,y+2,money(amount),style==='total'?26:21,
      style==='total'?'#1B6944':'#263B2D');
    y+=height;
  }
  if(!options.recipient){
  startPage(null);
  paragraph('Ведомость · '+report.people.length+' получателей', '#1C3A2F',27);
  if(report.period)paragraph('Расчётный период: '+report.period.label,'#1C3A2F',23);
  line('Всего к выплате (предварительно)',report.total,'total');
  line('Комиссионные начисления',report.commission);
  line('Невыплаченные бонусы',report.bonus);
  for(const role of ['partner','owner','manager'])line('В том числе: '+LABELS[role],report.role_totals[role]);
  paragraph('По способам выплаты:','#1C3A2F',23);
  for(const g of report.payout_method_groups||payoutMethodGroups(report.people)){
    line(g.label,g.amount,'heading');
    for(const payee of g.people)paragraph(payee.name+' · '+payee.roles.join(' + ')+' · '+money(payee.amount));
  }
  if(report.held_orders)paragraph('Внимание: '+report.held_orders+' исторических возвратов требуют проверки сохранённой ставки.','#A33D32',18);
  if(report.identities_to_verify?.length)paragraph('Совпадающие ФИО без подтверждённой личности не объединены; проверьте в админке.','#A33D32',17);
  paragraph('На следующих листах — отдельная справка каждому получателю. Если человек одновременно грумер и менеджер, начисления представлены в одной справке с разбивкой по ролям.', '#52695A',18);
  if(!report.people.length)paragraph('Невыплаченных начислений нет.');
  }
  const recipients=options.recipient ? [options.recipient] : report.people;
  for(const recipient of recipients){
    startPage(recipient);
    paragraph('Способ выплаты: '+payoutMethodDescription(recipient),'#1C3A2F',20);
    line('Общая сумма к выплате',recipient.total,'total');
    line('Комиссии со всех ролей',recipient.commission);
    if(recipient.bonus)line('Бонусы',recipient.bonus);
    if(recipient.monthly){
      line('Начислено за период',recipient.period_accrued);
      if(recipient.prior_accrued)line('Долг прошлых периодов',recipient.prior_accrued);
      if(recipient.undated_accrued)line('Начисления без даты (ранее)',recipient.undated_accrued);
      if(recipient.adjustments_applied)line('Корректировки',-recipient.adjustments_applied);
      if(recipient.deferred_commission)line('Комиссия перенесена',-recipient.deferred_commission);
    }
    for(const section of recipient.statements){
      ensure(140);
      y+=20;
      paragraph(section.role_label+(section.point?' · '+section.point:''),'#1C3A2F',23);
      paragraph('Способ выплаты: '+payoutMethodLabel(section.payout_method));
      line('Начислено с продаж ('+section.orders+' заказов)',section.gross_commission??section.commission,'heading');
      // Each order gets its own legible block with the original item snapshot,
      // full paid sale value, recorded rate and its exact payable commission.
      const sales=section.sales||[];
      if(!sales.length||(recipient.monthly&&!sales.some(s=>s.period_part==='current')))paragraph('Нет продаж к выплате за расчётный период.');
      for(const sale of sales){
        ensure(95);
        const heading='Дата продажи: '+(sale.date||'не указана')+' · '+clean(sale.point,45);
        if(sale.period_part==='prior'||sale.period_part==='undated')paragraph(sale.period_part==='prior'?'Долг прошлого периода':'Начисление без даты','#52695A',16);
        const headerRows=wrap(heading,86);
        for(const item of headerRows){
          ensure(35);
          rectangle(60,y-27,1180,y+11,'#F1F6F0');
          text(75,y,item,17,'#1C3A2F');y+=32;
        }
        if(sale.order_code)paragraph('Заказ: '+clean(sale.order_code,75),'#586A5E',17);
        if(Array.isArray(sale.items)&&sale.items.length){
          for(const item of sale.items){
            const itemTitle=clean(item.name,98)+(item.weight?' · '+clean(item.weight,28):'')+
              ' · '+item.qty+' шт. × '+money(item.price);
            paragraph('Товар: '+itemTitle,'#334B3C',18);
          }
        }else{
          paragraph('Товары: состав заказа не сохранён','#A33D32',17);
        }
        const rate=(Number(sale.commission_rate||0)*100).toLocaleString('ru-RU',{maximumFractionDigits:2})+'%';
        ensure(37);
        paragraph('Стоимость продажи: '+money(sale.sale_total)+' · Ставка ('+section.role_label+'): '+rate+
          ' · Вознаграждение: '+money(sale.commission_amount),'#1C3A2F',18);
        if(sale.refunded_amount)paragraph('Возврат: '+money(sale.refunded_amount)+' из '+money(sale.original_total)+'; комиссия с остатка.','#A33D32',17);
        y+=10;
      }
      for(const r of section.refund_orders||[])if(section.role==='manager'&&r.net<=0)paragraph('Полный возврат · '+r.order_code+' · '+money(r.refunded_amount)+' · комиссия 0 ₽.','#A33D32',17);
      for(const x of section.refund_adjustments||[])paragraph('Корректировка ранее выплаченной комиссии · '+x.order_code+(section.role==='manager'?' · возврат '+money(x.refunded_amount):'')+' · удержание '+money(x.amount),'#A33D32',18);
      if(section.refund_carried){
        paragraph('Перенос до следующей положительной выплаты: '+money(section.refund_carried)+'. Бонусы не удерживаются.','#A33D32',17);
        for(const x of section.refund_outstanding||[])paragraph('Заказ '+x.order_code+(section.role==='manager'?' · возврат '+money(x.refunded_amount):'')+' · ожидаемое удержание '+money(x.amount),'#A33D32',17);
      }
      for(const x of section.refund_review||[])paragraph('Проверка исторической ставки · '+x.order_code+' · возврат '+money(x.refunded_amount),'#A33D32',17);
      if(section.refund_adjustments?.length||section.refund_carried)line('Комиссия к перечислению',section.commission,'total');
      for(const bonus of section.bonuses){
        line((bonus.type==='manual_bonus'?'Бонус от компании · '+bonus.reason:bonus.type==='launch_bonus'?'Бонус за запуск':'Реферальный бонус')+' · '+bonus.point+(bonus.period_part==='prior'?' · долг прошлого периода':bonus.period_part==='undated'?' · без даты':''),bonus.amount);
      }
      if(section.held_orders)paragraph('Исторических возвратов без подтверждённой ставки: '+section.held_orders+'. Автоматическое удержание не выполняется.','#A33D32',17);
    }
    ensure(95);
    y+=18;
    line('ИТОГО к выплате · '+recipient.name,recipient.total,'total');
    paragraph('Сумма предварительная, до возможных налоговых удержаний. Возвраты учтены по остаточной сумме. Указанные средства ещё не перечислены.','#52695A',17);
  }
  footer();
  return pages.map(commands=>commands.join('\n'));
}

const {acquirePdfSlot}=require('./pdf-resource-gate');
async function renderPayoutBriefPdf(report,options={}){
  const slot=acquirePdfSlot('personal-payout');
  let dir;
  try{
    const {findFont,writePdfFromJpegsAsync}=require('./weekly-report-pdf');
    dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),'hvost-payout-brief-'));
    const pages=payoutBriefPdfPages(report,findFont(),options);
    let binary='convert';
    try{await run(binary,['-version'],{timeout:4000});}catch{binary='magick';await run(binary,['-version'],{timeout:4000});}
    const images=[];
    for(let i=0;i<pages.length;i++){
      slot.checkpoint();
      const source=path.join(dir,'page-'+i+'.mvg');
      const image=path.join(dir,'page-'+i+'.jpg');
      await fs.promises.writeFile(source,pages[i],{mode:0o600});
      await run(binary,['-limit','memory','32MiB','-limit','map','32MiB','-limit','disk','256MiB','-limit','thread','1',
        'mvg:'+source,'-background','white','-alpha','remove','-strip','-quality','91',image],
        {timeout:25000,maxBuffer:1048576});
      images.push(image);
      slot.checkpoint();
    }
    const output=path.join(dir,'statement.pdf');
    await writePdfFromJpegsAsync(images,output);
    slot.checkpoint();
    return await fs.promises.readFile(output);
  }finally{
    try{if(dir)await fs.promises.rm(dir,{recursive:true,force:true});}
    finally{slot.release();}
  }
}
module.exports={payoutBriefPdfPages,renderPayoutBriefPdf,wrap};
