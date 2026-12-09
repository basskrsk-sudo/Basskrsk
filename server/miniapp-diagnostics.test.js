'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-miniapp-diagnostics-'));
process.env.TOKEN_SECRET='miniapp-diagnostic-tests-only-secret';
const db=require('./db');
const {signToken}=require('./auth');
const {registerMiniAppDiagnosticRoutes,validPayload}=require('./miniapp-diagnostics');

const routes=new Map(), router={};
router.get=(name,fn)=>routes.set('GET '+name,fn);
router.post=(name,fn)=>routes.set('POST '+name,fn);
const {createDiagnosticWriter,aggregateEvents}=require('./miniapp-diagnostic-writer');
registerMiniAppDiagnosticRoutes(router,{writer:createDiagnosticWriter(db.DB_PATH,{delayMs:0})});
async function execute(method,url,body={},token=''){
  const handler=routes.get(method+' '+url);
  assert.ok(handler);
  const response={
    status:0,body:null,
    writeHead(status){this.status=status;return this;},
    end(raw){this.body=JSON.parse(raw);}
  };
  await handler({headers:token?{authorization:'Bearer '+token}:{}},response,{body,query:{},params:{}});
  return response;
}
const event={
  stage:'startup',result:'success',code:'ok',
  platform:'ios',build:'123abcdef456789abcd0',telegram_version:'8.1',duration_ms:1250
};
test('public diagnostics reject raw IDs, phone, URL, token and arbitrary messages',async()=>{
  for(const key of ['phone','telegram_id','user_id','initData','token','url','message','stack','ip']){
    assert.equal(validPayload({...event,[key]:'secret'}),null,key);
    assert.equal((await execute('POST','/api/miniapp/diagnostics',{...event,[key]:'secret'})).status,400);
  }
  assert.equal(validPayload({...event,build:'<script>blah</script>'}),null);
  assert.equal(validPayload({...event,duration_ms:-2}),null);
  assert.equal(validPayload({...event,platform:'some-phone'}),null);
  assert.equal(validPayload({...event,code:'DB_CONTAINS_TOKEN'}),null);
  assert.equal((await execute('POST','/api/miniapp/diagnostics',{...event,telegram_version:'8.0'})).status,200);
});

test('aggregate counts by safe stage, platform and day without storing identifiers',async()=>{
  const before=db.prepare('SELECT COUNT(*) n FROM miniapp_diagnostic_aggregate').get().n;
  const saved=await Promise.all([execute('POST','/api/miniapp/diagnostics',event),execute('POST','/api/miniapp/diagnostics',event)]);
  assert.ok(saved.every(response=>response.status===200));
  const row=db.prepare("SELECT * FROM miniapp_diagnostic_aggregate WHERE telegram_version='8.1'").get();
  assert.equal(row.stage,'startup');
  assert.equal(row.platform,'ios');
  assert.equal(row.occurrences,2);
  assert.equal(row.duration_sum_ms,2500);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM miniapp_diagnostic_aggregate').get().n,before+1);
  for(const forbidden of ['phone','telegram_id','token','url','initData','ip']){
    assert.equal(Object.prototype.hasOwnProperty.call(row,forbidden),false,forbidden);
  }
});

test('only active admin tokens can read 7-day reliability dashboard',async()=>{
  const f=db.prepare('INSERT INTO admins(id,login,password_hash,full_name,role,active) VALUES(?,?,?,?,?,?)');
  f.run(901,'active-miniapp-reliability','x','Администратор','admin',1);
  f.run(902,'disabled-miniapp-reliability','x','Администратор','admin',0);
  for(const token of ['',signToken({role:'manager',id:1}),signToken({role:'partner',id:1}),signToken({role:'admin',id:902})]){
    const r=await execute('GET','/api/miniapp/diagnostics-summary',{},token);
    assert.equal(r.status,401);
    assert.equal(r.body.summary,undefined);
  }
  const active=await execute('GET','/api/miniapp/diagnostics-summary',{},signToken({role:'admin',id:901}));
  assert.equal(active.status,200);
  assert.equal(active.body.range,'7d');
  assert.ok(active.body.summary.successful_launches>=2);
  assert.ok(Array.isArray(active.body.rows));
  assert.ok(active.body.rows.every(x=>!('phone' in x)&&!('user_id' in x)&&!('token' in x)));
});


