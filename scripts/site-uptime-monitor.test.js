'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {
  probe,scan,run,telegram,telegramFailureCode,INCIDENT_TITLE,confirmedFailures,renderIssueBody,
}=require('./site-uptime-monitor');

function fakeFetch(state) {
  return async(url,options)=>{
    const route=new URL(url).pathname;
    const text=route==='/'?'<html><title>ХвостМаркет — магазин</title></html>':
      route==='/api/health'?JSON.stringify({status:'ok',checks:{database:'ok',storage:'ok'}}):
      route==='/api/points'?JSON.stringify({points:[]}):
      route==='/api/checkout-health'?JSON.stringify(state.checkout||{status:'ok',code:'ok'}):
      route==='/miniapp.html'?'<html><script src="/miniapp-work.js"></script></html>':
      route==='/p.html'?'<html><title>Купить за 1 минуту — ХвостМаркет</title></html>':'';
    const status=state.statuses?.[route]||200;
    return {ok:status>=200&&status<300,status,
      text:async()=>state.invalid===route?'{"status":"bad"}':text};
  };
}
function issuesApi(){
  let next=1;
  const issues=[];
  const actions=[];
  async function api(method,payload,body){
    actions.push({method,payload,body});
    if(method==='GET'&&payload.startsWith('/issues?')){
      return issues.filter(x=>x.state==='open');
    }
    if(method==='POST'&&payload==='/issues'){
      const value={...body,number:next++,state:'open',
        created_at:'2026-11-04T08:00:00Z',html_url:'https://github.com/test/repo/issues/1'};
      issues.push(value);
      return value;
    }
    if(method==='POST'&&/\/issues\/\d+\/comments/.test(payload))return {id:1};
    if(method==='PATCH'&&/\/issues\/\d+$/.test(payload)){
      const item=issues.find(x=>String(x.number)===payload.split('/').pop());
      Object.assign(item,body);
      return item;
    }
    throw Error('Unknown API '+method+' '+payload);
  }
  return {api,issues,actions};
}
const immediate=async()=>{};
const log={log(){},warn(){}};
test('six external endpoints validate HTML, SQLite, API, checkout, Mini App and QR page content',async()=>{
  const s={};
  const results=await scan({fetchImpl:fakeFetch(s)});
  assert.equal(results.length,6);
  assert.ok(results.every(x=>x.ok));
  assert.ok(results.every(x=>!x.path.includes('token')));
  const broken=await scan({fetchImpl:fakeFetch({invalid:'/api/health'})});
  assert.equal(broken.find(x=>x.path==='/api/health').code,'invalid_content');
  assert.equal(broken.filter(x=>!x.ok).length,1);
});
test('two confirmed failures create ONE GitHub incident and ONE Telegram alert',async()=>{
  const state={statuses:{'/api/health':503,'/miniapp.html':502}};
  const github=issuesApi(),messages=[];
  const notify=async text=>{messages.push(text);return {sent:true}};
  const opts={fetchImpl:fakeFetch(state),api:github.api,notify,wait:immediate,logger:log,
    now:()=>new Date('2026-11-04T12:00:00Z')};
  const first=await run(opts);
  assert.equal(first.status,'down');
  assert.equal(first.failures.length,2);
  assert.equal(github.issues.length,1);
  assert.equal(github.issues[0].title,INCIDENT_TITLE);
  assert.equal(messages.length,1);
  assert.match(messages[0],/🔴/);
  assert.match(messages[0],/SQLite/);
  const still=await run(opts);
  assert.equal(still.status,'still_down');
  assert.equal(github.issues.length,1);
  assert.equal(messages.length,1,'never flood Telegram on repeated scheduled runs');
  state.statuses={};
  const recovery=await run(opts);
  assert.equal(recovery.status,'recovered');
  assert.equal(github.issues[0].state,'closed');
  assert.equal(messages.length,2);
  assert.match(messages[1],/🟢/);
  const stable=await run(opts);
  assert.equal(stable.status,'healthy');
  assert.equal(messages.length,2);
});
test('one-off failure in a single 20-second scan does not create an incident',async()=>{
  let errors=0;
  const fetchImpl=async(url,opts)=>{
    const path=new URL(url).pathname;
    if(path==='/api/health'&&errors++===0)return {ok:false,status:504,text:async()=>''};
    return fakeFetch({})(url,opts);
  };
  const gh=issuesApi(),messages=[];
  const result=await run({fetchImpl,api:gh.api,
    notify:async msg=>{messages.push(msg);return {sent:true}},wait:immediate,logger:log});
  assert.equal(result.status,'transient');
  assert.equal(gh.issues.length,0);
  assert.equal(messages.length,0);
});
test('an already open incident is not closed after only one successful scan',async()=>{
  const gh=issuesApi();
  await gh.api('POST','/issues',{title:INCIDENT_TITLE,body:'old'});
  let scanN=0;
  const fetchImpl=async(url,options)=>{
    const path=new URL(url).pathname;
    if(path==='/'){
      scanN++;
      if(scanN===2)return {status:503,ok:false,text:async()=>''};
    }
    return fakeFetch({})(url,options);
  };
  const messages=[];
  const result=await run({fetchImpl,api:gh.api,
    notify:async x=>{messages.push(x);return {sent:true}},wait:immediate,logger:log});
  assert.equal(result.status,'uncertain');
  assert.equal(gh.issues[0].state,'open');
  assert.equal(messages.length,0);
});
test('probe surfaces request timeouts without leaking stack trace or URLs',async()=>{
  const entry={name:'SQLite и хранилище',path:'/api/health',verify:()=>true};
  const outcome=await probe(entry,{fetchImpl:async()=>{const e=Error('secret');
    e.name='TimeoutError';throw e;}});
  assert.equal(outcome.ok,false);
  assert.equal(outcome.code,'timeout');
  assert.equal(JSON.stringify(outcome).includes('secret'),false);
  const issue=renderIssueBody([outcome],'2026-11-04T12:00:00Z');
  assert.match(issue,/timeout/);
  assert.doesNotMatch(issue,/secret/);
});
test('Telegram notifier is optional and never sends on missing secrets',async()=>{
  const sent=await telegram('test',{fetchImpl:async()=>{throw Error('unreachable')}});
  assert.deepEqual(sent,{sent:false,configured:false,code:'missing_both_secrets'});
});
test('GitHub workflow schedules deeper checks hourly and limits permissions',()=>{
  const text=fs.readFileSync(path.join(__dirname,'../.github/workflows/site-uptime.yml'),'utf8');
  assert.match(text,/cron: '17 \* \* \* \*'/);
  assert.match(text,/issues: write/);
  assert.match(text,/cancel-in-progress: false/);
  assert.match(text,/HM_MONITOR_TELEGRAM_TOKEN/);
  assert.match(text,/HM_MONITOR_CHAT_ID/);
  assert.match(text,/test_notification:/);
  assert.match(text,/if: \$\{\{ github.event_name == 'workflow_dispatch' && inputs.test_notification \}\}/);
  assert.match(text,/if: \$\{\{ github.event_name != 'workflow_dispatch' \|\| !inputs.test_notification \}\}/);
  assert.match(text,/Тест Telegram не пройден/);
  assert.doesNotMatch(text,/bot\d{6,}:/);
});

