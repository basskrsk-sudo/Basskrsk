'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {create,pageKind,safeParams,SAFE_INIT}=require('../public/analytics-metrika.js');
const {visitPolicy,visitCoverage}=require('./qr-analytics-policy.cjs');
const cutoff='2026-12-22T08:00:00Z',time=Date.parse(cutoff);
const shadow={mode:'shadow',counterId:'12345678',firstCutoverUtc:''};
const external={...shadow,mode:'external',firstCutoverUtc:cutoff};
function browser({location={pathname:'/',search:'',hash:''},consent=false}={}){
  const values=new Map(consent?[['hm_metrika_consent_v1:12345678','yes']]:[]);
  const scripts=[],calls=[],events=new Map();
  const doc={readyState:'complete',querySelector:()=>null,createElement:()=>({}),
    addEventListener:(name,fn)=>events.set(name,fn),head:{appendChild:s=>scripts.push(s)}};
  const win={document:doc,location,localStorage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}};
  return {win,scripts,calls,load(){
    win.ym=(...args)=>calls.push(args);
    scripts.at(-1).onload();
    events.get('yacounter12345678inited')?.();
  }};
}
test('registered production counter remains off until the separate shadow review',()=>{
  const settings=require('../public/analytics-settings.js');
  assert.equal(settings.counterId,'115279045');
  assert.equal(settings.mode,'off');
  assert.equal(settings.firstCutoverUtc,'');
  assert.equal(visitPolicy(settings,time).localVisits,true);
  const b=browser({consent:true}),a=create(b.win,settings);
  a.setConsent(true);
  assert.equal(a.track('product_opened',{product_id:1}),false);
  assert.equal(b.scripts.length,0);
});
test('default and invalid settings make no external calls; sensitive URL routes cannot activate',()=>{
  for(const settings of [require('../public/analytics-settings.js'),{...shadow,counterId:'abc'},{...shadow,mode:'off'}]){
    const b=browser({consent:true}),a=create(b.win,settings);
    a.setConsent(true);a.track('product_opened',{product_id:1});assert.equal(b.scripts.length,0);
  }
  for(const location of [{pathname:'/',search:'?payment_return=TG-SECRET',hash:''},
    {pathname:'/p/point/item',search:'?token=private',hash:''},
    {pathname:'/p/79135550999/item',search:'',hash:''},
    {pathname:'/taiga-admin.html',search:'',hash:''},
    {pathname:'/',search:'',hash:'#account'}]){
    assert.equal(pageKind(location),null);
    const b=browser({location,consent:true}),a=create(b.win,shadow);
    a.track('hm_qr_open',{product_id:1,point_id:'point'});assert.equal(b.scripts.length,0);
  }
});
test('explicit consent and successful QR preview; bounded goals contain no customer or order fields',()=>{
  const b=browser({location:{pathname:'/p/point/item',search:'',hash:''}}),a=create(b.win,shadow);
  const params={point_id:'point',product_id:25,phone:'79135550999',order_id:'TG-secret',
    revenue:400,name:'private',visit_id:'secret',token:'secret'};
  assert.equal(a.once('hm_qr_open','public-key',params),false);
  assert.equal(b.scripts.length,0);
  a.setConsent(true);assert.equal(b.scripts.length,1);
  assert.equal(a.once('hm_qr_open','public-key',params),true);
  assert.equal(a.once('hm_qr_open','public-key',params),false);
  assert.equal(a.track('payment_created',params),false);
  assert.equal(a.track('purchase',params),false);
  b.load();
  assert.equal(b.calls.length,3);
  assert.deepEqual(b.calls[0],[12345678,'init',{...SAFE_INIT}]);
  assert.deepEqual(b.calls[1],[12345678,'hit','/p',{title:'ХвостМаркет',referer:''}]);
  assert.deepEqual(b.calls[2],[12345678,'reachGoal','hm_qr_open',{scenario:'qr',point_id:'point',product_id:25}]);
  assert.deepEqual(safeParams({point_id:'79135550999',product_id:'123',name:'secret'},'qr'),{scenario:'qr'});
  a.setConsent(false);
  assert.deepEqual(b.calls.at(-1),[12345678,'destruct']);
  assert.equal(a.track('hm_qr_checkout',params),false);
});
test('SDK failure and withdrawal before load do not send or retry; pending goals are bounded',()=>{
  const b=browser({consent:true}),a=create(b.win,shadow);
  for(let i=0;i<30;i++)a.once('product_opened',String(i),{product_id:i+1});
  b.load();assert.equal(b.calls.filter(x=>x[1]==='reachGoal').length,16);
  const c=browser({consent:true}),d=create(c.win,shadow);
  d.track('product_opened',{product_id:1});c.scripts[0].onerror();
  assert.equal(d.track('product_opened',{product_id:2}),false);assert.equal(c.scripts.length,1);
  const e=browser({consent:true}),f=create(e.win,shadow);
  f.track('product_opened',{product_id:1});f.setConsent(false);e.load();assert.equal(e.calls.length,0);
});
test('cutover fails safe; retain historic incompleteness after rollback',()=>{
  for(const settings of [{},{...external,counterId:''},{...external,firstCutoverUtc:'bad'},shadow])
    assert.equal(visitPolicy(settings,time+1).localVisits,true);
  assert.equal(visitPolicy(external,time-1).localVisits,true);
  assert.equal(visitPolicy(external,time).localVisits,false);
  assert.equal(visitCoverage(time,external).complete,true);
  assert.equal(visitCoverage(time+1,external).complete,false);
  const rollback={...external,mode:'off'};
  assert.equal(visitPolicy(rollback,time+1).localVisits,true);
  assert.equal(visitCoverage(time+1,rollback).complete,false);
});
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hm-qr-metrika-'));
process.env.DATA_DIR=tmp;
process.env.TOKEN_SECRET='synthetic-migration-test';
const db=require('./db');
const {registerQrAnalyticsRoutes}=require('./routes-qr-analytics');
const {makeSummary,buildCsv}=require('./qr-weekly-telegram');
test('external mode bypasses optional event writes only; payment attribution and invalid request validation unchanged',async()=>{
  for(const settings of [shadow,external,{...external,counterId:''}]){
    const handlers=new Map(),calls=[];
    const router={post:(p,f)=>handlers.set(p,f),get(){}};
    registerQrAnalyticsRoutes(router,{settings,now:()=>time,enqueue:async event=>{calls.push(event);return 'inserted';}});
    const fn=handlers.get('/api/qr-analytics/event');
    async function run(type,extra={}){
      const res={writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
      await fn({},res,{body:{point_id:'point',product_id:1,event_type:type,visit_id:'visit-test-12345',...extra}});
      return res;
    }
    const cut=visitPolicy(settings,time).localVisits===false;
    for(const type of ['open','checkout']){
      const r=await run(type);assert.equal(r.status,200);
      assert.equal(r.body.stored,cut?false:undefined);
    }
    const payment=await run('payment_created',{order_code:'TG-test-123'});
    assert.equal(payment.status,200);
    assert.deepEqual(calls.map(x=>x.eventType),cut?['payment_created']:['open','checkout','payment_created']);
    assert.equal(calls.at(-1).orderCode,'TG-test-123');
    assert.equal((await run('open',{visit_id:'x'})).status,400);
  }
});
test('weekly message and CSV never report false conversion for incomplete visit periods',()=>{
  const point={id:'p',name:'Test',active:true,opens:3,visits:2,checkouts:2,payments:3,paid_orders:3,revenue:750,sample_scans:4};
  const report={week:{weekStart:'2026-12-21',weekEnd:'2026-12-27'},points:[point],
    totals:{...point,active_points:1},visit_coverage:visitCoverage(time+1,external)};
  const summary=makeSummary(report),csv=buildCsv(report);
  assert.match(summary,/Конверсия визитов в оплату: —/);
  assert.match(summary,/Локальные визиты неполны/);
  assert.match(summary,/3 заказов на 750/);
  assert.doesNotMatch(summary,/150[,.]0%/);
  assert.match(csv,/Неполные локальные визиты/);
  assert.doesNotMatch(csv,/150[,.]0%/);
  assert.match(csv,/"3";"750";"4";"—"/);
  const historic={...report,visit_coverage:{complete:true}};
  assert.match(makeSummary(historic),/150,0%/);
});
test('both public pages use one consented module and keep local QR payment attribution',()=>{
  for(const file of ['index.html','p.html']){
    const src=fs.readFileSync(path.join(__dirname,'..','public',file),'utf8');
    assert.match(src,/analytics-settings\.js/);assert.match(src,/analytics-metrika\.js/);
    assert.match(src,/data-hm-analytics-consent/);
    assert.doesNotMatch(src,/webvisor:\s*true|mc\.yandex\.ru\/metrika\/tag\.js/);
  }
  const qr=fs.readFileSync(path.join(__dirname,'..','public','p.html'),'utf8');
  assert.match(qr,/recordQrEvent\('payment_created', saved\.orderId\)/);
  assert.match(qr,/fetch\('\/api\/qr-analytics\/event'/);
});
test.after(()=>{try{db.close();}catch{}fs.rmSync(tmp,{recursive:true,force:true});});
