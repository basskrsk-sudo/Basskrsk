'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-admin-workspaces-'));
const db=require('./db');
const {signToken}=require('./auth');
const {registerAdminPointWorkspaceRoutes,readPointWorkspace}
  =require('./routes-admin-point-workspace');
const {registerAdminReportCenterRoutes,reportParams,SUPPORTED}
  =require('./routes-admin-report-center');

const id=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,role,active,telegram_chat_id) VALUES(?,?,?,?,?)'
).run('workspace-admin','hash','super',1,'8866001').lastInsertRowid);
const inactive=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,role,active) VALUES(?,?,?,?)'
).run('workspace-disabled','hash','admin',0).lastInsertRowid);
const regular=Number(db.prepare(
  'INSERT INTO admins(login,password_hash,role,active,telegram_chat_id) VALUES(?,?,?,?,?)'
).run('workspace-regular','hash','admin',1,'8866002').lastInsertRowid);
const superToken=signToken({role:'admin',id,adminRole:'super'});
const normalToken=signToken({role:'admin',id:regular,adminRole:'admin'});
const inactiveToken=signToken({role:'admin',id:inactive,adminRole:'admin'});

const managerId=Number(db.prepare(
  'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone) VALUES(?,?,?,?,?)'
).run('RPT-MGR-01','report-manager','hash','Менеджер отдела','79009990001').lastInsertRowid);
db.prepare(
  'INSERT INTO points(id,name,addr,icon,city_id,manager_id,first_purchase_promo_code,active) VALUES(?,?,?,?,?,?,?,?)'
).run('workspace-point','Тестовая точка','ул. Проектная, 1','🐾','krsk',managerId,'PT-PROMO',1);
db.prepare(
  'INSERT INTO points(id,name,addr,icon,active) VALUES(?,?,?,?,?)'
).run('inactive-workspace','Скрытая точка','ул. Проектная, 2','🐾',0);
db.prepare(
  'INSERT INTO salon_owners(login,password_hash,full_name,phone,point_id) VALUES(?,?,?,?,?)'
).run('workspace-owner','hash','Владелец точки','79009990002','workspace-point');
db.prepare(
  'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,first_purchase_promo_code) VALUES(?,?,?,?,?,?,?,?)'
).run('WS-TEST-01','ws-partner','hash','Грумер точки','79009990003','Тестовая точка','workspace-point','GR-PROMO');

const handlers={get:new Map(),post:new Map()};
const router={
  get:(name,fn)=>handlers.get.set(name,fn),
  post:(name,fn)=>handlers.post.set(name,fn),
};
registerAdminPointWorkspaceRoutes(router);
registerAdminReportCenterRoutes(router);
async function invoke(method,url,{token='',body={},query={},params={}}={}){
  const handler=handlers[method].get(url);
  assert.equal(typeof handler,'function','Unknown route '+url);
  const req={headers:{authorization:token?'Bearer '+token:''}};
  const res={
    status:0,payload:null,
    writeHead(code){this.status=code;},
    end(text){this.payload=text?JSON.parse(text):null;},
  };
  await handler(req,res,{body,query,params});
  return res;
}

test('point workspace returns real staff only for active point and authenticated admin',async()=>{
  const denied=await invoke('get','/api/admin/points/:id/workspace',
    {params:{id:'workspace-point'}});
  assert.equal(denied.status,401);
  const disabled=await invoke('get','/api/admin/points/:id/workspace',
    {token:inactiveToken,params:{id:'workspace-point'}});
  assert.equal(disabled.status,401);
  const ok=await invoke('get','/api/admin/points/:id/workspace',
    {token:normalToken,params:{id:'workspace-point'}});
  assert.equal(ok.status,200);
  assert.equal(ok.payload.point.first_purchase_promo_code,'PT-PROMO');
  assert.equal(ok.payload.manager.full_name,'Менеджер отдела');
  assert.deepEqual(ok.payload.owners.map(x=>x.full_name),['Владелец точки']);
  assert.deepEqual(ok.payload.groomers.map(x=>x.full_name),['Грумер точки']);
  const text=JSON.stringify(ok.payload);
  assert.equal(text.includes('password_hash'),false);
  assert.equal(text.includes('79009990003'),false);
  assert.equal(readPointWorkspace('inactive-workspace'),null);
  const missing=await invoke('get','/api/admin/points/:id/workspace',
    {token:superToken,params:{id:'inactive-workspace'}});
  assert.equal(missing.status,404);
});