test('100 identical telemetry events become one aggregated upsert, with exact count and duration',async()=>{
  const item={day:'2026-12-09',...event};
  const calls=[];
  const writer=createDiagnosticWriter('unused',{delayMs:0,persist:async(source,rows,prune)=>calls.push({rows,prune})});
  await Promise.all(Array.from({length:100},()=>writer.enqueue(item)));
  assert.equal(calls.length,1);
  assert.equal(calls[0].rows.length,1);
  assert.equal(calls[0].rows[0].occurrences,100);
  assert.equal(calls[0].rows[0].duration_sum_ms,125000);
  assert.equal(calls[0].prune,true);
  await writer.enqueue({...item,stage:'network'});
  assert.equal(calls[1].prune,false);
  assert.equal(aggregateEvents([item,{...item,day:'2026-12-10'}]).length,2);
});
test('a stalled or failed batch is bounded and does not acknowledge or overlap later writes',async()=>{
  const calls=[],gates=[];
  const item={day:'2026-12-09',...event};
  const writer=createDiagnosticWriter('unused',{delayMs:0,maxBatch:2,maxPending:4,
    persist:(source,rows,prune)=>new Promise((resolve,reject)=>{calls.push({rows,prune});gates.push({resolve,reject});})});
  let ack=false;
  const first=writer.enqueue(item).then(()=>{ack=true;});
  const firstFailed=assert.rejects(first,/SQLITE_BUSY/);
  const second=writer.enqueue(item);
  const secondFailed=assert.rejects(second,/SQLITE_BUSY/);
  const third=writer.enqueue(item),fourth=writer.enqueue(item);
  await assert.rejects(writer.enqueue(item),/DIAGNOSTIC_QUEUE_FULL/);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls.length,1);
  assert.equal(ack,false);
  gates[0].reject(Error('SQLITE_BUSY'));
  await Promise.all([firstFailed,secondFailed]);
  assert.equal(ack,false);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls.length,2);
  assert.equal(calls[1].prune,true,'prune must retry if the first transaction failed');
  gates[1].resolve();
  await Promise.all([third,fourth]);
  assert.equal(calls[1].rows[0].occurrences,2);
});
test('real diagnostic batch commits counts before acknowledgement and remains responsive under a writer lock',async()=>{
  const item={day:new Date().toISOString().slice(0,10),...event,build:'batch-lock-test'};
  const writer=createDiagnosticWriter(db.DB_PATH,{delayMs:0});
  db.exec('BEGIN IMMEDIATE');
  let timerRan=false;
  const unlock=new Promise(resolve=>setTimeout(()=>{timerRan=true;db.exec('ROLLBACK');resolve();},75));
  await Promise.all([unlock,...Array.from({length:40},()=>writer.enqueue(item))]);
  assert.equal(timerRan,true);
  const row=db.prepare("SELECT occurrences,duration_sum_ms FROM miniapp_diagnostic_aggregate WHERE build='batch-lock-test'").get();
  assert.equal(row.occurrences,40);
  assert.equal(row.duration_sum_ms,50000);
});
test('failed write returns 503 rather than false success',async()=>{
  const handlers=new Map();
  registerMiniAppDiagnosticRoutes({post:(url,fn)=>handlers.set(url,fn),get(){}},
    {writer:{enqueue:async()=>{throw Error('SQLITE_BUSY');}}});
  const res={status:0,writeHead(status){this.status=status;return this;},end(raw){this.body=JSON.parse(raw);}};
  await handlers.get('/api/miniapp/diagnostics')({},res,{body:event});
  assert.equal(res.status,503);
  assert.equal(res.body.ok,undefined);
});
