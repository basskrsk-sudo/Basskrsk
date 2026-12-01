'use strict';
// Same green/white style as the archived November 16 report, with all
// displayed figures derived from the requested month's read-only snapshot.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const {findFont,writePdfFromJpegsAsync}=require('./weekly-report-pdf');
const C={ink:'#163D34',green:'#075642',muted:'#61776C',pale:'#F0F6F1',mint:'#DDEFE5',
  white:'#FFFFFF',line:'#D9E6DB',gold:'#8C5D19'};
const money=new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const n=v=>money.format(Number(v)||0).replace(/[\u00a0\u202f]/g,' ');
const rub=v=>n(v)+' ₽';
const date=s=>s?s.slice(0,10).split('-').reverse().join('.'):'нет данных';
const percent=(value,base)=>base?((value-base)/base*100):null;
const change=(v,b)=>{const p=percent(v,b);return p===null?(v?'с нуля':'—'):(p>0?'+':'')+n(Math.round(p*10)/10)+'%';};
function esc(v){return String(v??'').replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/[\u0000-\u001f\u007f]/g,' ').replace(/%/g,'%%');}
function cut(v,max){const s=String(v??'');return s.length>max?s.slice(0,max-1)+'…':s;}
function wrap(v,max){
  const words=String(v??'').replace(/\s+/g,' ').trim().split(' '),rows=[];
  let line='';
  for(let word of words){
    if(line&&line.length+word.length+1>max){rows.push(line);line='';}
    while(word.length>max){rows.push(word.slice(0,max));word=word.slice(max);}
    if(word)line+=(line?' ':'')+word;
  }
  if(line)rows.push(line);return rows;
}
function buildMonthPages(report,font){
  const r=report,p=r.period,a=r.current,b=r.previous;
  const pages=[];
  const period=date(p.start_local)+' — '+date(p.end_local);
  function page(title,subtitle){
    const commands=['push graphic-context','viewbox 0 0 1240 1754',"fill '#FFFFFF' rectangle 0,0 1240,1754"];
    const rect=(x,y,w,h,fill)=>commands.push("fill '"+fill+"' rectangle "+x+','+y+' '+(x+w)+','+(y+h));
    const text=(x,y,v,size=25,fill=C.ink)=>commands.push("font '"+esc(font)+"' font-size "+size+" fill '"+fill+"' text "+x+','+y+" '"+esc(v)+"'");
    const lines=(x,y,v,{size=25,max=78,leading=36,fill=C.ink}={})=>{
      const rows=wrap(v,max);rows.forEach((s,i)=>text(x,y+i*leading,s,size,fill));
      return y+rows.length*leading;
    };
    const bar=(x,y,width,value,max)=>{rect(x,y,width,15,C.pale);if(value>0&&max>0)rect(x,y,Math.max(2,Math.round(width*Math.min(1,value/max))),15,C.green);};
    const card=(x,y,w,label,value,note='')=>{
      rect(x,y,w,150,C.pale);text(x+20,y+35,label,21,C.muted);
      text(x+20,y+91,cut(value,22),String(value).length>16?29:38,C.green);
      if(note)text(x+20,y+126,cut(note,39),19,C.muted);
    };
    const table=(y,widths,headers,rows,{rowH=54,size=22}={})=>{
      const x=70,w=widths.reduce((s,v)=>s+v,0);rect(x,y,w,rowH,C.ink);
      let offset=x;headers.forEach((h,i)=>{text(offset+12,y+rowH*.64,h,19,C.white);offset+=widths[i];});
      rows.forEach((row,i)=>{
        const top=y+(i+1)*rowH;rect(x,top,w,rowH,i%2?C.white:C.pale);
        let at=x;row.forEach((cell,j)=>{
          const max=Math.floor((widths[j]-22)/(size*.65));
          text(at+12,top+rowH*.64,cut(cell,max),size);at+=widths[j];
        });
      });
      return y+rowH*(rows.length+1);
    };
    rect(0,0,1240,146,C.ink);
    text(70,58,'ХвостМаркет',43,C.white);text(70,107,title,28,C.white);
    text(70,197,subtitle,28,C.green);text(70,235,period+' · Красноярск (UTC+7)',21,C.muted);
    rect(70,1640,1100,2,C.line);
    text(70,1682,'ВНУТРЕННИЙ ОТЧЁТ · '+p.key+' · СФОРМИРОВАН '+date(r.generated_at)+' UTC',18,C.muted);
    pages.push({commands,text});
    return {rect,text,lines,bar,card,table};
  }
  {
    const q=page('Отчёт собственникам · итоги месяца',p.label);
    q.card(70,285,535,'ВЫРУЧКА ПОСЛЕ ВОЗВРАТОВ',rub(a.revenue),change(a.revenue,b.revenue)+' к прошлому месяцу');
    q.card(625,285,545,'ОПЛАЧЕННЫЕ ЗАКАЗЫ',n(a.sales),change(a.sales,b.sales)+' к прошлому месяцу');
    q.card(70,455,535,'СРЕДНИЙ ЧЕК',rub(a.average_check),change(a.average_check,b.average_check)+' к прошлому месяцу');
    q.card(625,455,545,'ТОЧЕК С ПРОДАЖАМИ',n(r.network.selling),'Новых карточек: '+n(r.network.new_points));
    q.text(70,681,'Сравнение: '+p.previous.label,31);
    q.table(715,[445,225,225,205],['ПОКАЗАТЕЛЬ','ПРОШЛЫЙ','ТЕКУЩИЙ','ДИНАМИКА'],[
      ['Выручка',rub(b.revenue),rub(a.revenue),change(a.revenue,b.revenue)],
      ['Заказы',n(b.sales),n(a.sales),change(a.sales,b.sales)],
      ['Средний чек',rub(b.average_check),rub(a.average_check),change(a.average_check,b.average_check)],
      ['Внесённые траты',rub(r.previous_expense_total),rub(r.expense_total),change(r.expense_total,r.previous_expense_total)]
    ],{rowH:60,size:23});
    q.text(70,1075,'Ключевые сигналы',31);
    let y=1125;
    for(const s of [
      'Две лидирующие точки: '+n(r.network.top_two_share)+'% выручки сети.',
      'Самозаказы грумеров включены: '+n(a.self_orders)+' заказов на '+rub(a.self_revenue)+'.',
      'Активных на дату отчёта, но без продаж за месяц: '+n(r.network.zero_sales_active_now)+'.',
      'Максимальный чек после возвратов: '+rub(r.max_check)+'.'
    ])y=q.lines(80,y,'• '+s,{max:76,size:26,leading:39})+20;
    q.rect(70,1460,1100,130,C.mint);
    q.lines(90,1503,'Период закрыт по календарю. Продажи определяются по дате создания оплаченного заказа; учтены возвраты, известные на дату формирования.',{size:23,max:83,leading:32});
  }
  // All registered points relevant to the month, not only winners. Additional
  // pages keep long networks readable instead of silently truncating them.
  const chunks=[];
  for(let i=0;i<r.points.length;i+=15)chunks.push(r.points.slice(i,i+15));
  if(!chunks.length)chunks.push([]);
  chunks.forEach((chunk,index)=>{
    const q=page('Сеть минимаркетов','Все точки · '+(index+1)+' из '+chunks.length);
    q.text(70,287,'Известных дат регистрации к концу месяца: '+n(r.network.registered_known),26);
    q.text(70,328,'Новых: '+n(r.network.new_points)+'   ·   Дата неизвестна: '+n(r.network.unknown_dates),23,C.muted);
    q.text(70,370,'На дату отчёта: активных '+n(r.network.active_now)+', с товаром '+n(r.network.stocked_now)+'. Остатки текущие.',22,C.muted);
    const rows=chunk.map(t=>[cut(t.name+(t.active?'':' (выкл.)'),32),t.created_date?date(t.created_date):'—',
      n(t.sales),rub(t.revenue),change(t.revenue,t.previous_revenue),n(t.sku)]);
    if(index===chunks.length-1)rows.push(['Прочие / вне реестра','—',n(r.other.sales),rub(r.other.revenue),change(r.other.revenue,r.other.previous_revenue),'—']);
    const end=q.table(407,[385,170,105,185,155,100],['ТОЧКА','РЕГИСТР.','ЗАКАЗЫ','ВЫРУЧКА','К ПРОШЛ.','SKU'],rows,{rowH:56,size:21});
    if(index===chunks.length-1){
      q.text(70,end+58,'Итого: '+n(a.sales)+' заказов · '+rub(a.revenue),29,C.green);
      q.lines(70,end+100,'Дата карточки не является подтверждением фактической установки стойки. SKU — число активных товарных вариантов с положительным остатком.',{size:22,max:86,leading:31,fill:C.muted});
    }
  });
  {
    const q=page('Динамика продаж','Месяцы и распределение по дням');
    q.text(70,294,'Последние завершённые месяцы',31);
    const max=Math.max(1,...r.trend.map(t=>t.revenue));
    r.trend.forEach((t,i)=>{
      const y=345+i*99;q.text(70,y+24,t.label,24);q.bar(375,y+10,530,t.revenue,max);
      q.text(925,y+24,rub(t.revenue),24,C.green);
      q.text(375,y+55,n(t.sales)+' заказов · средний чек '+rub(t.average_check),20,C.muted);
    });
    q.text(70,703,'Выручка по дням месяца',31);
    const peak=Math.max(1,...r.daily.map(d=>d.revenue)),w=1080/r.daily.length;
    q.rect(70,1050,1100,2,C.line);
    r.daily.forEach((d,i)=>{
      const h=Math.round(285*d.revenue/peak),x=76+i*w;
      if(h)q.rect(x,1050-h,Math.max(3,w-7),h,C.green);
      if(i%5===0||i===r.daily.length-1)q.text(x,1083,d.day.slice(8),17,C.muted);
    });
    q.text(70,753,'Максимум за день: '+rub(Math.max(0,...r.daily.map(d=>d.revenue))),22,C.muted);
    q.card(70,1150,535,'ДНЕЙ С ПРОДАЖАМИ',n(r.daily.filter(d=>d.sales>0).length)+' из '+p.days);
    q.card(625,1150,545,'САМЫЙ КРУПНЫЙ ЧЕК',rub(r.max_check));
    q.lines(70,1380,'Распределение по дням отражает оплаченные заказы с положительной суммой после возвратов. Изменения статусов после конца месяца могут уточнять прошлые результаты.',{size:24,max:80,leading:35});
  }
  {
    const q=page('Клиенты и ассортимент','Повторные покупки и товары-лидеры');
    q.card(70,285,535,'УНИКАЛЬНЫЕ НОМЕРА',n(r.customers.unique),'Заказов с номером: '+n(r.customers.with_phone));
    q.card(625,285,545,'ПОВТОРНЫЕ В ТОМ ЖЕ МЕСЯЦЕ',n(r.customers.repeat),'Через 7+ дней: '+n(r.customers.repeat_7d));
    q.lines(70,490,'Телефоны приведены к 10 цифрам; сами номера в PDF не включаются. Один грумер может оформлять покупки нескольких клиентов, поэтому это не точное число людей.',{size:24,max:80,leading:35});
    q.text(70,650,'Топ товаров по количеству',32);
    q.table(688,[650,280,170],['ТОВАР','ФАСОВКА','ШТ.'],r.products.map(t=>[t.name,t.weight,n(t.units)]),{rowH:62,size:24});
    q.lines(70,1320,'Количество — исходные позиции в заказах с положительной выручкой после возвратов. При частичном денежном возврате фактическое количество возвращённых единиц может быть неизвестно.',{size:23,max:80,leading:34,fill:C.muted});
  }
  {
    const q=page('Финансы','Внесённые расходы и оборот');
    q.card(70,285,535,'ВЫРУЧКА ПОСЛЕ ВОЗВРАТОВ',rub(a.revenue));
    q.card(625,285,545,'ВОЗВРАТЫ ПО ЗАКАЗАМ МЕСЯЦА',rub(a.refunds));
    q.card(70,455,535,'ВНЕСЁННЫЕ ТРАТЫ',rub(r.expense_total));
    q.card(625,455,545,'ВЫРУЧКА МИНУС ТРАТЫ',rub(a.revenue-r.expense_total),'Не является чистой прибылью');
    q.text(70,680,'Структура внесённых расходов',31);
    const top=r.expenses.slice(0,10);
    if(r.expenses.length>10)top.push({category:'Прочие категории',amount:r.expenses.slice(10).reduce((s,t)=>s+Number(t.amount),0)});
    q.table(720,[800,300],['КАТЕГОРИЯ','СУММА'],top.map(t=>[t.category,rub(t.amount)]),{rowH:54,size:23});
    q.rect(70,1420,1100,176,C.pale);
    q.lines(90,1462,'Траты относятся к месяцу по дате расхода. Закупки запасов не равны себестоимости проданных товаров. Разница не учитывает все обязательства, налоги и комиссии, поэтому не является чистой прибылью или остатком денег.',{size:23,max:80,leading:32});
  }
  {
    const q=page('Сценарии и решения','Прогноз на следующие 30 дней');
    const f=r.forecast,base=f.per_point_30d;
    q.card(70,285,535,'ТОЧЕК В БАЗЕ ПРОГНОЗА',n(f.base_count));
    q.card(625,285,545,'ОБОРОТ НА ТОЧКУ / 30 ДНЕЙ',base===null?'нет данных':rub(base));
    q.lines(70,490,'База: '+rub(f.base_revenue)+' выручки за '+p.days+' дней по точкам с известной датой регистрации. Все такие точки, включая не продававшие, входят в знаменатель.',{size:24,max:80,leading:36});
    const rows=[['Осторожный',.5],['Базовый',1],['Рост',1.5]].map(([label,factor])=>[label,...[f.base_count,30,100].map(count=>base===null?'—':rub(Math.round(count*base*factor)))]);
    q.text(70,690,'Сценарный оборот сети',31);
    q.table(730,[380,240,240,240],['СЦЕНАРИЙ','ТЕКУЩАЯ БАЗА','30 ТОЧЕК','100 ТОЧЕК'],rows,{rowH:65,size:24});
    q.lines(70,1045,'Сценарии используют 50%, 100% и 150% фактического оборота на зарегистрированную точку за 30 дней. Это иллюстрация, а не гарантированный прогноз. Не учитываются разный возраст точек, сезонность и будущие затраты.',{size:23,max:84,leading:35});
    q.text(70,1250,'Приоритеты следующего месяца',30);
    let y=1298;
    for(const s of [
      'Разобрать '+n(r.network.zero_sales_active_now)+' активных точек без продаж; проверить выкладку и QR.',
      'Сравнить ассортимент лидеров и отстающих точек, отслеживать повторные покупки.',
      'Проверить полноту себестоимости и расходов до оценки окупаемости новых стоек.'
    ])y=q.lines(80,y,'• '+s,{size:23,max:82,leading:32})+14;
  }
  return pages.map((p,i)=>{
    p.text(1060,1682,(i+1)+' / '+pages.length,20,C.green);
    return p.commands.concat('pop graphic-context').join('\n');
  });
}
async function renderMonthPdf(report,outputPath,{checkpoint=()=>{}}={}){
  const directory=await fs.promises.mkdtemp(path.join(os.tmpdir(),'hm-owner-month-render-'));
  try{
    let binary='convert';
    try{await run(binary,['-version'],{timeout:3000});}catch(_){binary='magick';await run(binary,['-version'],{timeout:3000});}
    const pages=buildMonthPages(report,findFont()),images=[];
    const deadline=Date.now()+180000;
    for(let i=0;i<pages.length;i++){
      checkpoint();
      const remaining=deadline-Date.now();
      if(remaining<1000)throw Object.assign(new Error('Превышено время формирования PDF. Повторите позднее.'),{publicMessage:true});
      const input=path.join(directory,'p'+i+'.mvg'),output=path.join(directory,'p'+i+'.jpg');
      await fs.promises.writeFile(input,pages[i],{mode:0o600});
      await run(binary,['-limit','memory','24MiB','-limit','map','24MiB','mvg:'+input,
        '-background','white','-alpha','remove','-colorspace','sRGB','-type','TrueColor','-strip','-quality','88',output],
        {timeout:Math.min(30000,remaining),maxBuffer:1048576,env:{...process.env,MAGICK_THREAD_LIMIT:'1',
          MAGICK_MEMORY_LIMIT:'24MiB',MAGICK_MAP_LIMIT:'24MiB',MAGICK_DISK_LIMIT:'512MiB'}});
      images.push(output);
      await fs.promises.unlink(input);
    }
    checkpoint();
    await writePdfFromJpegsAsync(images,outputPath);
  }finally{await fs.promises.rm(directory,{recursive:true,force:true});}
}
module.exports={buildMonthPages,renderMonthPdf};
