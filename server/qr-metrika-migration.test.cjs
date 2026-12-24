'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {create,eligible,KEY,PIXEL,ORIGIN}=require('../public/qr-metrika.js');
function browser(location={pathname:'/p/test/product',search:'',hash:''},consent=false){
  const values=new Map(consent?[[KEY,'yes']]:[]),requests=[];
  class Image{set src(url){requests.push({url,referrer:this.referrerPolicy});}}
  const win={location:{origin:ORIGIN,...location},document:{querySelector:()=>null},Image,
    localStorage:{getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v)}};
  return {win,requests,values};
}
test('verified clean QR and consent send exactly one public image directly to Metrika',()=>{
  const b=browser(),a=create(b.win);
  assert.equal(a.set(true),false);
  a.verified();assert.equal(b.requests.length,0);
  assert.equal(a.set(true),true);
  a.verified();a.set(true);a.set(false);a.verified();
  assert.deepEqual(b.requests,[{url:PIXEL,referrer:'origin'}]);
  assert.equal(b.values.get(KEY),'no');
  const next=browser(undefined,true);create(next.win).verified();
  assert.equal(next.requests.length,1);
});
test('private, query, hash, and unverified pages never send; storage and browser failures are harmless',()=>{
  for(const location of [{pathname:'/',search:'',hash:''},{pathname:'/p/p/x',search:'?order=PRIVATE',hash:''},{pathname:'/p/p/x',search:'',hash:'#private'},{pathname:'/p/12345678901/x',search:'',hash:''},{pathname:'/p/p/x',search:'',hash:'',origin:'https://other.invalid'}]){
    const b=browser(location,true),a=create(b.win);assert.equal(eligible(b.win.location),false);
    a.verified();a.set(true);assert.deepEqual(b.requests,[]);
  }
  const b=browser(undefined,true);b.win.localStorage.getItem=()=>{throw Error('blocked');};
  assert.doesNotThrow(()=>create(b.win).verified());assert.deepEqual(b.requests,[]);
  const c=browser(undefined,true);c.win.Image=class{constructor(){throw Error('blocked');}};
  assert.doesNotThrow(()=>create(c.win).verified());
});
test('legacy QR event never writes, waits or sends provider data, even for payment-created',()=>{
  const {registerQrAnalyticsRoutes}=require('./routes-qr-analytics');
  const handlers={};registerQrAnalyticsRoutes({post:(p,f)=>handlers[p]=f,get:(p,f)=>handlers[p]=f});
  for(const event_type of ['open','checkout','payment_created']){
    const res={writeHead(status){this.status=status;},end(raw){this.body=JSON.parse(raw);}};
    const ctx={body:{event_type,order_code:'TG-test',mp_consent:true}};
    const result=handlers['/api/qr-analytics/event']({},res,ctx);
    assert.equal(typeof result?.then,'undefined');
    assert.equal(res.status,200);assert.deepEqual(res.body,{ok:true,stored:false,retired:true});
  }
});
test('fresh database contains no analytics tables; sample QR retains point and city redirect without writes',async()=>{
  process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-qr-retirement-'));
  const db=require('./db');
  const {Router}=require('./http-utils');
  const {registerSampleQrRoutes}=require('./routes-sample-qr');
  for(const table of ['qr_funnel_events','sample_qr_scans','qr_weekly_telegram_delivery'])
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name=?').get(table).n,0);
  const insert=db.prepare('INSERT INTO points(id,name,addr,icon,active,is_hub) VALUES(?,?,?,?,?,?)');
  insert.run('sample-test','Point','Address','P',1,0);
  insert.run('sample-inactive','Inactive','Address','P',0,0);
  insert.run('sample-hub','Hub','Address','P',1,1);
  const city=db.prepare('SELECT city_id FROM points WHERE id=?').get('sample-test').city_id;
  const router=new Router();registerSampleQrRoutes(router);
  const handle=router.match('GET','/api/sample-qr/scan').handler;
  async function scan(point){const res={writeHead(status,headers){this.status=status;this.headers=headers;},end(){}};await handle({},res,{query:{point}});return res;}
  const before=db.prepare('SELECT total_changes() n').get().n;
  const r=await scan('sample-test');assert.equal(r.status,302);
  const url=new URL(r.headers.Location,'https://test.local');
  assert.equal(url.pathname,'/purchase-guide.html');assert.equal(url.searchParams.get('ref'),'sample-test');
  assert.equal(url.searchParams.get('sample'),'1');assert.equal(url.searchParams.get('city'),city||null);
  for(const point of ['sample-inactive','sample-hub','not-a-point'])assert.equal((await scan(point)).status,404);
  assert.equal((await scan('../invalid')).status,400);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});
test('QR payment remains connected; optional legacy server tracking and MP pilot are absent',()=>{
  const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  const qr=read('public/p.html');
  assert.match(qr,/HvostQrMetrika\?\.verified\(\)/);
  assert.match(qr,/await runQrPayment\(saved\)/);
  assert.doesNotMatch(qr,/recordQrEvent|\/api\/qr-analytics\/event|QR_VISIT_ID|qr-mp-consent/);
  assert.doesNotMatch(read('server/routes-products.js'),/qr_mp_pilot_available|qr-mp-shadow/);
  assert.doesNotMatch(read('server/server.js'),/registerQrWeeklyTelegramRoutes/);
  assert.match(read('server/server.js'),/registerPaymentRoutes\(router\)/);
  assert.doesNotMatch(read('server/miniapp-diagnostic-writer.js'),/qr-analytics-write|enqueueQrEvent|enqueueSampleScan/);
  assert.doesNotMatch(read('server/db.js'),/DROP TABLE(?: IF EXISTS)? (?:qr_funnel_events|sample_qr_scans)/i);
});
