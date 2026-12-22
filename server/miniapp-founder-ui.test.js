'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');

const client=fs.readFileSync(path.join(__dirname,'../public/miniapp-founder.js'),'utf8');
const setup=fs.readFileSync(path.join(__dirname,'../public/miniapp-founder-admin.js'),'utf8');
const html=fs.readFileSync(path.join(__dirname,'../public/miniapp.html'),'utf8');
function loadFounder(){
 const window={};
 vm.runInNewContext(client,{window}, {timeout:2000});
 return window.HvostBusinessFounder;
}
test('business founder dashboard contains financial growth, plan, risks, personal tasks and share',()=>{
 const view=loadFounder(),data={
  founder:{full_name:'Лакомых Алексей',share_percent:45,responsibility:'Финансы и продажи'},
  updated_at:'2026-11-01T10:00:00Z',
  sales:{revenue:6370,orders:20,avg_check:319,revenue_change_percent:15,
   orders_change_percent:20,previous:{revenue:5539,orders:17},
   last_six_months:[{month:'2026-10',revenue:6370}]},
  finance:{estimated_result:-1200,manual_expenses:5000,partner_commission_est:300,
   manager_commission_est:100,salon_owner_commission_est:70,tax_est:400,
   acquiring_est:130,expenses_by_category:[{name:'Закуп товара',amount:5000}],
   disclaimer:'Оценка, не прибыль'},
  network:{active_points:7,sold_points_period:4,silent_points_count:12,
   top_points:[{name:'БаркЛай',revenue:2500,orders:7}],
   silent_points:[{name:'Точка без продаж',revenue:0,orders:0}]},
  strategy:{goal_2031:1000,current_active_30d:4,plan_year:2027,
   year_target:20,forecast_year_end:8,required_launches_per_month:2,current_launches_per_month:1,
   scale_decision:'caution',scale_gates:[],note:'Модель, не факт'},
  capital:{my_planned_share:450000,personal_expenses_recorded:100000,
   by_investor:[{name:'Лакомых Алексей',amount:100000,entries:5}],
   note:'Расходы не равны капиталу'},
  operations:{summary:{critical:1,warning:2},issues:[{
   severity:'critical',title:'Нет товара',count:1,summary:'В одной точке'}]},
  tasks:{my_active:3,my_overdue:1,items:[{title:'Договор',status:'new',due_date:'2026-11-05'}],initiatives:[]},
 };
 const page=view.render(data);
 assert.match(page, /<small>Без продаж<\/small><strong>12<\/strong>/);
 for(const text of ['Лакомых Алексей','45%','КАБИНЕТ СОБСТВЕННИКА',
  'Выручка','Средний чек','Расчётный результат','Точка без продаж',
  'Стратегия: 1000 точек','Капитал и доли','Мои поручения','Расходы',
  'Оценка, не прибыль','100 000 ₽','1 000']){
  assert.ok(page.replace(/\u00a0/g, ' ').includes(text),text+' should render');
 }
 assert.ok(page.replace(/\u00a0/g, ' ').includes('-1 200 ₽'));
 assert.ok(!page.includes('password_hash'));
 assert.equal(view.getPeriod(),'30d');
 view.setPeriod('month');
 assert.equal(view.getPeriod(),'month');
 assert.match(view.render(data),/founder-period active/);
});
test('founder admin activation UI never prints passwords, raw phone or credentials',()=>{
 const root={addEventListener(){},querySelectorAll(){return []}};
 const fakeWindow={};
 vm.runInNewContext(setup,{window:fakeWindow,document:{getElementById:id=>id==='workPage'?root:null}});
 const view=fakeWindow.HvostBusinessFounderAdmin;
 assert.ok(view);
 const html=view.render({founders:[
  {id:1,full_name:'Лакомых Алексей',share_percent:45,phone_masked:'+7 (***) ***-**-33',
   password_hash:'SHOULD_NOT_BE_VISIBLE',login:'aleksey',active:true,configured:true},
 ]});
 assert.match(html,/Лакомых Алексей/);
 assert.match(html,/businessFounderSetupForm/);
 assert.match(html,/founderSetupPassword/);
 assert.doesNotMatch(html,/SHOULD_NOT_BE_VISIBLE/);
 assert.doesNotMatch(html,/79135554433/);
});
test('Telegram loads founder modules before the restored staff dashboard',()=>{
 const work=html.indexOf('src="/telegram-20261127/miniapp-work.js');
 assert.ok(work>0);
 for(const module of ['miniapp-founder.js','miniapp-founder-admin.js']){
   const i=html.indexOf('src="/'+module+'"');
   assert.ok(i>0&&i<work);
 }
 assert.doesNotMatch(html,/data-hm-lazy=/);
});

