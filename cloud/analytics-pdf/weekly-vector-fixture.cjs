'use strict';
// Entirely synthetic, not a copy of the user's database or reporting archive.
function weeklyFixture(){
  const costs={partnerCommission:300,managerCommission:0,ownerCommission:100,tax:90,acquiring:30,manualExpenses:80,totalCosts:600};
  const points=Array.from({length:12},(_,i)=>({name:'Тестовая точка '+(i+1),city:'Тестовый город',revenue:1500-i*100,orders_count:12-i,change_percent:i-3,out_count:i%2,low_count:2}));
  const products=Array.from({length:9},(_,i)=>({name:'Тестовый товар '+(i+1),weight:'50 г',units:20-i,revenue:1000-i*70,change_percent:i-2}));
  const perspectives=['Финансы','Клиенты и партнёры','Внутренние процессы','Команда и развитие'].map((name,i)=>({name,weight:25,score:75+i,kpis:[{status:'yellow',score:75,name:'Тестовый показатель',actual:75,target:100,unit:'%'}]}));
  const rows=Array.from({length:5},(_,i)=>({year:2027+i,new_points:10+i,target_points:20+i*10,launches_per_month:2,expansion_investment:200000,net_cash:100000}));
  const quarters=Array.from({length:20},(_,i)=>({period:(2027+Math.floor(i/4))+' Q'+(i%4+1),new_points:3,target_points:12+i*3,expansion_investment:60000,net_cash:20000,investor_tranche:i===0?40000:0}));
  return {
    period:{start_local:'2026-12-14',end_local:'2026-12-20'},generated_at:'2026-12-21T06:00:00.000Z',
    current:{revenue:1500,average_check:300,net_profit:900,margin_percent:60,unique_customers:4,payment_conversion:80,refunds:50,orders:{length:6},paidOrders:{length:5},costs},
    comparison:{revenue_change_percent:20,orders_change_percent:25,average_check_change_percent:0,customers_change_percent:null},
    daily:Array.from({length:7},(_,i)=>({date:'2026-12-'+(14+i),revenue:100+i*30,previous_revenue:70+i*25})),
    alerts:['Конверсия созданных заказов в оплату ниже 85%: 80%.','Тестовый риск без персональных данных.'],
    points,products,
    customers:{unique:4,new_customers:2,returning_customers:2,returning_share:50,repeat_within_week:1,bones_accrued:5,bones_spent:1},
    bsc:{overall_score:76,readiness:{title:'Развиваться текущим темпом',description:'Тестовая сводка для проверки семи страниц.'},perspectives,initiatives_summary:{open:2,overdue:0}},
    operations:{team:{active_points:10,new_partners:3,new_owners:1,new_managers:0},stock:{out_positions:3,low_positions:5,retail_value:10000,cost_value:5000},warehouse:{units:150,retail_value:15000},movements:{approved_week:4,pending:1},payouts:{partner:300,owner:100}},
    growth_plan:{
      facts:{active_30d:10},progress:{target_to_date:12,forecast_year_end:20,required_per_month:2},
      financial:{totals:{expansion_investment:1000000,external_funding:40000},rows},
      scenarios:[{name:'Базовый',target_2031:1000,external_funding:40000,net_cash:500000}],
      capacity:{active_managers:1,required_managers:2,manager_gap:-1,leads:{actual:4,required:6,coverage_percent:67}},
      alerts:[{title:'Темп сети ниже плана',detail:'Тестовое отклонение для проверки переноса строки.'}],
      quarterly:{first_funding:{period:'2027 Q1'},totals:{external_funding:40000},quarters},
      gates:{decision:'stop',title:'Приостановить ускорение',gates:[{status:'red',name:'Окупаемость запуска'},{status:'green',name:'Доля активных точек'}]},
    },
  };
}
module.exports={weeklyFixture};
