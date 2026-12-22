'use strict';

// Independent public-site checks run by GitHub Actions, NOT by Amvera.
// No NPM packages, no access to production DB. GitHub Issues is the
// persistent incident ledger across scheduled workflow runs.
const BASE_URL = 'https://хвостмаркет.рф';
const INCIDENT_TITLE = '[Мониторинг] ХвостМаркет — сайт недоступен';
const PENDING_TELEGRAM = '<!-- hm-telegram-alert:pending -->';
const SENT_TELEGRAM = '<!-- hm-telegram-alert:sent -->';
const PROBES = [
  {name:'Сайт',path:'/',verify:(body)=>/<html/i.test(body) && /Хвост|Маркет/i.test(body)},
  {name:'SQLite и хранилище',path:'/api/health',
    verify:(body)=>{try{const data=JSON.parse(body);return data.status==='ok' &&
      data.checks?.database==='ok'&&data.checks?.storage==='ok';}catch(_){return false;}}},
  {name:'Каталог API',path:'/api/points',
    verify:(body)=>{try{return Array.isArray(JSON.parse(body).points);}catch(_){return false;}}},
  {name:'Контроль корзины (без заказа)',path:'/api/checkout-health',
    verify:(body)=>{try{const data=JSON.parse(body);return data.status==='ok'&&data.code==='ok';}catch(_){return false;}},
    failureCode:(body,status)=>{
      if(status===404)return 'checkout_endpoint_missing';
      try{
        const code=JSON.parse(body).code;
        return ['no_stock','sample_changed','invalid_price','pricing_mismatch','receipt_mismatch',
          'db_read_error','timeout','payment_not_configured'].includes(code)?'checkout_'+code:null;
      }catch(_){return null;}
    }},
  {name:'Telegram Mini App',path:'/miniapp.html',
    verify:(body)=>/<html/i.test(body) && body.includes('miniapp-work.js')},
  {name:'QR-карточка товара',path:'/p.html',
    verify:(body)=>/<html/i.test(body) && body.includes('Купить за 1 минуту') && body.includes('ХвостМаркет')},
];