test('Telegram delivery can resume after the secrets are added without duplicating incidents',async()=>{
  const gh=issuesApi(),state={statuses:{'/api/health':503}};
  let enabled=false;
  const messages=[];
  const opts={
    api:gh.api,wait:immediate,logger:log,fetchImpl:fakeFetch(state),
    notify:async text=>{
      if(!enabled)return {sent:false,configured:false};
      messages.push(text);return {sent:true};
    },
  };
  const first=await run(opts);
  assert.equal(first.status,'down');
  assert.equal(first.notified,false);
  assert.equal(gh.issues.length,1);
  assert.match(gh.issues[0].body,/hm-telegram-alert:pending/);
  enabled=true;
  const second=await run(opts);
  assert.equal(second.status,'still_down');
  assert.equal(messages.length,1);
  assert.match(gh.issues[0].body,/hm-telegram-alert:sent/);
  assert.equal(gh.issues.length,1);
  await run(opts);
  assert.equal(messages.length,1,'must not send a repeated down alert once acknowledged');
  state.statuses={};
  const recovered=await run(opts);
  assert.equal(recovered.status,'recovered');
  assert.equal(messages.length,2);
  assert.match(messages[1],/восстановлен/);
});

test('two adjacent failures in three sweeps are confirmed, isolated scans are not',()=>{
  const pass=path=>({path,ok:true,code:'ok'});
  const fail=path=>({path,ok:false,code:'timeout'});
  const health='/api/health',qr='/p.html';
  const rows=confirmedFailures([fail(health),pass(qr)],[fail(health),fail(qr)],[pass(health),fail(qr)]);
  assert.deepEqual(rows.map(row=>row.path).sort(),[health,qr].sort());
  assert.equal(confirmedFailures([fail(health)],[pass(health)],[fail(health)]).length,0);
});
test('short QR downtime in adjacent scans creates one confirmed incident',async()=>{
  let hits=0;
  const fetchImpl=async(url,options)=>{
    if(new URL(url).pathname==='/p.html'&&++hits<=2)
      return {ok:false,status:503,text:async()=>''};
    return fakeFetch({})(url,options);
  };
  const gh=issuesApi();
  const result=await run({fetchImpl,api:gh.api,notify:async()=>({sent:false}),
    wait:immediate,logger:log});
  assert.equal(result.status,'down');
  assert.deepEqual(result.failures.map(row=>row.path),['/p.html']);
});

