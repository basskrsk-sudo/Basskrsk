'use strict';
// Private operational status only. No partner groups, customer data or payments.
// Existing private MAX transport verifies the bot and dialog on every send.
const fs=require('node:fs');
const {createPrivateTransport}=require('./reserve-club-max-ingress.cjs');
const REPO='basskrsk-sudo/Basskrsk';
const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const safeId=(v,positive=false)=>typeof v==='string'&&/^-?[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v))&&(!positive||Number(v)>0);
function binding(raw){
 const b=JSON.parse(raw);
 if(!b||Object.keys(b).sort().join(',')!=='groups,reviewer'||
    !b.reviewer||Object.keys(b.reviewer).sort().join(',')!=='botId,chatId,userId'||
    !b.groups||Object.keys(b.groups).sort().join(',')!=='max,telegram')throw Error('binding');
 const r=b.reviewer;
 if(!safeId(r.chatId)||!safeId(r.userId,true)||!safeId(r.botId,true)||r.userId===r.botId||
    !safeId(b.groups.max)||!safeId(b.groups.telegram)||Number(b.groups.max)>=0||Number(b.groups.telegram)>=0||
    r.chatId===b.groups.max)throw Error('binding');
 return r;
}
function allowed(env){
 return env.GITHUB_REPOSITORY===REPO&&env.GITHUB_REF==='refs/heads/main'&&
  env.GITHUB_WORKFLOW_REF===REPO+'/.github/workflows/amvera-release-confirmation.yml@refs/heads/main'&&
  env.GITHUB_EVENT_NAME==='push'&&env.GITHUB_RUN_ATTEMPT==='1'&&sha(env.GITHUB_SHA)&&
  typeof env.GITHUB_RUN_ID==='string'&&/^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID);
}
function reportState(r){
 if(!r||typeof r!=='object'||Array.isArray(r)||typeof r.expectedFingerprint!=='string'||
    !/^[a-f0-9]{64}$/.test(r.expectedFingerprint)||typeof r.deployed!=='boolean'||typeof r.ready!=='boolean'||
    !Number.isInteger(r.liveRequests)||r.liveRequests<1||r.liveRequests>6||
    r.paymentsCreated!==0||r.actualPaymentVerified!==false||r.readinessRequests!==(r.deployed?1:0)||
    (r.ready&&(!r.deployed||r.reason!=='confirmed')))return 'unknown';
 return r.ready?'ready':r.deployed?'readiness_unconfirmed':'revision_unconfirmed';
}
function render(env,r){
 const labels={
  ready:'✅ Версия на Amvera подтверждена. База, хранилище и готовность оформления покупок проверены.',
  readiness_unconfirmed:'⚠️ Новая версия на Amvera подтверждена, но готовность оформления покупок или хранилища не подтверждена.',
  revision_unconfirmed:'⚠️ Доставка ожидаемой версии на Amvera не подтверждена. Это не доказательство сбоя сайта.',
  unknown:'⚠️ Автоматическая проверка релиза Amvera не завершена или результат недоступен.'
 };
 return ['ХвостМаркет · AutoDevOps',labels[reportState(r)],'Коммит: '+env.GITHUB_SHA.slice(0,12),
  'https://github.com/'+REPO+'/actions/runs/'+env.GITHUB_RUN_ID,
  'Реальные платежи не проверялись.','С уважением, команда ХвостМаркет'].join('\n');
}
async function notify(env,r,makeTransport=createPrivateTransport){
 if(!allowed(env))return 'skipped';
 try{
  const reviewer=binding(env.RESERVE_CLUB_BINDING);
  const transport=makeTransport({token:env.RESERVE_MAX_BOT_TOKEN,reviewer});
  // One attempt. No retries on ambiguous acceptance; no send on reruns.
  return await transport.deliver({text:render(env,r)})===true?'confirmed':'unconfirmed';
 }catch{return 'unconfirmed';}
}
async function main(){
 let r=null;
 try{
  const file=process.env.HM_RELEASE_REPORT;
  if(file&&fs.statSync(file).size<=4096)r=JSON.parse(fs.readFileSync(file,'utf8'));
 }catch{}
 const status=await notify(process.env,r);
 console.log('AutoDevOps private MAX notice: '+status);
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '\nPrivate MAX notification: '+status+'. No retry on ambiguous delivery.\n');
 if(status==='unconfirmed')process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('AutoDevOps private notification unavailable');process.exitCode=1;});
module.exports={allowed,binding,reportState,render,notify};