test('report center validates only supported filters, never runs report without approval',()=>{
  assert.equal(SUPPORTED.has('gdweek'),false);
  assert.equal(SUPPORTED.has('business'),true);
  assert.equal(SUPPORTED.has('qrweek'),false);
  assert.equal(SUPPORTED.has('arbitrary-backup'),false);
  assert.deepEqual(reportParams('business',{year:2026,start:'2025-11-01'}),{year:2026});
  assert.equal(SUPPORTED.has('stock'),false);
  assert.deepEqual(reportParams('nogroomer',{days:30}),{days:30});
  assert.throws(()=>reportParams('business',{year:2020}),/год/);
  assert.throws(()=>reportParams('nogroomer',{days:366}),/Период/);
});

test('generated reports require an authorized, Telegram-linked admin',async()=>{
  const approvals=require('./report-approvals');
  const orig=approvals.requestReport;
  const requests=[];
  approvals.requestReport=async(chat,type,params)=>{
    requests.push({chat,type,params});
    return {ok:true,message:'Ожидаем подтверждение в Telegram'};
  };
  try{
    const noAuth=await invoke('post','/api/admin/report-center/request',
      {body:{type:'gdweek'}});
    assert.equal(noAuth.status,401);
    const noAccess=await invoke('post','/api/admin/report-center/request',
      {token:inactiveToken,body:{type:'gdweek'}});
    assert.equal(noAccess.status,401);
    const forbidden=await invoke('post','/api/admin/report-center/request',
      {token:normalToken,body:{type:'qrweek'}});
    assert.equal(forbidden.status,400);
    const unknown=await invoke('post','/api/admin/report-center/request',
      {token:normalToken,body:{type:'dangerous-command'}});
    assert.equal(unknown.status,400);
    const oldStock=await invoke('post','/api/admin/report-center/request',
      {token:superToken,body:{type:'stock',citySelector:'krsk'}});
    assert.equal(oldStock.status,400);
    assert.equal(requests.length,0);
    const retired=await invoke('post','/api/admin/report-center/request',{token:superToken,body:{type:'gdweek'}});
    assert.equal(retired.status,400);
    assert.equal(requests.length,0);
    const ok=await invoke('post','/api/admin/report-center/request',
      {token:superToken,body:{type:'business',year:2026}});
    assert.equal(ok.status,202);
    assert.equal(ok.payload.pending,true);
    assert.deepEqual(requests[0],{
      chat:'8866001',type:'business',
      params:{year:2026},
    });
    const qr=await invoke('post','/api/admin/report-center/request',
      {token:superToken,body:{type:'qrweek'}});
    assert.equal(qr.status,400);
    assert.equal(requests.length,1);
  }finally{approvals.requestReport=orig;}
});