test('checkout errors are specific, not generic HTTP failures or successful purchases',async()=>{
  const results=await scan({fetchImpl:fakeFetch({
    statuses:{'/api/checkout-health':503},checkout:{status:'unverified',code:'no_stock'},
  })});
  const checkout=results.find(r=>r.path==='/api/checkout-health');
  assert.equal(checkout.ok,false);
  assert.equal(checkout.code,'checkout_no_stock');
  assert.ok(results.filter(r=>r.path!==checkout.path).every(r=>r.ok));
  const missing=await scan({fetchImpl:fakeFetch({statuses:{'/api/checkout-health':404}})});
  assert.equal(missing.find(r=>r.path===checkout.path).code,'checkout_endpoint_missing');
  const unknown=await scan({fetchImpl:fakeFetch({
    statuses:{'/api/checkout-health':503},checkout:{status:'degraded',code:'PRIVATE_DB_ERROR'},
  })});
  assert.equal(unknown.find(r=>r.path===checkout.path).code,'http_503');
  assert.equal(JSON.stringify(unknown).includes('PRIVATE_DB_ERROR'),false);
});
test('confirmed checkout-only issue identifies failed basket control, not a confirmed site outage',async()=>{
  const gh=issuesApi(),messages=[];
  const result=await run({fetchImpl:fakeFetch({
    statuses:{'/api/checkout-health':503},checkout:{status:'unverified',code:'no_stock'},
  }),api:gh.api,notify:async msg=>{messages.push(msg);return {sent:true};},wait:immediate,logger:log});
  assert.equal(result.status,'down');
  assert.equal(result.failures.length,1);
  assert.match(messages[0],/контроль корзины не пройден/i);
  assert.match(messages[0],/checkout_no_stock/);
  assert.doesNotMatch(messages[0],/сайт частично или полностью недоступен/);
});

