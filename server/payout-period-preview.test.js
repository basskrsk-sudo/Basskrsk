'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {DatabaseSync}=require('node:sqlite');
const {initializeReports,generatePeriodReport,printableReport}=require('./payout-reports');
const {calculateLifetimeEarnings}=require('./payout-report-lifetime');
const {startWorker,createPeriodPreviewReader}=require('./payout-period-preview');
const {createMaintenanceGate}=require('./maintenance-gate');
const {MiB}=require('./container-memory');

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-preview-worker-'));
  const filename=path.join(dir,'taiga.db');
  const db=new DatabaseSync(filename);
  t.after(()=>{try{db.close();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(`
    CREATE TABLE points(id TEXT PRIMARY KEY,name TEXT,manager_id INTEGER);
    CREATE TABLE partners(id INTEGER PRIMARY KEY,full_name TEXT,partner_code TEXT,point_id TEXT,commission_rate REAL,inn TEXT);
    CREATE TABLE salon_owners(id INTEGER PRIMARY KEY,full_name TEXT,owner_code TEXT,point_id TEXT,commission_rate REAL);
    CREATE TABLE managers(id INTEGER PRIMARY KEY,full_name TEXT,mgr_code TEXT,inn TEXT);
    CREATE TABLE manager_points(id INTEGER PRIMARY KEY,manager_id INTEGER,point_id TEXT,point_name TEXT,commission_rate REAL,bonus_paid INTEGER DEFAULT 0,bonus_manager_amount INTEGER,referred_owner_id INTEGER,referred_owner_amount INTEGER,referred_groomer_id INTEGER,referred_groomer_amount INTEGER,referral_bonus_accrued_at TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY,order_code TEXT UNIQUE,created_at TEXT,total REAL,commission_rate REAL,partner_id INTEGER,point_id TEXT,status TEXT,refund_status TEXT,refunded_amount REAL);
    CREATE TABLE order_items(id INTEGER PRIMARY KEY,order_id INTEGER,name TEXT,weight TEXT,qty INTEGER);
    CREATE INDEX idx_order_items_order ON order_items(order_id);
    CREATE TABLE partner_payouts(id INTEGER PRIMARY KEY,partner_id INTEGER);
    CREATE TABLE owner_payouts(id INTEGER PRIMARY KEY,owner_id INTEGER);
    CREATE TABLE manager_commission_payouts(id INTEGER PRIMARY KEY,manager_id INTEGER);
    CREATE TABLE partner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE owner_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,commission_amount REAL);
    CREATE TABLE manager_commission_payout_items(id INTEGER PRIMARY KEY,payout_id INTEGER,order_id INTEGER UNIQUE,order_code TEXT,point_name TEXT,point_id TEXT,commission_rate REAL,commission_amount REAL);
    CREATE TABLE manager_launch_bonus_payouts(id INTEGER PRIMARY KEY,manager_point_id INTEGER UNIQUE,manager_id INTEGER,paid_at TEXT,amount INTEGER);
    INSERT INTO points VALUES('a','Live salon',1);
    INSERT INTO partners VALUES(1,'Groomer','P1','a',0.15,'');
    INSERT INTO salon_owners VALUES(1,'Owner','O1','a',0.05);
    INSERT INTO managers VALUES(1,'Manager','M1','');
    INSERT INTO manager_points(id,manager_id,point_id,point_name,commission_rate) VALUES(1,1,'a','Live salon',0.07);
  `);
  initializeReports(db);
  return {db,filename};
}

function deferred(){
  let resolve,reject;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
const input={role:'partner',id:1,start:'2026-11-01',end:'2026-11-30',metadata:{contract_number:'TEST'}};
test('real read-only worker preserves report, lifetime totals and printable HTML for every role',async t=>{
  const {db,filename}=fixture(t);
  const insert=db.prepare("INSERT INTO orders VALUES(?,?, '2026-11-15 12:00:00',?,?,?,?,?,?,?)");
  insert.run(1,'PREVIEW-PARTIAL',1000,.15,1,'a','paid','refunded',200);
  insert.run(2,'PREVIEW-UNPAID',500,.15,1,'a','paid','none',0);
  insert.run(3,'PREVIEW-FULL',200,.15,1,'a','paid','refunded',200);
  insert.run(4,'PREVIEW-PENDING',9000,.15,1,'a','pending','none',0);
  db.prepare("INSERT INTO order_items(order_id,name,weight,qty) VALUES(1,'Test item','50g',2)").run();
  const before=db.prepare('SELECT COUNT(*) AS n FROM payout_reports').get().n;
  for(const role of ['partner','owner','manager']){
    const args={...input,role};
    const expected=generatePeriodReport(db,role,1,args.start,args.end,args.metadata);
    expected.lifetime_earned=calculateLifetimeEarnings(db,role,1);
    const started=Date.now();
    const result=JSON.parse(await startWorker(filename,args).done);
    // The independently generated preview has its own generation timestamp.
    // Verify its validity and compare every remaining report field and HTML.
    const generatedAt=Date.parse(result.report.generated_at);
    assert.ok(generatedAt>=started&&generatedAt<=Date.now());
    expected.generated_at=result.report.generated_at;
    assert.deepEqual(result,JSON.parse(JSON.stringify({report:expected,html:printableReport(expected)})));
    assert.ok(result.report.items.some(row=>row.order_code==='PREVIEW-PARTIAL'));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payout_reports').get().n,before);
  await assert.rejects(startWorker(filename,{...input,id:999}).done,{statusCode:404});
  await assert.rejects(startWorker(filename,{...input,start:'bad'}).done,{statusCode:400});
  await assert.rejects(startWorker(filename+'.absent',input).done,{statusCode:503});
  assert.equal(fs.existsSync(filename+'.absent'),false);
});
test('concurrency and timeout retain both leases until real worker exit, no result sharing',async()=>{
  const maintenance=createMaintenanceGate();
  let slots=0,stops=0,starts=0;
  let job=deferred();
  const reader=createPeriodPreviewReader({
    start(){starts++;return {done:job.promise,stop(){stops++;return Promise.resolve();}};},
    readMemory:()=>({limit:130*MiB,working:31*MiB}),
    acquireMaintenance:()=>maintenance.tryAcquire('payout_period_preview'),
    acquireRender(){slots++;return {release(){slots--;}};},
    timeoutMs:20,
  });
  const active=reader('db',input);
  await assert.rejects(reader('db',{...input,role:'owner'}),{statusCode:503});
  assert.equal(starts,1);assert.equal(slots,1);
  await assert.rejects(active,{statusCode:503});
  assert.equal(stops,1);assert.equal(slots,1);
  const backup=maintenance.acquireBackup();
  assert.equal(maintenance.snapshot().backup_waiting,true);
  await assert.rejects(reader('db',input),{statusCode:503});
  job.resolve('late result');
  const releaseBackup=await backup;
  assert.equal(slots,0);
  await assert.rejects(reader('db',input),{statusCode:503});
  releaseBackup();
  job=deferred();
  const next=reader('db',input);
  job.resolve('fresh result');
  assert.equal(await next,'fresh result');
  assert.equal(starts,2);assert.equal(slots,0);
  assert.equal(maintenance.snapshot().active,null);
});
test('low memory, busy PDF and synchronous startup errors never leak leases',async()=>{
  const maintenance=createMaintenanceGate();
  let working=100*MiB,starts=0,slots=0,failRender=true;
  const reader=createPeriodPreviewReader({
    readMemory:()=>({limit:130*MiB,working}),
    acquireMaintenance:()=>maintenance.tryAcquire('payout_period_preview'),
    acquireRender(){if(failRender)throw Object.assign(Error('busy'),{statusCode:503});slots++;return {release(){slots--;}};},
    start(){starts++;throw Error('startup failed');}
  });
  await assert.rejects(reader('db',input),{statusCode:503});
  assert.equal(starts,0);
  working=31*MiB;
  await assert.rejects(reader('db',input),/busy/);
  assert.equal(maintenance.snapshot().active,null);
  failRender=false;
  await assert.rejects(reader('db',input),/startup failed/);
  assert.equal(starts,1);assert.equal(slots,0);
  assert.equal(maintenance.snapshot().active,null);
});
test('HTTP preview validates auth and input, offloads only unsaved WAL reports, preserves save and DELETE paths',async()=>{
  const routes=new Map(),pending=deferred();
  let allowed=true,workerReads=0,synchronousReads=0,saves=0,authChecks=0;
  const db={JOURNAL_MODE:'wal',DB_PATH:'/test/db'};
  const report={role:'partner',recipient:{id:1}};
  const actualReports=require('./payout-reports');
  const mod={exports:{}};
  const source=fs.readFileSync(require.resolve('./routes-payout-reports'),'utf8');
  const localRequire=name=>{
    if(name==='./db')return db;
    if(name==='./routes-auth')return {requireAuth:()=> (req,res)=>{
      authChecks++;if(!allowed){res.writeHead(401);res.end('{"error":"unauthorized"}');return null;}return {id:1};
    },requireSuperAdmin:()=>null};
    if(name==='./payout-period-preview')return {readPeriodPreview(source,args){workerReads++;assert.equal(source,db.DB_PATH);assert.equal(args.id,1);return pending.promise;}};
    if(name==='./payout-reports')return {...actualReports,generatePeriodReport(){synchronousReads++;return report;},saveReport(d,r,id){saves++;return {...r,id:7};},printableReport:()=>'<html>test</html>'};
    if(name==='./payout-report-lifetime')return {calculateLifetimeEarnings:()=>38};
    return require(name);
  };
  vm.runInNewContext(source,{module:mod,exports:mod.exports,require:localRequire,console,Buffer});
  mod.exports.registerPayoutReportRoutes({get(){},post(p,fn){routes.set(p,fn);}});
  const fn=routes.get('/api/payout-reports/period');
  function response(){return {status:0,body:null,setHeader(){},writeHead(s){this.status=s;},end(raw){this.body=JSON.parse(raw);}};}
  const body={role:'partner',recipient_id:1,start:input.start,end:input.end};
  let res=response();allowed=false;await fn({},res,{body});assert.equal(res.status,401);assert.equal(workerReads,0);
  allowed=true;res=response();await fn({},res,{body:{...body,role:'invalid'}});assert.equal(res.status,400);assert.equal(workerReads,0);
  res=response();const running=fn({},res,{body});assert.equal(workerReads,1);assert.equal(synchronousReads,0);
  pending.resolve('{"report":{"test":true},"html":"worker"}');await running;
  assert.equal(res.status,200);assert.equal(res.body.html,'worker');assert.ok(authChecks>=4);
  res=response();await fn({},res,{body:{...body,save:true}});assert.equal(res.status,201);assert.equal(res.body.report.id,7);assert.equal(saves,1);
  db.JOURNAL_MODE='delete';res=response();await fn({},res,{body});assert.equal(res.status,200);assert.equal(res.body.report.lifetime_earned,38);
  assert.equal(workerReads,1);assert.equal(synchronousReads,2);assert.equal(saves,1);
});