function classify(error) {
  if (error && (error.name==='TimeoutError'||error.name==='AbortError')) return 'timeout';
  return 'network';
}
// Reuse existing public readiness responses. Log only a fixed set of
// bounded numbers and booleans, never bodies, headers, URLs or user fields.
function safeNumber(value,max){
  return typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=max?Math.round(value):null;
}
function safeBoolean(value){return typeof value==='boolean'?value:null;}
function readHealthTiming(text){
  try{
    const data=JSON.parse(text);
    if(!data||typeof data!=='object'||Array.isArray(data))return null;
    const sqliteCached=safeBoolean(data.sqlite_probe_cached),storageCached=safeBoolean(data.storage_probe_cached);
    return {
      server_probe_ms:safeNumber(data.probe_ms,60000),
      sqlite_ms:sqliteCached===false?safeNumber(data.probe_sqlite_ms,60000):null,
      sqlite_cached:sqliteCached,sqlite_age_ms:safeNumber(data.sqlite_probe_age_ms,604800000),
      sqlite_timed_out:safeBoolean(data.sqlite_probe_timed_out),
      storage_ms:storageCached===false?safeNumber(data.probe_storage_ms,60000):null,
      storage_cached:storageCached,storage_age_ms:safeNumber(data.storage_probe_age_ms,604800000),
      storage_timed_out:safeBoolean(data.storage_probe_timed_out),
    };
  }catch{return null;}
}
function logSweep(logger,attempt,results){
  // Paths come from the fixed monitoring configuration, not response data.
  logger.log('[monitor] timing '+JSON.stringify({attempt,probes:PROBES.map(entry=>{
    const row=results.find(r=>r.path===entry.path);
    return {path:entry.path,ok:row?.ok===true,duration_ms:safeNumber(row?.duration_ms,20000),
      ...(entry.path==='/api/health'?{health:row?.health_timing??null}:{})};
  })}));
}
async function probe(entry,{fetchImpl=fetch,origin=BASE_URL,now=Date.now}={}) {
  const start=now();
  try {
    const response=await fetchImpl(new URL(entry.path,origin),{
      method:'GET',headers:{Accept:'text/html, application/json','Cache-Control':'no-cache'},
      redirect:'follow',cache:'no-store',signal:AbortSignal.timeout(8000),
    });
    const status=response.status;
    let text='';
    try {text=(await response.text()).slice(0,150000);}catch(_){}
    const isOk=response.ok && entry.verify(text);
    return {name:entry.name,path:entry.path,ok:!!isOk,
      code:isOk?'ok':(entry.failureCode?.(text,status)||(response.ok?'invalid_content':'http_'+status)),
      duration_ms:Math.min(20000,Math.max(0,now()-start)),
      ...(entry.path==='/api/health'?{health_timing:readHealthTiming(text)}:{})};
  }catch(e){
    return {name:entry.name,path:entry.path,ok:false,code:classify(e),
      duration_ms:Math.min(20000,Math.max(0,now()-start))};
  }
}
async function scan(options={}) {
  return Promise.all(PROBES.map(x=>probe(x,options)));
}
function confirmedFailures(first,second,third=null) {
  // Confirm only adjacent failed scans, never an isolated transient response.
  const firstBad=new Set(first.filter(x=>!x.ok).map(x=>x.path));
  const secondBad=new Set(second.filter(x=>!x.ok).map(x=>x.path));
  const fromFirst=second.filter(x=>!x.ok&&firstBad.has(x.path));
  if(!third)return fromFirst;
  const seen=new Set(fromFirst.map(x=>x.path));
  const fromLast=third.filter(x=>!x.ok&&secondBad.has(x.path)&&!seen.has(x.path));
  return [...fromFirst,...fromLast];
}
function renderIssueBody(failures,checkedAt) {
  return [
    '## Внешняя проверка сайта ХвостМаркет',
    '',
    '**Сбой подтверждён двумя последовательными проверками из GitHub Actions с интервалом 7 секунд (три попытки).**',
    '',
    '**Обнаружен:** '+checkedAt,
    '',
    '| Проверка | Результат |',
    '|---|---|',
    ...failures.map(r=>'| '+r.name+' ('+r.path+') | '+r.code+' |'),
    '',
    'Проверьте Amvera → Логи приложения / Мониторинг / последние деплои.',
    'Контроль корзины проверяет один учтённый товар, цену и расчёт чека, без заказа и списаний. no_stock/sample_changed — проверка не выполнена, это не доказательство недоступности оплаты. endpoint_missing — проверьте развёртывание версии.',
    'Этот инцидент будет закрыт автоматически после трёх успешных проверок.',
    'Это внешний контроль из GitHub, а не диагностика непосредственно внутри Amvera.',
    '', PENDING_TELEGRAM,
  ].join('\n');
}
function incidentMessage(failures,issueUrl) {
  return [
    failures.every(x=>x.path==='/api/checkout-health')
      ?'⚠️ ХвостМаркет: контроль корзины не пройден'
      :'🔴 ХвостМаркет: сайт частично или полностью недоступен',
    'Проверка GitHub Actions дважды обнаружила ошибку:',
    ...failures.map(x=>'• '+x.name+': '+x.code),
    failures.some(x=>x.code==='checkout_no_stock'||x.code==='checkout_sample_changed')
      ?'Нет стабильного учтённого остатка для теста; это не подтверждает сбой оплаты.':'',
    failures.some(x=>x.code==='checkout_endpoint_missing')
      ?'Проверьте, развёрнута ли версия с новым диагностическим маршрутом.':'',
    'Проверьте Amvera и последние обновления.',
    issueUrl ? 'Инцидент: '+issueUrl : '',
  ].filter(Boolean).join('\n');
}
function recoveredMessage(issueUrl,minutes) {
  return [
    '🟢 ХвостМаркет: сайт восстановлен',
    'Сайт, база, каталог, контроль корзины, QR-карточка и Mini App проходят три последовательные проверки.',
    Number.isFinite(minutes)?'Оценка длительности: '+minutes+' мин.':'',
    issueUrl?'История инцидента: '+issueUrl:'',
  ].filter(Boolean).join('\n');
}
function createApi({fetchImpl=fetch,token,repo}) {
  if(!token||!repo||!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo))
    throw Error('GitHub token or repository unavailable');
  return async(method,path,body)=>{
    const url='https://api.github.com/repos/'+repo+path;
    const response=await fetchImpl(url,{
      method,headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json',
        'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json',
        'User-Agent':'HvostMarketUptimeMonitor'},
      ...(body?{body:JSON.stringify(body)}:{}),
      signal:AbortSignal.timeout(15000),
    });
    if(!response.ok)throw Error('GitHub API '+method+' failed: HTTP '+response.status);
    if(response.status===204)return {};
    return response.json();
  };
}
async function findOpenIncident(api) {
  const items=await api('GET','/issues?state=open&per_page=100');
  return items.find(x=>x.title===INCIDENT_TITLE && !x.pull_request) || null;
}
async function telegram(text,{fetchImpl=fetch,token='',chatId=''}={}) {
  if(!token||!chatId)return {sent:false,configured:false,
    code:!token&&!chatId?'missing_both_secrets':!token?'missing_bot_token':'missing_chat_id'};
  try {
    const response=await fetchImpl('https://api.telegram.org/bot'+token+'/sendMessage',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({chat_id:chatId,text,disable_web_page_preview:true}),
      signal:AbortSignal.timeout(10000),
    });
    const result=await response.json().catch(()=>({}));
    if(response.ok&&result.ok)return {sent:true,configured:true,code:'ok'};
    // Fixed codes only: never print token, destination ID, URL or API body.
    const status=Number(result.error_code||response.status);
    const code=status===401||status===404?'bot_token_invalid':
      status===403?'bot_blocked_or_forbidden':
      status===400?'chat_or_request_invalid':
      status===429?'telegram_rate_limit':
      status>=500&&status<600?'telegram_server_error':'telegram_rejected';
    return {sent:false,configured:true,code};
  }catch(error) {
    return {sent:false,configured:true,code:
      error?.name==='TimeoutError'||error?.name==='AbortError'?'telegram_timeout':'telegram_network_error'};
  }
}
function telegramFailureCode(result){
  const safe=['missing_both_secrets','missing_bot_token','missing_chat_id','bot_token_invalid',
    'bot_blocked_or_forbidden','chat_or_request_invalid','telegram_rate_limit',
    'telegram_server_error','telegram_rejected','telegram_timeout','telegram_network_error'];
  return safe.includes(result?.code)?result.code:'delivery_unconfirmed';
}
async function run({fetchImpl=fetch,api,notify,wait=ms=>new Promise(r=>setTimeout(r,ms)),
  logger=console,now=()=>new Date(),origin=BASE_URL}={}) {
  if(typeof api!=='function')throw Error('GitHub Issues API is required');
  if(typeof notify!=='function')throw Error('Telegram notifier is required');
  const first=await scan({fetchImpl,origin});
  logSweep(logger,1,first);
  // A routine, healthy sweep needs no repeated reads of the site's SQLite,
  // catalog or synthetic checkout. Only a failure or an open incident needs
  // the existing three-sweep confirmation/recovery protocol.
  const existing=await findOpenIncident(api);
  if(!existing&&first.every(result=>result.ok)){
    logger.log('All six public endpoints healthy (routine sweep)');
    return {status:'healthy'};
  }
  await wait(7000);
  const second=await scan({fetchImpl,origin});
  logSweep(logger,2,second);
  await wait(7000);
  const third=await scan({fetchImpl,origin});
  logSweep(logger,3,third);
  const failures=confirmedFailures(first,second,third);
  const checkedAt=now().toISOString();

  if(failures.length) {
    if(existing) {
      // If the GitHub Telegram secret was missing at first detection, deliver
      // the still-open incident after credentials are configured, at most once.
      if(String(existing.body||'').includes(PENDING_TELEGRAM)) {
        const notification=await notify(incidentMessage(failures,existing.html_url));
        if(notification.sent)await api('PATCH','/issues/'+existing.number,{
          body:String(existing.body).replace(PENDING_TELEGRAM,SENT_TELEGRAM)});
        else logger.warn('Telegram delivery pending: '+telegramFailureCode(notification));
      }
      logger.log('Site remains unavailable. Open incident #'+existing.number+
        '; checks failed: '+failures.map(x=>x.name).join(', '));
      return {status:'still_down',incident:existing.number,failures};
    }
    const incident=await api('POST','/issues',{
      title:INCIDENT_TITLE,
      body:renderIssueBody(failures,checkedAt),
    });
    logger.log('Opened site outage incident #'+incident.number);
    const notification=await notify(incidentMessage(failures,incident.html_url));
    if(notification.sent)await api('PATCH','/issues/'+incident.number,{
      body:String(incident.body||'').replace(PENDING_TELEGRAM,SENT_TELEGRAM)});
    else logger.warn('Telegram delivery pending: '+telegramFailureCode(notification)+'; incident remains recorded.');
    return {status:'down',incident:incident.number,failures,notified:notification.sent};
  }
  // A single successful scan cannot override an open incident; all three
  // must be fully healthy. On transient errors, keep the incident open but do
  // not create another alert.
  const fullyHealthy=[first,second,third].every(attempt=>attempt.every(x=>x.ok));
  if(existing && fullyHealthy) {
    await api('POST','/issues/'+existing.number+'/comments',{
      body:'✅ Сайт восстановлен: главная, SQLite, каталог, контроль корзины, QR и Mini App проверены трижды. '+checkedAt,
    });
    await api('PATCH','/issues/'+existing.number,{state:'closed',state_reason:'completed'});
    const age=Date.parse(existing.created_at);
    const minutes=Number.isFinite(age)?Math.max(1,Math.round((now().getTime()-age)/60000)):null;
    logger.log('Closed recovered incident #'+existing.number);
    const notification=String(existing.body||'').includes(PENDING_TELEGRAM)
      ? {sent:false} : await notify(recoveredMessage(existing.html_url,minutes));
    if(!notification.sent)logger.warn('Recovery Telegram notification was not sent: '+
      (String(existing.body||'').includes(PENDING_TELEGRAM)?'original_alert_not_delivered':telegramFailureCode(notification)));
    return {status:'recovered',incident:existing.number,notified:notification.sent};
  }
  if(existing) {
    logger.warn('Transient probe errors; preserving open incident #'+existing.number);
    return {status:'uncertain',incident:existing.number};
  }
  if(!fullyHealthy) {
    logger.warn('Transient probe errors. No incident: failure not confirmed twice.');
    return {status:'transient'};
  }
  logger.log('All six public endpoints healthy (three consecutive sweeps)');
  return {status:'healthy'};
}
async function main() {
  const token=process.env.GH_MONITOR_TOKEN||'';
  const repo=process.env.GH_MONITOR_REPOSITORY||'';
  const api=createApi({token,repo});
  const notify=(message)=>telegram(message,{
    token:process.env.HM_MONITOR_TELEGRAM_TOKEN||'',
    chatId:process.env.HM_MONITOR_CHAT_ID||'',
  });
  const result=await run({api,notify});
  // One failed run surfaces a new incident; subsequent checks do not spam
  // GitHub workflow-failure emails. The open issue remains the source of truth.
  if(result.status==='down')process.exitCode=1;
}
if(require.main===module)main().catch(e=>{
  // Never log secrets, private response bodies, or arbitrary URLs.
  console.error('[monitor] Check failed:',e.message.replace(/Bearer\s+\S+/g,'Bearer [redacted]'));
  process.exitCode=1;
});
module.exports={PROBES,INCIDENT_TITLE,probe,scan,confirmedFailures,createApi,findOpenIncident,
  run,telegram,telegramFailureCode,renderIssueBody,incidentMessage,recoveredMessage};