test('Telegram delivery reports only safe failure categories without token, chat id or API body',async()=>{
  let called=0;
  const never=async()=>{called++;throw Error('must not fetch');};
  assert.equal((await telegram('test',{fetchImpl:never,chatId:'123'})).code,'missing_bot_token');
  assert.equal((await telegram('test',{fetchImpl:never,token:'private-token'})).code,'missing_chat_id');
  assert.equal(called,0);
  for(const [status,code] of [[400,'chat_or_request_invalid'],[401,'bot_token_invalid'],
    [403,'bot_blocked_or_forbidden'],[404,'bot_token_invalid'],[429,'telegram_rate_limit'],
    [503,'telegram_server_error']]){
    const result=await telegram('test',{token:'private-token',chatId:'123',
      fetchImpl:async()=>({ok:false,status,json:async()=>({ok:false,error_code:status,description:'PRIVATE API BODY'})})});
    assert.deepEqual(result,{sent:false,configured:true,code});
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|private-token|123/);
  }
  const timeout=await telegram('test',{token:'private-token',chatId:'123',
    fetchImpl:async()=>{const error=Error('private-token');error.name='TimeoutError';throw error;}});
  assert.equal(timeout.code,'telegram_timeout');
  const network=await telegram('test',{token:'private-token',chatId:'123',
    fetchImpl:async()=>{throw Error('private-token');}});
  assert.equal(network.code,'telegram_network_error');
  const success=await telegram('test',{token:'private-token',chatId:'123',
    fetchImpl:async()=>({ok:true,status:200,json:async()=>({ok:true})})});
  assert.deepEqual(success,{sent:true,configured:true,code:'ok'});
  assert.equal(telegramFailureCode({code:'private-token'}),'delivery_unconfirmed');
});
test('failed external delivery records a safe actionable reason and preserves the incident',async()=>{
  const gh=issuesApi(),warnings=[];
  const result=await run({fetchImpl:fakeFetch({statuses:{'/api/health':503}}),
    api:gh.api,wait:immediate,logger:{log(){},warn:s=>warnings.push(s)},
    notify:async()=>({sent:false,configured:false,code:'missing_chat_id'})});
  assert.equal(result.status,'down');
  assert.equal(gh.issues[0].state,'open');
  assert.match(gh.issues[0].body,/hm-telegram-alert:pending/);
  assert.match(warnings.join(' '),/missing_chat_id/);
});


test('healthy routine monitoring reads all six endpoints exactly once and never waits or notifies',async()=>{
  const gh=issuesApi(),hits=new Map(),waits=[];
  const result=await run({
    api:gh.api,
    fetchImpl:async(url,options)=>{
      const route=new URL(url).pathname;
      hits.set(route,(hits.get(route)||0)+1);
      return fakeFetch({})(url,options);
    },
    notify:async()=>assert.fail('healthy routine must not send an alert'),
    wait:async ms=>waits.push(ms),logger:log,
  });
  assert.equal(result.status,'healthy');
  assert.equal(hits.size,6);
  assert.ok([...hits.values()].every(count=>count===1));
  assert.deepEqual(waits,[]);
  assert.equal(gh.actions.length,1);
  assert.equal(gh.actions[0].method,'GET');
});
test('failed first sweep still checks all six endpoints three times; recovery retains three successful sweeps',async()=>{
  const gh=issuesApi(),hits=new Map(),waits=[],messages=[];
  const state={statuses:{'/api/checkout-health':503}};
  const opts={api:gh.api,fetchImpl:async(url,options)=>{
    const route=new URL(url).pathname;
    hits.set(route,(hits.get(route)||0)+1);
    return fakeFetch(state)(url,options);
  },notify:async text=>{messages.push(text);return {sent:true};},
    wait:async ms=>waits.push(ms),logger:log};
  assert.equal((await run(opts)).status,'down');
  assert.equal(hits.size,6);
  assert.ok([...hits.values()].every(count=>count===3));
  assert.deepEqual(waits,[7000,7000]);
  assert.equal(messages.length,1);
  hits.clear();waits.length=0;state.statuses={};
  assert.equal((await run(opts)).status,'recovered');
  assert.equal(hits.size,6);
  assert.ok([...hits.values()].every(count=>count===3));
  assert.deepEqual(waits,[7000,7000]);
  assert.equal(messages.length,2);
  assert.equal(gh.issues[0].state,'closed');
});
test('unavailable incident ledger cannot be mistaken for a healthy routine sweep',async()=>{
  let requests=0;
  await assert.rejects(run({
    api:async()=>{throw Error('incident ledger unavailable');},
    fetchImpl:async(url,opts)=>{requests++;return fakeFetch({})(url,opts);},
    notify:async()=>assert.fail('must not send a speculative alert'),
    wait:async()=>assert.fail('ledger error must propagate'),
    logger:log,
  }),/incident ledger unavailable/);
  assert.equal(requests,6);
});


