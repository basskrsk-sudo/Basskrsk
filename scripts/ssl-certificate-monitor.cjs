'use strict';
// Check only the public TLS handshake (no order, HTTP request or database read).
const tls=require('node:tls'),fs=require('node:fs'),{domainToASCII}=require('node:url');
const {createApi,telegram,telegramFailureCode}=require('./site-uptime-monitor');
const {binding}=require('./autodevops-max-notice.cjs');
const {ROUTE,sign}=require('../server/autodevops-max-relay.cjs');
const DOMAINS=Object.freeze({main:'хвостмаркет.рф',legacy:'тайга-корм.рф'});
const DAY=86400000,REPO='basskrsk-sudo/Basskrsk',THRESHOLDS=[1,3,7,14,30];
const title=domain=>'[Мониторинг SSL] '+DOMAINS[domain];
function stage(until,now){return THRESHOLDS.find(n=>Math.ceil((until-now)/DAY)<=n)??null;}
function probe(domain,{connect=tls.connect,clock=Date.now,timeoutMs=8000}={}){
 if(!Object.hasOwn(DOMAINS,domain))throw Error('unknown domain');
 const host=domainToASCII(DOMAINS[domain]);
 return new Promise(resolve=>{
  let socket,timer,finished=false;
  function done(status,code,expiresAt=null,issuer=null){
   if(finished)return;finished=true;clearTimeout(timer);socket?.destroy();
   resolve({domain,status,code,expiresAt,issuer});
  }
  timer=setTimeout(()=>done('unreachable','timeout'),timeoutMs);
  try{
   socket=connect({host,port:443,servername:host,rejectUnauthorized:true});
   socket.once('error',e=>{
    const invalid=/CERT|TLS_CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|DEPTH_ZERO/.test(String(e?.code||''));
    done(invalid?'invalid':'unreachable',invalid?'certificate_rejected':'connection_failed');
   });
   socket.once('secureConnect',()=>{
    try{
     if(socket.authorized!==true)return done('invalid','certificate_rejected');
     const c=socket.getPeerCertificate(),until=Date.parse(c.valid_to),now=clock();
     if(!Number.isFinite(until)||until<=now)return done('invalid','invalid_expiry');
     const issuer=c.issuer?.CN||c.issuer?.O;
     done(stage(until,now)===null?'healthy':'expiring','ok',new Date(until).toISOString(),
      typeof issuer==='string'?issuer.replace(/[^ \p{L}\p{N}.,()_-]/gu,'').slice(0,120):null);
    }catch{done('invalid','certificate_unreadable');}
   });
  }catch{done('unreachable','connection_failed');}
 });
}
function line(r,now){
 return DOMAINS[r.domain]+': '+(r.status==='healthy'||r.status==='expiring'
  ?Math.max(0,Math.ceil((Date.parse(r.expiresAt)-now)/DAY))+' дн. до '+r.expiresAt.slice(0,10)+' UTC'
  :r.status==='invalid'?'TLS-сертификат не прошёл проверку':'TLS-подключение не подтверждено');
}
function alertKey(r,now){return r.status==='expiring'?'expiring:'+r.expiresAt+':'+stage(Date.parse(r.expiresAt),now):r.status;}
function body(r,now){
 return ['## Контроль TLS ХвостМаркет',line(r,now),'Проверяется фактический HTTPS-сертификат, а не срок регистрации домена.',
 'Проверьте сертификат у обслуживающего провайдера.','Пороги: 30, 14, 7, 3 и 1 день. Повтор на том же пороге не отправляется.',
 '<!-- hm-ssl-stage:'+alertKey(r,now)+' -->'].join('\n\n');
}
async function openIssues(api){
 const all=[];
 for(let page=1;page<=10;page++){
  const rows=await api('GET','/issues?state=open&per_page=100&page='+page);
  if(!Array.isArray(rows))throw Error('issue listing failed');
  all.push(...rows.filter(x=>!x.pull_request&&Object.keys(DOMAINS).some(d=>x.title===title(d))));
  if(rows.length<100)return all;
 }
 throw Error('issue listing incomplete');
}
async function run({api,notify,results,now=Date.now(),logger=console}){
 const issues=await openIssues(api),alerts=[],numbers=[];
 for(const r of results){
  const found=issues.find(x=>x.title===title(r.domain));
  if(r.status==='healthy'){
   if(found){await api('POST','/issues/'+found.number+'/comments',{body:'✅ '+line(r,now)+'; TLS проверен успешно.'});
    await api('PATCH','/issues/'+found.number,{state:'closed',state_reason:'completed'});}
   continue;
  }
  const key='<!-- hm-ssl-stage:'+alertKey(r,now)+' -->';
  if(found&&String(found.body||'').includes(key))continue;
  // Persist the threshold before sending, so re-runs do not send duplicates.
  const issue=found?await api('PATCH','/issues/'+found.number,{body:body(r,now)}):
   await api('POST','/issues',{title:title(r.domain),body:body(r,now)});
  if(!Number.isInteger(issue?.number))throw Error('issue update unconfirmed');
  numbers.push(issue.number);
  alerts.push({domain:r.domain,status:r.status,expiresAt:r.expiresAt});
 }
 if(!alerts.length)return {alerts:0,delivery:'none'};
 let delivery='unconfirmed';
 try{const response=await notify(alerts);if(['max','telegram','unconfirmed'].includes(response))delivery=response;}catch{}
 for(const number of numbers)await api('POST','/issues/'+number+'/comments',{body:'Канал уведомления: '+delivery+'. Повтор на этом пороге не выполняется.'});
 logger.log('SSL alerts: '+alerts.length+'; delivery: '+delivery);
 return {alerts:alerts.length,delivery};
}
function allowed(env){
 return env.GITHUB_REPOSITORY===REPO&&env.GITHUB_REF==='refs/heads/main'&&
  env.GITHUB_WORKFLOW_REF===REPO+'/.github/workflows/ssl-certificates.yml@refs/heads/main'&&
  ['schedule','push','workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)&&env.GITHUB_RUN_ATTEMPT==='1'&&
  /^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID||'');
}
async function notifyMax(checks,env,{fetchImpl=fetch,now=Date.now}={}){
 if(!allowed(env))return false;
 try{
  const p={version:2,runId:env.GITHUB_RUN_ID,issuedAt:now(),reviewer:binding(env.RESERVE_CLUB_BINDING),checks};
  const sig=sign(p,env.RESERVE_MAIN_MAX_WEBHOOK_SECRET);
  const r=await fetchImpl(new URL(ROUTE,'https://хвостмаркет.рф'),{
   method:'POST',redirect:'error',headers:{'Content-Type':'application/json','X-HM-AutoDevOps-Signature':sig},
   body:JSON.stringify(p),signal:AbortSignal.timeout(18000)});
  if(r.status!==200)return false;
  const receipt=await r.json();return receipt?.ok===true&&receipt.delivery==='confirmed'&&Object.keys(receipt).length===2;
 }catch{return false;}
}
async function main(){
 const results=await Promise.all(Object.keys(DOMAINS).map(d=>probe(d)));
 const now=Date.now();
 for(const r of results)console.log(JSON.stringify({domain:DOMAINS[r.domain],status:r.status,expiresAt:r.expiresAt,issuer:r.issuer,code:r.code}));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '\n### TLS: проверка фактических сертификатов\n'+results.map(r=>'- '+line(r,now)).join('\n')+'\n');
 if(process.argv.includes('--probe-only'))return;
 const env=process.env;
 if(!allowed(env))throw Error('untrusted monitor invocation');
 const api=createApi({token:env.GH_MONITOR_TOKEN,repo:env.GH_MONITOR_REPOSITORY});
 const result=await run({api,results,now,notify:async checks=>{
  if(await notifyMax(checks,env))return 'max';
  const notice=['⚠️ ХвостМаркет · SSL-сертификаты',...checks.map(r=>line(r,now)),
   'Проверьте HTTPS для старых и новых QR-кодов.','С уважением, команда ХвостМаркет'].join('\n');
  const sent=await telegram(notice,{token:env.HM_MONITOR_TELEGRAM_TOKEN,chatId:env.HM_MONITOR_CHAT_ID});
  if(!sent.sent)console.warn('SSL Telegram fallback: '+telegramFailureCode(sent));
  return sent.sent?'telegram':'unconfirmed';
 }});
 if(result.alerts&&result.delivery==='unconfirmed')process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('SSL monitor failed');process.exitCode=1;});
module.exports={DOMAINS,stage,probe,run,allowed,notifyMax};