test('founder Mini App shows verified personal expenses with private document action',()=>{
 const fakeWindow={HvostExpenseEvidence:{fileRows(docs){
   return '<button data-expense-file-action="download">'+docs.map(x=>x.filename).join('')+'</button>';
 }}};
 vm.runInNewContext(client,{window:fakeWindow,document:{getElementById(){return null;}}});
 const sample={
  founder:{id:1,full_name:'Лакомых Алексей',share_percent:45},
  sales:{revenue:0,orders:0,avg_check:0,previous:{},last_six_months:[]},
  finance:{manual_expenses:0},
  network:{top_points:[],silent_points:[]},
  strategy:{scale_gates:[],goal_2031:1000,plan_year:2027},
  capital:{personal_expenses:[{id:11,expense_date:'2026-11-04',category:'Изготовление стойки',
    amount:5000,documents:[{id:19,filename:'receipt.pdf'}]}]},
  tasks:{items:[],initiatives:[]},
 };
 const html=fakeWindow.HvostBusinessFounder.render(sample,'server-signed-founder-token');
 assert.match(html,/Мои траты и подтверждающие документы/);
 assert.match(html,/Изготовление стойки/);
 assert.match(html,/data-founder-expense-upload="11"/);
 assert.match(html,/receipt\.pdf/);
 assert.doesNotMatch(html,/server-signed-founder-token/);
 assert.doesNotMatch(html,/Личные траты другого инвестора/);
});

test('founder economics shows lazy receipt controls and no customer contacts in its HTML',()=>{
 const view=loadFounder();
 const sample={
  founder:{full_name:'Тест собственника',share_percent:45},
  sales:{revenue:360,orders:1,avg_check:360,previous:{},last_six_months:[]},
  point_economics:{
    points:[{point_id:'sir-barsik',point_name:'Sir Barsik',
      type:'none',label:'Без стойки',cost:0,
      initial_goods_recorded:true,initial_goods_total_estimate:6365,
      inventory_qty:10,inventory_valuation:5845,
      period_revenue:360,period_tax_est:25.2,founder_profit_est:18.08}],
    summary:{total_points:1,period_revenue:360,founder_profit_est:18.08},
  },
  finance:{estimated_result:18},network:{},strategy:{},capital:{},tasks:{},
 };
 const html=view.render(sample,'should-not-appear-in-html');
 assert.match(html,/data-founder-point-orders-open="sir-barsik"/);
 assert.match(html,/Чеки и прибыль по продажам/);
 assert.match(html,/founderPointOrderDetails/);
 assert.match(html,/data-founder-order-more/);
 assert.match(html,/data-founder-order-close/);
 assert.doesNotMatch(html,/should-not-appear-in-html/);
 assert.doesNotMatch(html,/79998887777/);
});