test('existing healthy sweep logs only bounded timings and cached health, without extra requests',async()=>{
  const gh=issuesApi(),logs=[],hits=[];
  const health={status:'ok',checks:{database:'ok',storage:'ok'},probe_ms:12,
    sqlite_probe_ms:0,sqlite_probe_cached:true,sqlite_probe_age_ms:1500,
    sqlite_probe_timed_out:false,probe_storage_ms:21,storage_probe_cached:false,
    storage_probe_age_ms:10,storage_probe_timed_out:false,
    secret:'DO_NOT_LOG_RESPONSE',sqlite_probe_phase:'DO_NOT_LOG_PHASE'};
  const result=await run({api:gh.api,fetchImpl:async(url,opt)=>{
    const route=new URL(url).pathname;hits.push(route);
    if(route==='/api/health')return {ok:true,status:200,text:async()=>JSON.stringify(health)};
    return fakeFetch({})(url,opt);
  },notify:async()=>assert.fail('no alert expected'),wait:async()=>assert.fail('no extra sweep'),
  logger:{log:s=>logs.push(s),warn:s=>logs.push(s)}});
  assert.equal(result.status,'healthy');assert.equal(hits.length,6);
  assert.equal(new Set(hits).size,6);
  const rows=logs.filter(x=>x.startsWith('[monitor] timing '));
  assert.equal(rows.length,1);
  const report=JSON.parse(rows[0].slice('[monitor] timing '.length));
  assert.equal(report.attempt,1);assert.equal(report.probes.length,6);
  const sample=report.probes.find(x=>x.path==='/api/health');
  assert.equal(sample.ok,true);
  assert.ok(Number.isInteger(sample.duration_ms)&&sample.duration_ms>=0);
  assert.deepEqual(sample.health,{server_probe_ms:12,sqlite_ms:null,sqlite_cached:true,
    sqlite_age_ms:1500,sqlite_timed_out:false,storage_ms:21,storage_cached:false,
    storage_age_ms:10,storage_timed_out:false});
  assert.doesNotMatch(logs.join('\n'),/DO_NOT_LOG/);
});
test('invalid health timing types and missing cache flags never manufacture a measurement',async()=>{
  const row=await probe({name:'health',path:'/api/health',verify:()=>true},{
    fetchImpl:async()=>({ok:true,status:200,text:async()=>JSON.stringify({
      probe_ms:'private',probe_sqlite_ms:5,sqlite_probe_cached:'false',
      sqlite_probe_age_ms:-1,sqlite_probe_timed_out:'no',
      probe_storage_ms:999999999,storage_probe_cached:false,
      storage_probe_age_ms:99999999999,storage_probe_timed_out:true})}),
  });
  assert.deepEqual(row.health_timing,{server_probe_ms:null,sqlite_ms:null,sqlite_cached:null,
    sqlite_age_ms:null,sqlite_timed_out:null,storage_ms:null,storage_cached:false,
    storage_age_ms:null,storage_timed_out:true});
});
