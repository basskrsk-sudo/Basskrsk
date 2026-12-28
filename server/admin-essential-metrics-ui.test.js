'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.join(__dirname,'..');
const read=file=>fs.readFileSync(path.join(root,file),'utf8');
const html=read('public/taiga-admin.html');
const nav=read('public/admin-navigation.js');
const server=read('server/server.js');

test('disconnected BSC and growth-plan API route modules are removed',()=>{
  for(const route of ['server/routes-bsc.js','server/routes-growth-plan.js']) {
    assert.equal(fs.existsSync(path.join(root,route)),false,route);
  }
  assert.equal(fs.existsSync(path.join(root,'server/bsc.js')),false);
  assert.equal(fs.existsSync(path.join(root,'server/growth-plan.js')),true);
  assert.match(read('server/routes-business-founders.js'),/buildGrowthPlanDashboard/);
});

test('retired BSC is absent from admin interface, navigation, and registered API',()=>{
  const forbidden=[
    /id="sec-bsc"/, /id="bsc-perspectives"/, /id="bsc-settings"/,
    /renderBscDashboard\s*\(/, /\/api\/bsc\//, /id="wr-kpi-bsc"/,
    /id="bsc-initiatives-tbody"/, /Индекс BSC/,
    /chartPie/, /chartBar/, /point-cards-dash/, /kpi-items/,
    /chart\.umd\.js/
  ];
  for(const pattern of forbidden)assert.doesNotMatch(html,pattern);
  assert.doesNotMatch(nav,/['"]bsc['"]|Стратегия и KPI|renderBscDashboard/);
  assert.doesNotMatch(server,/registerBscRoutes|routes-bsc/);
  assert.match(nav,/if \(!sections\.includes\(id\)\) id = 'dashboard'/);
  // Preserve the founder's interactive growth/financial views and comparison,
  // but do not calculate BSC or recreate its retired tables.
  assert.match(server,/registerBusinessFounderRoutes\(router\)/);
  assert.match(server,/registerWeeklyReportRoutes\(router\)/);
  assert.doesNotMatch(read('server/routes-business-founders.js'),/getCachedWeeklyBsc|bsc_initiatives/);
  assert.doesNotMatch(read('server/db.js'),/CREATE TABLE IF NOT EXISTS (?:bsc_|weekly_reports)/);
});
test('saving a salon page does not trigger heavy operations checks',()=>{
  const handler=html.split('async function saveSalonPageModal() {')[1]
    .split('function openPointModal() {')[0];
  assert.ok(handler,'salon editor must remain available');
  assert.doesNotMatch(handler,/loadOperationsCenter\s*\(/);
  assert.match(handler,/ops-summary/);
  assert.match(handler,/Требуется обновление/);
});

test('heavy operations check is opt-in on the admin dashboard',()=>{
  const dashboardLoader=nav.split("if (id === 'dashboard')")[1].split('\n')[0];
  assert.doesNotMatch(dashboardLoader,/loadOperationsCenter/);
  assert.match(dashboardLoader,/await loadAdminSalesSummary\(\)/);
  assert.doesNotMatch(dashboardLoader,/loadOrders|loadPointsInfo/);
  const pointsLoader=nav.split("if (id === 'points')")[1].split('\n')[0];
  assert.match(pointsLoader,/renderPointsManagement/);
  assert.doesNotMatch(pointsLoader,/loadOrders|loadAdminSalesSummary|renderPointsOverview/);
  const pointSalesLoader=nav.split("if (id === 'point-sales')")[1].split('\n')[0];
  assert.match(pointSalesLoader,/loadAdminSalesSummary\(\), loadPointsInfo\(\)/);
  assert.match(pointSalesLoader,/renderPointsOverview/);
  assert.doesNotMatch(pointSalesLoader,/loadOrders|renderPointsManagement/);
  assert.match(html,/id="ops-check-now" onclick="loadOperationsCenter\(\)"/);
  assert.match(html,/Проверка проблем запускается только по запросу/);
});

test('main dashboard has four and only four metrics and a revenue trend',()=>{
  const dashboard=html.split('<div id="sec-dashboard">')[1]
    .split('<div id="sec-tasks"')[0];
  assert.ok(dashboard);
  const names=['kpi-rev','kpi-ord','kpi-avg','kpi-active-points'];
  for(const id of names)assert.match(dashboard,new RegExp('id="'+id+'"'));
  assert.equal((dashboard.match(/class="kpi-card"/g)||[]).length,4);
  assert.match(dashboard,/Ключевые показатели/);
  assert.match(dashboard,/id="chartRev"/);
  assert.match(dashboard,/showSection\('finance'\)/);
  assert.match(html,/id="sec-economics"/);
  assert.match(html,/id="sec-report-center"/);
  assert.doesNotMatch(html,/id="sec-weekly-reports"/);
  assert.match(html,/id="sec-system-health"/);
  assert.match(html,/id="ops-grid"/);
  assert.match(html,/id="sec-payout-reports"/);
});
test('simple KPIs show correct revenue, orders, average and daily series',()=>{
  const start=html.indexOf('function renderDashboard() {');
  const end=html.indexOf('// ── ЗАКАЗЫ ─',start);
  assert.ok(start>=0&&end>start);
  const source=html.slice(start,end);
  assert.doesNotMatch(source,/orders\.filter\(/);
  assert.doesNotMatch(source,/forEach.*items/);
  const labels=new Map();
  const chart=[];
  const date=new Date();
  const day1=new Date(date.getTime()-120000).toISOString().slice(0,10);
  const day2=new Date(date.getTime()-3600000).toISOString().slice(0,10);
  const daily=day1===day2
    ? [{day:day1,revenue:390}]
    : [{day:day1,revenue:250},{day:day2,revenue:140}];
  const sandbox={
    Date, Map, Math, Number, Intl,
    periodDays:()=>7,
    adminSalesSummary:{revenue:390,orders_count:2,daily},
    drawLineChart:(id,x,y)=>{chart.push({id,x,y});},
    document:{getElementById:id=>{
      if(!labels.has(id))labels.set(id,{textContent:''});
      return labels.get(id);
    }}
  };
  vm.runInNewContext(source+';renderDashboard();',sandbox);
  assert.equal(labels.get('kpi-rev').textContent,'390 ₽');
  assert.equal(labels.get('kpi-ord').textContent,2);
  assert.equal(labels.get('kpi-avg').textContent,'195 ₽');
  assert.equal(chart.length,1);
  assert.equal(chart[0].id,'chartRev');
  assert.equal(chart[0].y.reduce((sum,value)=>sum+value,0),390);
});
test('script and eight navigation sections remain valid',()=>{
  const scripts=[...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(m=>m[1]).sort((a,b)=>b.length-a.length);
  assert.ok(scripts[0].length>100000);
  assert.doesNotThrow(()=>new vm.Script(scripts[0],{filename:'taiga-admin-inline.js'}));
  assert.doesNotThrow(()=>new vm.Script(nav,{filename:'admin-navigation.js'}));
  assert.equal((html.match(/class="nav-item(?: active)?"/g)||[]).length,8);
  for(const section of ['dashboard','points','products','orders','campaigns',
    'finance','tasks','system-health'])
    assert.match(html,new RegExp("showSection\\('"+section+"'\\)"));
});


test('direct point receipts replace the old warehouse in daily admin navigation, without removing reconciliation',()=>{
  const tabs=nav.slice(nav.indexOf('const contextTabs='),nav.indexOf('// Network navigation has'));
  assert.ok(tabs.length>0);
  const inventory=vm.runInNewContext(tabs+';JSON.stringify(contextTabs.inventory)');
  assert.deepEqual(JSON.parse(inventory).map(x=>x[0]),['products','stock','restock']);
  const quick=html.slice(html.indexOf('Быстрые действия'),html.indexOf('class="payout-schedule-card"'));
  assert.match(quick,/showSection\('restock'\)/);
  assert.doesNotMatch(quick,/showSection\('warehouse'\)/);
  const warehouse=html.split('id="sec-warehouse"')[1].split('id="sec-restock"')[0];
  const restock=html.split('id="sec-restock"')[1].split('id="restock-tbody"')[0];
  assert.match(restock,/showSection\('warehouse'\)/);
  assert.match(restock,/value="pending"/);
  assert.doesNotMatch(warehouse,/submitWarehouseReceipt\(|id="rc-variant"|Приход на старый склад · исключение/);
  assert.match(warehouse,/Центральный склад закрыт для новых поступлений/);
  assert.doesNotMatch(html,/function (?:populateReceiptForm|submitWarehouseReceipt)\(/);
  assert.doesNotMatch(nav,/populateReceiptForm\(/);
  assert.match(warehouse,/id="warehouse-tbody"/);
  assert.match(warehouse,/id="warehouse-decrease-modal"/);
  assert.match(nav,/if \(id === 'warehouse'\).*await renderWarehouse\(\)/);
  assert.match(nav,/if \(id === 'restock'\).*renderStockMovements\(\).*renderAdminCustomerRestock\(\)/);
  assert.doesNotMatch(html,/сначала оприходуйте его на склад города/);
  assert.match(html,/Центральный склад не требуется/);
});