test('admin UI has exactly 8 primary menu items and modules without breaking previous screens',()=>{
  const root=path.join(__dirname,'..','public');
  const html=fs.readFileSync(path.join(root,'taiga-admin.html'),'utf8');
  const menu=html.slice(html.indexOf('<aside class="sidebar"'),
    html.indexOf('<div class="sidebar-footer">'));
  assert.equal((menu.match(/class="nav-item/g)||[]).length,8);
  const names=['dashboard','points','products','orders','campaigns',
    'finance','tasks','system-health'];
  for(const name of names){
    assert.match(menu,new RegExp("showSection\\('"+name+"'\\)"));
  }
  for(const section of ['report-center','campaigns','backup','max',
    'telegram-connections','payout-reports','point']){
    assert.ok(html.includes('id="sec-'+section+'"'),section+' preserved');
  }
  for(const file of ['admin-navigation.js','admin-point.js']){
    assert.ok(html.includes('src="'+file),file+' is loaded');
    const source=fs.readFileSync(path.join(root,file),'utf8');
    assert.doesNotThrow(()=>new Function(source),file+' syntax');
  }
  const navigation=fs.readFileSync(path.join(root,'admin-navigation.js'),'utf8');
  for(const file of ['admin-report-center.js','week-over-week.js']){
    assert.doesNotMatch(html,new RegExp('<script[^>]+src="[^"]*'+file+''));
    assert.ok(navigation.includes(file),file+' must be lazy loaded on archive navigation');
    assert.doesNotThrow(()=>new Function(fs.readFileSync(path.join(root,file),'utf8')));
  }
  const inline=[...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(m=>m[1]).sort((a,b)=>b.length-a.length)[0];
  assert.ok(inline.length>100000);
  assert.doesNotThrow(()=>new Function(inline));
  assert.ok(!inline.includes('async function showPoint(idx)'));
  assert.ok(!inline.includes('async function showSection(id)'));
  assert.match(html,/id="pt-tab-people"/);
  assert.match(html,/id="pt-tab-qr"/);
  assert.match(html,/id="admin-telegram-connect"/);
  assert.equal((html.match(/id="admin-telegram-connect"/g)||[]).length,1);
  const backups=html.slice(html.indexOf('id="sec-backup"'),html.indexOf('id="sec-system-health"'));
  assert.match(backups,/restore-backup-file/);
});

test('network navigation groups only relevant screens and retains all workflows',()=>{
  const root=path.join(__dirname,'..','public');
  const html=fs.readFileSync(path.join(root,'taiga-admin.html'),'utf8');
  const nav=fs.readFileSync(path.join(root,'admin-navigation.js'),'utf8');
  const doc={querySelectorAll:()=>[],addEventListener:()=>{}};
  const win={addEventListener:()=>{}};
  const {networkContextMarkup,filterNetworkTable}=new Function('document','window',nav+';return {networkContextMarkup,filterNetworkTable};')(doc,win);
  const cases={
    points:['points','point-sales','qr'],
    'point-sales':['points','point-sales','qr'],
    point:['points','point-sales','qr'],
    qr:['points','point-sales','qr'],
    partners:['partners','owners','managers','referrals'],
    owners:['partners','owners','managers','referrals'],
    managers:['partners','owners','managers','referrals'],
    referrals:['partners','owners','managers','referrals'],
    leads:['leads','network-map'],
    'network-map':['leads','network-map'],
  };
  for(const [section,expected] of Object.entries(cases)){
    const markup=networkContextMarkup(section);
    assert.equal((markup.match(/data-network-area=/g)||[]).length,3);
    assert.deepEqual([...markup.matchAll(/data-network-section="([^"]+)"/g)].map(m=>m[1]),expected);
    assert.ok(markup.includes('data-network-section="'+(section==='point'?'points':section)+'" aria-current="page"'));
    assert.ok(html.includes('id="sec-'+section+'"'));
  }
  const partners=html.split('id="sec-partners"')[1].split('id="sec-referrals"')[0];
  const referrals=html.split('id="sec-referrals"')[1].split('id="sec-managers"')[0];
  assert.doesNotMatch(partners,/id="admin-referral-control"|partners-promo-list|<th>Промокод на первую покупку<\/th>/);
  assert.match(referrals,/id="admin-referral-control"/);
  assert.match(referrals,/id="referral-control-dialog"/);
  assert.doesNotMatch(html,/Персональные промокоды грумеров|partners-promo-list/);
  const point=fs.readFileSync(path.join(root,'admin-point.js'),'utf8');
  const people=point.split('async function renderPointPeopleForCurrent()')[1].split('async function renderPointQrForCurrent()')[0];
  assert.doesNotMatch(people,/first_purchase_promo_code|Промокод/);
  assert.match(point.split('async function renderPointQrForCurrent()')[1],/first_purchase_promo_code/);
  assert.equal((html.match(/<details\b[^>]*class="card network-history"[^>]*style=/g)||[]).length,3);
  for(const role of ['partner','manager']){
    assert.ok(html.includes('id="'+role+'-payout-history"'));
    assert.ok(html.includes('ontoggle="loadNetworkPayoutHistory(\''+role+'\')"'));
  }
  assert.match(html,/<details class="card network-history" id="manager-point-breakdown">/);
  const rows=[{textContent:'Лапочки Красноярск',cells:[{},{}],hidden:false},{textContent:'Дог Стиль',cells:[{},{}],hidden:false}];
  const elements={query:{value:'лапочки красноярск'},body:{rows},'query-status':{textContent:''}};
  doc.getElementById=id=>elements[id];
  filterNetworkTable('query','body');
  assert.deepEqual(rows.map(row=>row.hidden),[false,true]);
  assert.equal(elements['query-status'].textContent,'Найдено: 1');
  elements.query.value='';
  filterNetworkTable('query','body');
  assert.deepEqual(rows.map(row=>row.hidden),[false,false]);
});

test('compact network registries keep all actions and payout guards',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../public/taiga-admin.html'),'utf8');
  assert.equal((html.match(/class="tbl network-compact-table"/g)||[]).length,4);
  for(const [id,count] of [['points-mgmt-tbody',4],['partners-tbody',5],['owners-tbody',5],['mgr-tbody',5]]){
    const end=html.indexOf('<tbody id="'+id+'"');
    const start=html.lastIndexOf('<table class="tbl network-compact-table"',end);
    assert.ok(start>=0&&end>start,id);
    assert.equal((html.slice(start,end).match(/<th scope="col">/g)||[]).length,count,id);
  }
  assert.match(html,/\.network-compact-table \{ display:block; min-width:0!important;/);
  assert.match(html,/\.network-compact-table tbody tr\[hidden\] \{ display:none!important;/);
  assert.ok(html.indexOf('id="pt-kpi-rev"')<html.indexOf('id="point-launch-checklist-card"'));
  assert.match(html,/<details class="card network-point-settings"/);
  const dialogs=html.slice(html.indexOf('<!-- Point dialogs are shared'),html.indexOf('id="sec-point-sales"'));
  assert.match(dialogs,/id="point-equip-modal"/);
  assert.match(dialogs,/id="salon-page-modal"/);
  assert.ok(html.slice(html.indexOf('id="sec-points"'),html.indexOf('<!-- Point dialogs are shared')).trimEnd().endsWith('</div>'));
  const source=html.slice(html.indexOf('function getNetworkActions('),html.indexOf('function openNetworkActions('));
  const calls=[];
  const people={
    adminAllPoints:[{id:"p'1",name:'Точка',active:true,created_at:null}],
    adminOwners:[{id:2,full_name:'Владелец',active:true,current_earnings:0}],
    adminPartners:[{id:3,full_name:'Грумер',active:false,current_earnings:15}],
    lastMgrData:[{id:4,mgr_code:'M1',full_name:'Менеджер',commission_unpaid:4}],
    currentAdminRole:'super',
    markPartnerPayoutPaid:id=>calls.push(['partner',id]),
    openPayoutApproval:(role,id)=>calls.push([role,id]),
    openPointCreationDateModal:id=>calls.push(['point-date',id]),
    openPointNameModal:point=>calls.push(['point-name',point.id]),
  };
  const get=new Function(...Object.keys(people),source+';return getNetworkActions;')(...Object.values(people));
  for(const [role,id,count] of [['point',"p'1",9],['owner','2',6],['partner','3',8],['manager','4',5]]){
    const actions=get(role,id);
    assert.equal(actions.length,count,role);
    assert.equal(actions.at(-1).danger,true,role);
  }
  assert.equal(get('owner',2)[1].disabled,true);
  get('partner',3)[1].run();
  assert.ok(get('manager',4).some(x=>x.label==='Редактировать данные'));
  get('manager',4).find(x=>x.label==='✓ Погасить старые начисления (7%)').run();
  get('point',"p'1").find(x=>x.label==='Уточнить дату создания').run();
  get('point',"p'1").find(x=>x.label==='Изменить название').run();
  assert.deepEqual(calls,[['partner',3],['manager_commission',4],['point-date',"p'1"],['point-name',"p'1"]]);
  assert.deepEqual(get('unknown',1),[]);
  assert.match(html,/openCurrentPointActions\(this,event\)/);
  assert.match(html,/networkPayoutPreference\(o\)/);
  assert.match(html,/networkPayoutPreference\(p\)/);
});
