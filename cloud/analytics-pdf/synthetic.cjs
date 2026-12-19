'use strict';
// Entirely fictional metrics; no production database, identities or contacts.
function syntheticReport(){
  const m=(sales,revenue,refunds=0)=>({sales,revenue,refunds,average_check:sales?Math.round(revenue/sales):0,self_orders:0,self_revenue:0});
  const current=m(18,9000,500),previous=m(12,6000);
  return {
    period:{key:'2026-11',label:'Ноябрь 2026',start_local:'2026-11-01',end_local:'2026-11-30',days:30,previous:{label:'Октябрь 2026'}},
    generated_at:'2026-12-01T11:00:00Z',current,previous,
    network:{selling:2,new_points:1,top_two_share:100,zero_sales_active_now:1,registered_known:3,unknown_dates:0,active_now:3,stocked_now:2},
    points:[
      {name:'Тестовая точка А',active:true,created_date:'2026-10-01',sales:12,revenue:6000,previous_revenue:4000,sku:5},
      {name:'Тестовая точка Б',active:true,created_date:'2026-11-01',sales:6,revenue:3000,previous_revenue:2000,sku:4},
      {name:'Тестовая точка В',active:true,created_date:'2026-10-01',sales:0,revenue:0,previous_revenue:0,sku:0}
    ],other:{sales:0,revenue:0,previous_revenue:0},
    trend:[{label:'Сентябрь 2026',...m(6,3000)},{label:'Октябрь 2026',...previous},{label:'Ноябрь 2026',...current}],
    daily:Array.from({length:30},(_,i)=>({day:'2026-11-'+String(i+1).padStart(2,'0'),...m(i<18?1:0,i<18?500:0)})),
    customers:{unique:14,with_phone:18,repeat:4,repeat_7d:2},
    products:[{name:'Лёгкое говяжье',weight:'50 г',units:15},{name:'Сердце говяжье',weight:'50 г',units:9}],
    expenses:[{category:'Тестовая закупка',amount:2500},{category:'Тестовое оборудование',amount:1000}],
    expense_total:3500,previous_expense_total:3000,max_check:500,
    forecast:{base_count:3,base_revenue:9000,per_point_30d:3000}
  };
}
module.exports={syntheticReport};