test('ordinary founder overview has no fake zero strategy or automatic network call; strategy loads on click and can retry',async()=>{
 const listeners={},status={textContent:''},panel={isConnected:true,innerHTML:'',
   querySelector(selector){return selector==='[data-founder-strategy-status]'?status:null;}};
 const root={addEventListener(name,fn){listeners[name]=fn;},
   querySelector(selector){return selector==='#founderStrategyPanel'?panel:null;}};
 const window={};let requests=0;let shouldFail=true;
 vm.runInNewContext(client,{window,document:{getElementById:id=>id==='workPage'?root:null},
   fetch:async(url,options)=>{
     requests++;
     assert.equal(url,'/api/business-founder/strategy');
     assert.equal(options.headers.Authorization,'Bearer founder-private-token');
     assert.equal(options.cache,'no-store');
     if(shouldFail)return {ok:false,status:503,json:async()=>({error:'Недоступно'})};
     return {ok:true,json:async()=>({
       strategy:{goal_2031:1000,current_active_30d:7,plan_year:2027,year_target:20,
         forecast_year_end:18,required_launches_per_month:2,current_launches_per_month:1,scale_gates:[]},
       bsc:{overall_score:72,perspectives:[]},
     })};
   }});
 const html=window.HvostBusinessFounder.render({
   founder:{full_name:'Собственник',share_percent:45},
   sales:{revenue:10,orders:1,avg_check:10,previous:{},last_six_months:[]},
   network:{active_points:7},strategy:null,bsc:null
 },'founder-private-token');
 assert.match(html,/data-founder-strategy-load/);
 assert.doesNotMatch(html,/Общий индекс BSC|Прогноз на конец года|founder-private-token/);
 assert.equal(requests,0);
 const button={disabled:false};
 const event={target:{closest:selector=>selector==='[data-founder-strategy-load]'?button:null},preventDefault(){}};
 await listeners.click(event);
 assert.match(status.textContent,/Недоступно/);
 assert.equal(button.disabled,false);
 shouldFail=false;
 await listeners.click(event);
 assert.equal(requests,2);
 assert.match(panel.innerHTML,/Прогноз на конец года/);
 assert.doesNotMatch(panel.innerHTML,/Общий индекс BSC/);
 assert.doesNotMatch(panel.innerHTML,/72\/100/);
 assert.doesNotMatch(panel.innerHTML,/founder-private-token/);
});


test('shared founder mobile view shows every point against the monthly operating target without a new request',()=>{
  const view=loadFounder();
  const data={
    founder:{full_name:'Тест',share_percent:45},
    sales:{revenue:4499.99,orders:3,avg_check:1500,previous:{},last_six_months:[]},
    network:{support_coverage:{period:'30d',threshold_rub:2000,date_from:'2026-11-19',date_to:'2026-12-19',
      points:[
        {id:'zero',name:'Новая <точка>',revenue:0,covered:false,missing_rub:2000},
        {id:'under',name:'Почти норматив',revenue:1999.99,covered:false,missing_rub:0.01},
        {id:'exact',name:'Ровно порог',revenue:2000,covered:true,missing_rub:0},
        {id:'above',name:'Лидер',revenue:2500,covered:true,missing_rub:0},
      ]}},
  };
  const page=view.render(data,'private-founder-session').replace(/[\u00a0\u202f]/g,' ');
  for(const label of ['Окупаемость сопровождения точек','Окупают по нормативу','Ниже норматива',
    'Последние 30 дней','Новая &lt;точка&gt;','До норматива 0,01 ₽',
    'Ровно порог','Лидер','Норматив достигнут','Оплаченная выручка за вычетом возвратов']){
    assert.ok(page.includes(label),label);
  }
  assert.ok(page.indexOf('Новая &lt;точка&gt;')<page.indexOf('Ровно порог'));
  assert.doesNotMatch(page,/private-founder-session|Новая <точка>/);
  view.setPeriod('month');
  data.network.support_coverage.period='month';
  assert.match(view.render(data),/Текущий месяц ещё может быть не завершён/);
  view.setPeriod('year');
  data.network.support_coverage=null;
  assert.match(view.render(data),/Норматив 2 000 ₽ применяется к месяцу, а не к году/);
  assert.match(view.render(data),/data-founder-period="month">Этот месяц →/);
  const maxHtml=fs.readFileSync(path.join(__dirname,'../public/max-miniapp.html'),'utf8');
  assert.match(maxHtml,/data-hm-lazy="founder" data-src="\/miniapp-founder\.js"/);
  assert.match(html,/src="\/miniapp-founder\.js"/);
});
