'use strict';
// A single-purpose signed notification relay. No user-supplied message, group,
// payment, order, bot command or webhook subscription is accepted.
const crypto=require('node:crypto'),fs=require('node:fs/promises'),path=require('node:path');
const {sendJson,readBinaryBody}=require('./http-utils');
const {createPrivateTransport}=require('../scripts/reserve-club-max-ingress.cjs');
const ROUTE='/api/max/autodevops-notice',DOMAIN='hvostmarket-autodevops-notice-v1',TTL=300000;
const STATES=Object.freeze({
 ready:'✅ Версия на Amvera подтверждена. База, хранилище и готовность оформления покупок проверены.',
 readiness_unconfirmed:'⚠️ Новая версия на Amvera подтверждена, но готовность оформления покупок или хранилища не подтверждена.',
 revision_unconfirmed:'⚠️ Доставка ожидаемой версии на Amvera не подтверждена. Это не доказательство сбоя сайта.',
 unknown:'⚠️ Автоматическая проверка релиза Amvera не завершена или результат недоступен.'
});
const exact=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys;
const id=(v,positive=false)=>typeof v==='string'&&/^-?[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v))&&(!positive||Number(v)>0);
const runId=v=>typeof v==='string'&&/^[1-9]\d{0,19}$/.test(v);
const strong=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{32,256}$/.test(s);
const SSL_DOMAINS=Object.freeze({main:'хвостмаркет.рф',legacy:'тайга-корм.рф'});
const DAY=86400000;
function validSsl(p,now){
 return exact(p,'checks,issuedAt,reviewer,runId,version')&&p.version===2&&runId(p.runId)&&
  Number.isSafeInteger(p.issuedAt)&&p.issuedAt>=now-TTL&&p.issuedAt<=now+30000&&
  exact(p.reviewer,'botId,chatId,userId')&&id(p.reviewer.chatId)&&id(p.reviewer.userId,true)&&
  id(p.reviewer.botId,true)&&p.reviewer.userId!==p.reviewer.botId&&
  Array.isArray(p.checks)&&p.checks.length>=1&&p.checks.length<=2&&
  new Set(p.checks.map(c=>c?.domain)).size===p.checks.length&&p.checks.every(c=>{
   if(!exact(c,'domain,expiresAt,status')||typeof c.domain!=='string'||!Object.hasOwn(SSL_DOMAINS,c.domain))return false;
   if(c.status==='invalid'||c.status==='unreachable')return c.expiresAt===null;
   if(c.status!=='expiring'||typeof c.expiresAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(c.expiresAt))return false;
   const until=Date.parse(c.expiresAt);
   return Number.isFinite(until)&&new Date(until).toISOString()===c.expiresAt&&until>=p.issuedAt-TTL&&until<=p.issuedAt+30*DAY;
  });
}
function valid(p,now){
 if(p?.version===2)return validSsl(p,now);
 return exact(p,'issuedAt,reviewer,runId,sha,state,version')&&p.version===1&&runId(p.runId)&&
  typeof p.sha==='string'&&/^[a-f0-9]{40}$/.test(p.sha)&&typeof p.state==='string'&&Object.hasOwn(STATES,p.state)&&
  Number.isSafeInteger(p.issuedAt)&&p.issuedAt>=now-TTL&&p.issuedAt<=now+30000&&
  exact(p.reviewer,'botId,chatId,userId')&&id(p.reviewer.chatId)&&id(p.reviewer.userId,true)&&
  id(p.reviewer.botId,true)&&p.reviewer.userId!==p.reviewer.botId;
}
// Check the signature format before reading; this endpoint never uses the
// generic 22 MB JSON parser. Authenticity is verified after bounded parsing.
async function parseRequest(req,read=readBinaryBody){
 const sig=req.headers?.['x-hm-autodevops-signature'];
 const type=req.headers?.['content-type'];
 function fail(statusCode,message){
  req.resume?.();
  throw Object.assign(Error(message),{statusCode});
 }
 if(typeof sig!=='string'||!/^[a-f0-9]{64}$/.test(sig))fail(401,'unauthorized');
 if(typeof type!=='string'||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type))fail(415,'unsupported_content_type');
 const raw=await read(req,2048);
 if(!Buffer.isBuffer(raw)||raw.length>2048)fail(413,'body_limit');
 try{return JSON.parse(raw.toString('utf8'));}catch{fail(400,'invalid_json');}
}
function sign(p,secret){
 if(!strong(secret))throw Error('relay_secret_unavailable');
 const key=crypto.createHmac('sha256',secret).update(p.version===2?'hvostmarket-ssl-notice-v2':DOMAIN).digest();
 if(p.version===2)return crypto.createHmac('sha256',key).update(JSON.stringify([p.version,p.runId,p.issuedAt,p.checks,
  p.reviewer.chatId,p.reviewer.userId,p.reviewer.botId])).digest('hex');
 return crypto.createHmac('sha256',key).update(JSON.stringify([p.version,p.runId,p.sha,p.state,p.issuedAt,
  p.reviewer.chatId,p.reviewer.userId,p.reviewer.botId])).digest('hex');
}
function authorized(p,sig,env){
 if(typeof sig!=='string'||!/^[a-f0-9]{64}$/.test(sig))return false;
 return [env.RESERVE_MAIN_MAX_WEBHOOK_SECRET,env.MAX_WEBHOOK_SECRET].filter(strong).some(secret=>
  crypto.timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(sign(p,secret),'hex')));
}
function render(p){
 if(p.version===2)return ['⚠️ ХвостМаркет · Контроль SSL-сертификатов',
  ...p.checks.map(c=>SSL_DOMAINS[c.domain]+': '+(c.status==='expiring'
    ?'до окончания '+Math.max(0,Math.ceil((Date.parse(c.expiresAt)-p.issuedAt)/DAY))+' дн. ('+c.expiresAt.slice(0,10)+' UTC)'
    :c.status==='invalid'?'TLS-сертификат не прошёл проверку':'TLS-подключение не подтверждено')),
  'Проверьте сертификат на фактической точке входа. Старые QR-коды должны оставаться доступными.',
  'https://github.com/basskrsk-sudo/Basskrsk/actions/runs/'+p.runId,
  'С уважением, команда ХвостМаркет'].join('\n');
 return ['ХвостМаркет · AutoDevOps',STATES[p.state],'Коммит: '+p.sha.slice(0,12),
  'https://github.com/basskrsk-sudo/Basskrsk/actions/runs/'+p.runId,
  'Реальные платежи не проверялись.','С уважением, команда ХвостМаркет'].join('\n');
}
// Exclusive persistent claim before the network send. An uncertain delivery
// never triggers a retry. Cleanup is opportunistic, bounded and outside TTL.
async function claimRun(dir,run,now=Date.now()){
 if(!runId(run))throw Error('invalid_run');
 await fs.mkdir(dir,{recursive:true,mode:0o700});
 const name='run-'+run,marker=path.join(dir,name);
 try{await fs.writeFile(marker,'1',{flag:'wx',mode:0o600});}
 catch(e){if(e.code==='EEXIST')return false;throw e;}
 try{
  let scanned=0;
  for await(const entry of await fs.opendir(dir)){
   if(++scanned>32)break;
   if(!entry.isFile()||entry.name===name||!/^run-[1-9]\d{0,19}$/.test(entry.name))continue;
   const file=path.join(dir,entry.name);
   try{if((await fs.stat(file)).mtimeMs<now-86400000)await fs.unlink(file);}catch{}
  }
 }catch{}
 return true;
}
function makeRelay({env=process.env,clock=Date.now,
 moderator=chat=>require('./routes-partner-club').isMaxClubModerator(chat),
 claim=run=>claimRun(path.join(env.DATA_DIR||path.join(__dirname,'..','data'),'autodevops-notice'),run),
 makeTransport=createPrivateTransport}={}){
 return async function(req,res,ctx){
  res.setHeader('Cache-Control','no-store');
  const reply=(code,delivery)=>sendJson(res,code,{ok:delivery==='confirmed',delivery});
  const p=ctx?.body;
  if(!valid(p,clock())||!authorized(p,req.headers?.['x-hm-autodevops-signature'],env))
   return reply(401,'unauthorized');
  try{
   if(!await moderator(p.reviewer.chatId))return reply(403,'moderator_unconfirmed');
   const transport=makeTransport({token:env.MAX_BOT_TOKEN,reviewer:p.reviewer});
   if(!await claim(p.runId))return reply(409,'duplicate_unconfirmed');
   // The existing private MAX transport verifies the bot and active dialog
   // against all three signed identity fields before attempting the send.
   return await transport.deliver({text:render(p)})===true?reply(200,'confirmed'):reply(503,'delivery_unconfirmed');
  }catch{return reply(503,'relay_unconfirmed');}
 };
}
function registerAutoDevOpsRelay(router,options){router.post(ROUTE,makeRelay(options));}
module.exports={ROUTE,STATES,valid,sign,authorized,render,claimRun,makeRelay,registerAutoDevOpsRelay,parseRequest};
