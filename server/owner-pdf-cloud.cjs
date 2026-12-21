'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {MAX_REQUEST,MAX_PDF,projectReport,parseApproved,pageCount}=require('./owner-pdf-contract.cjs');
const {normalizeCloudExpenses}=require('./owner-pdf-expenses.cjs');
const IAM='https://iam.api.cloud.yandex.net/iam/v1/tokens';
const ID=/^[a-z0-9]{20}$/;
const TAG=/^owner-pdf-v[1-9]\d{0,7}$/;
const forbiddenAccounts=new Set(['aje0incu0mskuknm4jf0','aje72hustortsrgjrk88']);
function error(code,message='Облачный PDF временно недоступен. Повторите позднее.'){
  return Object.assign(Error(message),{code,publicMessage:true});
}
function monthAt(ms){return new Date(ms+3*3600000).toISOString().slice(0,7);}
const COMPACT_NAME='HM_OWNER_PDF_CONFIG';
const MAX_COMPACT_JSON_BYTES=40000;
const MAX_COMPACT_VALUE_BYTES=54000;
const DEFAULT_CONNECTION=Object.freeze({
  function_id:'d4efheiubajqjon8ie24',
  version_tag:'owner-pdf-v1',
  service_account_id:'aje57ev86nf6p6fihdh3',
  monthly_limit:30
});
const CONFIG_FIELDS=Object.freeze({
  function_id:'HM_OWNER_PDF_FUNCTION_ID',
  version_tag:'HM_OWNER_PDF_VERSION_TAG',
  service_account_id:'HM_OWNER_PDF_SA_ID',
  monthly_limit:'HM_OWNER_PDF_MONTHLY_LIMIT'
});
const CONFIG_KEYS=new Set(['mode','approved_month','approved_labels','weekly_pdf',...Object.keys(CONFIG_FIELDS)]);
const validMonth=x=>typeof x==='string'&&/^\d{4}-(0[1-9]|1[0-2])$/.test(x);
function configError(){
  return error('OWNER_PDF_CONFIG','Проверьте HM_OWNER_PDF_CONFIG: значение local или код из MAX, месяц, разрешённые названия и лимит до 30 вызовов.');
}
function validField(name,value){
  if(name==='monthly_limit')return Number.isInteger(value)&&value>=1&&value<=30;
  if(typeof value!=='string')return false;
  if(name==='version_tag')return TAG.test(value);
  return ID.test(value)&&(name!=='service_account_id'||!forbiddenAccounts.has(value));
}
// Amvera rejects quotation marks and exclamation marks in environment
// values. Keep a plain mode prefix and canonical unpadded base64url for
// the non-secret settings. Only an operator may enable cloud mode.
function decodeCompactValue(raw){
  if(typeof raw!=='string'||!raw.length||Buffer.byteLength(raw)>MAX_COMPACT_VALUE_BYTES)throw configError();
  if(raw==='local')return {mode:'local'};
  const match=/^(local|cloud)_([A-Za-z0-9_-]+)$/.exec(raw);
  if(match){
    const [,mode,encoded]=match,bytes=Buffer.from(encoded,'base64url');
    if(raw!==mode+'_'+bytes.toString('base64url')||bytes.length>MAX_COMPACT_JSON_BYTES)throw configError();
    let payload;
    try{payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw configError();}
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.hasOwn(payload,'mode'))throw configError();
    return {...payload,mode};
  }
  // Accept the original JSON format for backward compatibility only.
  if(Buffer.byteLength(raw)>MAX_COMPACT_JSON_BYTES)throw configError();
  try{return JSON.parse(raw);}catch{throw configError();}
}
// The compact object, when present, is authoritative. Never borrow old
// approval, mode or target settings from the legacy environment; invalid or
// incomplete cloud configuration must fail closed, not start a local PDF.
// The key and existing DATA_DIR stay outside the non-secret JSON.
function resolveSettings(env){
  if(!Object.hasOwn(env,COMPACT_NAME))return {settings:env,compact:false};
  const c=decodeCompactValue(env[COMPACT_NAME]);
  if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).some(k=>!CONFIG_KEYS.has(k))||
     !['local','cloud'].includes(c.mode))throw configError();
  if(Object.hasOwn(c,'approved_month')&&!validMonth(c.approved_month))throw configError();
  if(Object.hasOwn(c,'approved_labels')){
    try{parseApproved(JSON.stringify(c.approved_labels));}catch{throw configError();}
  }
  let weekly=null;
  if(Object.hasOwn(c,'weekly_pdf')){
    const w=c.weekly_pdf;
    if(!w||typeof w!=='object'||Array.isArray(w)||Object.keys(w).length!==2||
       !['local','cloud'].includes(w.mode)||!Object.hasOwn(w,'approved_cities'))throw configError();
    try{require('./weekly-report-cloud-contract.cjs').parseWeeklyApprovedCities(w.approved_cities);}
    catch{throw configError();}
    weekly={mode:w.mode,approved_cities:[...w.approved_cities]};
  }
  const settings={DATA_DIR:env.DATA_DIR,HM_OWNER_PDF_SA_KEY_B64:env.HM_OWNER_PDF_SA_KEY_B64,
    HM_OWNER_PDF_MODE:c.mode,HM_OWNER_PDF_APPROVED_MONTH:c.approved_month,
    HM_OWNER_PDF_APPROVED_LABELS:Object.hasOwn(c,'approved_labels')?JSON.stringify(c.approved_labels):undefined};
  for(const [name,legacy] of Object.entries(CONFIG_FIELDS)){
    const value=Object.hasOwn(c,name)?c[name]:DEFAULT_CONNECTION[name];
    if(!validField(name,value))throw configError();
    settings[legacy]=String(value);
  }
  return {settings,compact:true,weekly};
}
function encodeCompactValue(config){
  resolveSettings({[COMPACT_NAME]:JSON.stringify(config)});
  const {mode,...payload}=config;
  if(mode==='local'&&Object.keys(payload).length===0)return 'local';
  const encoded=mode+'_'+Buffer.from(JSON.stringify(payload),'utf8').toString('base64url');
  resolveSettings({[COMPACT_NAME]:encoded});
  return encoded;
}
function readOwnerPdfMode(env=process.env){
  return resolveSettings(env).settings.HM_OWNER_PDF_MODE||'local';
}
// Propose a copyable, disabled configuration. It is not approval and cannot
// enable cloud access; only an operator can replace the environment setting.
// Preserve valid custom connection settings and a lower existing limit.
function proposeCompactConfig(env,labels,at=Date.now()){
  const {settings,weekly}=resolveSettings(env);
  // A new monthly review must not silently erase the existing approved
  // operational/GD names, city list, opt-in or lower shared quota.
  const incoming=parseApproved(JSON.stringify(labels));
  const previous=settings.HM_OWNER_PDF_APPROVED_LABELS?
    parseApproved(settings.HM_OWNER_PDF_APPROVED_LABELS):null;
  const merged=Object.fromEntries(Object.keys(incoming).map(k=>[k,[...new Set([...(previous?.[k]||[]),...incoming[k]])]]));
  const c={mode:'local',approved_month:monthAt(at),approved_labels:merged,...(weekly?{weekly_pdf:weekly}:{})};
  for(const [name,legacy] of Object.entries(CONFIG_FIELDS)){
    const raw=settings[legacy];
    if(raw===undefined||raw===null||raw==='')continue;
    const value=name==='monthly_limit'?Math.min(Number(raw),30):raw;
    if(!validField(name,value))throw configError();
    if(value!==DEFAULT_CONNECTION[name])c[name]=value;
  }
  resolveSettings({[COMPACT_NAME]:JSON.stringify(c)});
  return c;
}
function assertApproved(config,ms){
  if(config.month!==monthAt(ms)||monthAt(ms+90000)!==config.month)
    throw error('OWNER_PDF_BUDGET_NOT_APPROVED','Лимит облачной аналитики на текущий месяц не подтверждён.');
}
// One validator for the live configuration and its local preflight. Only
// fixed field names and fixed explanations may leave this module in a
// diagnostic; never expose a credential value, JWT, key ID or parser error.
function parseConnection(env){
  const issues=[];
  const issue=(name,reason)=>issues.push({name,reason});
  const functionId=env.HM_OWNER_PDF_FUNCTION_ID||'',tag=env.HM_OWNER_PDF_VERSION_TAG||'',sa=env.HM_OWNER_PDF_SA_ID||'';
  const limit=Number(env.HM_OWNER_PDF_MONTHLY_LIMIT||'30'),dataDir=env.DATA_DIR||'';
  if(!ID.test(functionId))issue('HM_OWNER_PDF_FUNCTION_ID',functionId?'неверный формат ID функции':'не задана');
  if(!TAG.test(tag))issue('HM_OWNER_PDF_VERSION_TAG',tag?'неверный тег версии':'не задана');
  if(!ID.test(sa)||forbiddenAccounts.has(sa))issue('HM_OWNER_PDF_SA_ID',sa?'неверный или запрещённый ID аккаунта':'не задана');
  if(!Number.isInteger(limit)||limit<1||limit>100)issue('HM_OWNER_PDF_MONTHLY_LIMIT','допустимое целое число от 1 до 100');
  if(!path.isAbsolute(dataDir)||dataDir==='/')issue('DATA_DIR','нужен абсолютный путь к постоянному хранилищу');
  const raw=env.HM_OWNER_PDF_SA_KEY_B64||'',name='HM_OWNER_PDF_SA_KEY_B64';
  let key,privateKey;
  // iOS Shortcuts may wrap Base64 at 64 or 76 characters. Permit only
  // ordinary whitespace wrapping, within the original raw input limit.
  const encoded=typeof raw==='string'?raw.replace(/[ \t\r\n]/g,''):'';
  if(!raw)issue(name,'секрет не задан');
  else if(raw.length>24000||!encoded||! /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)||
      Buffer.from(encoded,'base64').toString('base64')!==encoded)
    issue(name,'неверный формат Base64');
  else{
    try{key=JSON.parse(Buffer.from(encoded,'base64').toString('utf8'));}catch{}
    if(!key||typeof key!=='object'||Array.isArray(key)||!ID.test(key.id||'')||
       !ID.test(key.service_account_id||'')||typeof key.private_key!=='string'){
      issue(name,'нужен JSON авторизованного ключа сервисного аккаунта');
    }else if(ID.test(sa)&&key.service_account_id!==sa){
      issue(name,'ключ относится к другому сервисному аккаунту');
    }else{
      try{
        const pem=key.private_key.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/);
        if(!pem)throw Error();
        privateKey=crypto.createPrivateKey(pem[0]);
        if(privateKey.asymmetricKeyType!=='rsa'||privateKey.asymmetricKeyDetails.modulusLength<2048)throw Error();
      }catch{issue(name,'не удалось прочитать закрытый ключ RSA не менее 2048 бит');}
    }
  }
  return {issues,connection:{functionId,tag,sa,limit,dataDir,keyId:key?.id,privateKey}};
}
function diagnoseConnection(env=process.env){
  let resolved;
  try{resolved=resolveSettings(env);}catch{
    return [{name:COMPACT_NAME,reason:'неверный формат или недопустимые параметры'}];
  }
  const issues=parseConnection(resolved.settings).issues;
  if(!resolved.compact)return issues;
  return issues.map(issue=>{
    const field=Object.keys(CONFIG_FIELDS).find(k=>CONFIG_FIELDS[k]===issue.name);
    return field?{...issue,name:COMPACT_NAME+'.'+field}:issue;
  });
}
function readConfig(env=process.env,now=Date.now()){
  const {settings}=resolveSettings(env);
  const mode=settings.HM_OWNER_PDF_MODE||'local';
  if(mode==='local')return null;
  if(mode!=='cloud')throw error('OWNER_PDF_CONFIG');
  const {issues,connection}=parseConnection(settings);
  const month=settings.HM_OWNER_PDF_APPROVED_MONTH||'';
  if(issues.length||!validMonth(month))throw error('OWNER_PDF_CONFIG');
  let approved;
  try{approved=parseApproved(settings.HM_OWNER_PDF_APPROVED_LABELS);}
  catch{throw error('OWNER_PDF_CONFIG');}
  const cfg={...connection,month,approved};
  assertApproved(cfg,now);return cfg;
}
async function reserveAttempt(cfg,now=Date.now()){
  assertApproved(cfg,now);
  // Persistent, exclusive slots across restarts and processes. No SQLite,
  // scheduler or retry. A reserved slot is never refunded on timeout/error.
  const directory=path.join(cfg.dataDir,'hm-owner-pdf-budget-v1',cfg.month);
  try{
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    for(let i=1;i<=cfg.limit;i++){
      let fd;
      try{fd=await fs.open(path.join(directory,String(i).padStart(3,'0')+'.used'),'wx',0o600);}
      catch(e){if(e.code==='EEXIST')continue;throw e;}
      try{await fd.writeFile('reserved\n');await fd.sync();}finally{await fd.close();}
      const dir=await fs.open(directory,'r');try{await dir.sync();}finally{await dir.close();}
      // Parent directory entries also need durability after a new month.
      for(const parent of [path.dirname(directory),cfg.dataDir]){
        const handle=await fs.open(parent,'r');try{await handle.sync();}finally{await handle.close();}
      }
      return i;
    }
  }catch{throw error('OWNER_PDF_BUDGET_STORAGE','Не удалось подтвердить сохранение лимита облачной аналитики.');}
  throw error('OWNER_PDF_LIMIT','Месячный лимит формирования PDF на Яндексе исчерпан.');
}
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
function createJwt(cfg,now=Date.now()){
  const iat=Math.floor(now/1000);
  const input=b64({typ:'JWT',alg:'PS256',kid:cfg.keyId})+'.'+b64({iss:cfg.sa,aud:IAM,iat,exp:iat+300});
  return input+'.'+crypto.sign('sha256',Buffer.from(input),{key:cfg.privateKey,
    padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString('base64url');
}
async function jsonResponse(response,max){
  if(!response?.ok||!response.body)throw error('OWNER_PDF_HTTP');
  const reader=response.body.getReader(),chunks=[];let total=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;if(total>max)throw error('OWNER_PDF_RESPONSE_LIMIT');chunks.push(Buffer.from(value));}
    return JSON.parse(Buffer.concat(chunks,total).toString('utf8'));
  }catch(e){if(e.publicMessage)throw e;throw error('OWNER_PDF_RESPONSE');}
  finally{try{await reader.cancel();}catch{}reader.releaseLock();}
}
async function post(fetchImpl,url,body,token,timeout,max){
  try{
    const headers={'content-type':'application/json','cache-control':'no-store'};
    if(token)headers.authorization='Bearer '+token;
    return await jsonResponse(await fetchImpl(url,{method:'POST',headers,body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(timeout)}),max);
  }catch(e){if(e.publicMessage)throw e;throw error('OWNER_PDF_NETWORK');}
}
async function renderCloud(cfg,report,file,{fetchImpl=fetch,now=Date.now}={}){
  assertApproved(cfg,now());
  let dto;
  try{dto=projectReport(normalizeCloudExpenses(report),cfg.approved);}catch(e){
    if(e.code==='OWNER_PDF_LABEL_REVIEW')throw error(e.code,'В отчёте появились новые неподтверждённые названия. Облачная отправка остановлена.');
    throw error('OWNER_PDF_DTO','Облачный формат отчёта не подходит для этих данных.');
  }
  return renderPayload(cfg,{action:'owner-month-v1',report:dto,period:dto.period.key,pages:pageCount(dto)},file,{fetchImpl,now});
}
// Same bounded transport and integrity checks for both report types.
async function renderPayload(cfg,{action,report,period,pages},file,{fetchImpl=fetch,now=Date.now}={}){
  assertApproved(cfg,now());
  const requestId=crypto.randomUUID();
  const payload={action,requestId,report};
  if(Buffer.byteLength(JSON.stringify(payload))>MAX_REQUEST)throw error('OWNER_PDF_DTO');
  const auth=await post(fetchImpl,IAM,{jwt:createJwt(cfg,now())},null,8000,32768);
  if(typeof auth?.iamToken!=='string'||auth.iamToken.length<16||auth.iamToken.length>16384||
     /[\s\u0000-\u001f]/.test(auth.iamToken)||!Number.isFinite(Date.parse(auth.expiresAt))||Date.parse(auth.expiresAt)<now()+60000)
    throw error('OWNER_PDF_IAM');
  assertApproved(cfg,now());
  // Private function, exact reviewed version tag, no redirects and no retry.
  const url='https://functions.yandexcloud.net/'+cfg.functionId+'?tag='+cfg.tag+'&integration=raw';
  const envelope=await post(fetchImpl,url,payload,auth.iamToken,35000,1500000);
  if(envelope?.statusCode!==200||typeof envelope.body!=='string')throw error('OWNER_PDF_REMOTE');
  let result;try{result=JSON.parse(envelope.body);}catch{throw error('OWNER_PDF_RESPONSE');}
  if(result?.ok!==true||result.synthetic!==false||result.requestId!==requestId||result.period!==period||
     result.pages!==pages||typeof result.pdfBase64!=='string'||result.pdfBase64.length>4*Math.ceil(MAX_PDF/3)||
     !/^[A-Za-z0-9+/]+={0,2}$/.test(result.pdfBase64))throw error('OWNER_PDF_RESPONSE');
  const pdf=Buffer.from(result.pdfBase64,'base64');
  if(pdf.length<1000||pdf.length>MAX_PDF||result.bytes!==pdf.length||pdf.subarray(0,5).toString()!=='%PDF-'||
     result.sha256!==crypto.createHash('sha256').update(pdf).digest('hex'))throw error('OWNER_PDF_INTEGRITY');
  await fs.writeFile(file,pdf,{mode:0o600,flag:'wx'});
}
function selectCloud(env=process.env){
  const cfg=readConfig(env);
  if(!cfg)return null;
  return {reserve:()=>reserveAttempt(cfg),render:(report,file)=>renderCloud(cfg,report,file)};
}
// The operational command uses the same reviewed function, identity, quota
// directory and monthly approval, but an independent pinned tag. The monthly
// report does not switch tags or require a change to Amvera settings.
async function renderOperationalCloud(cfg,report,file,options={}){
  if(cfg.functionId!==DEFAULT_CONNECTION.function_id||cfg.tag!=='owner-pdf-v2')
    throw error('OWNER_OPERATIONAL_TARGET','Новая сводка доступна только на проверенной версии облачной функции.');
  const dto=require('./owner-operational-contract.cjs').validateOperationalReport(report);
  return renderPayload(cfg,{action:'owner-operational-v2',report:dto,period:dto.week.current_period.end,pages:2},file,options);
}
async function renderOperationalDetailCloud(cfg,report,file,options={}){
  if(cfg.functionId!==DEFAULT_CONNECTION.function_id||cfg.sa!==DEFAULT_CONNECTION.service_account_id||cfg.tag!=='owner-pdf-v3')
    throw error('OWNER_OPERATIONAL_TARGET');
  let dto;
  try{dto=require('./owner-operational-detail-contract.cjs').projectOperationalDetail(report,cfg.approved);}
  catch(e){
    if(e.code==='OWNER_PDF_LABEL_REVIEW')throw error(e.code,'Новые названия не подтверждены. Используйте /ownerops labels для локальной проверки; данные не отправлены.');
    throw error('OWNER_PDF_DTO','Расширенный формат отчёта не подходит для этих данных.');
  }
  return renderPayload(cfg,{action:'owner-operational-v3',report:dto,period:dto.summary.decade.current_period.end,pages:4},file,options);
}
function proposeOperationalDetailConfig(env,report,at=Date.now()){
  const {settings}=resolveSettings(env);
  const old=settings.HM_OWNER_PDF_APPROVED_LABELS;
  const previous=old?parseApproved(old):{points:new Set(),products:new Set(),weights:new Set(),expenses:new Set()};
  const required=require('./owner-operational-detail-contract.cjs').requiredLabels(report);
  const labels=Object.fromEntries(Object.keys(required).map(k=>[k,[...new Set([...previous[k],...required[k]])]]));
  parseApproved(JSON.stringify(labels));
  const proposed=proposeCompactConfig(env,labels,at);
  const copyValue=encodeCompactValue(proposed);
  const issues=diagnoseConnection({...env,HM_OWNER_PDF_CONFIG:copyValue});
  const message='Локальный предпросмотр HM_OWNER_PDF_CONFIG. Новые названия добавлены к прежним, но ещё не подтверждены. Проверьте каждое название и общий остаток бесплатного лимита; только затем замените local_ на cloud_ в значении ниже и примените его в Amvera. Облачных вызовов не было.\n'+JSON.stringify(proposed.approved_labels)+(proposed.weekly_pdf?'\nНастройки ГД сохранены: '+JSON.stringify(proposed.weekly_pdf):'')+'\nМесяц: '+proposed.approved_month+'. Лимит: '+(proposed.monthly_limit??30)+'.\n'+(issues.length?'Проверьте настройки: '+issues.map(i=>i.name+': '+i.reason).join('; '):'Формат настроек проверен; облачный доступ и остаток бюджета не проверялись.');
  if(message.length>3900||copyValue.length>3900)throw error('OWNER_PDF_CONFIG','Список слишком велик для безопасного копирования в MAX. Сократите список вручную.');
  return {ok:true,message,copyValue};
}
function selectOperationalCloud(env=process.env,now=Date.now,detail=false){
  const cfg=readConfig(env,now());
  if(!cfg)throw error('OWNER_OPERATIONAL_DISABLED','Сначала включите облачный режим отчётов.');
  if(cfg.functionId!==DEFAULT_CONNECTION.function_id||cfg.sa!==DEFAULT_CONNECTION.service_account_id)
    throw error('OWNER_OPERATIONAL_TARGET','Для новой сводки требуется проверенная облачная функция и сервисный аккаунт.');
  // The compact scheme caps the total at 30; don't allow legacy overrides
  // to extend this new feature's access beyond that cap.
  const operational={...cfg,tag:detail?'owner-pdf-v3':'owner-pdf-v2',limit:Math.min(cfg.limit,30)};
  return {reserve:()=>reserveAttempt(operational,now()),render:(report,file)=>(detail?renderOperationalDetailCloud:renderOperationalCloud)(operational,report,file,{now})};
}
// Separate opt-in: existing monthly and operational commands do not change.
function selectWeeklyCloud(env=process.env,now=Date.now){
  const {weekly}=resolveSettings(env);
  // Older compact values continue the existing local behaviour until an
  // explicit GD opt-in. The two provisional environment variables are not
  // needed; if somebody activated one on the previous release, refuse an
  // implicit heavy fallback until they migrate the existing configuration.
  if(!weekly&&env.HM_WEEKLY_PDF_MODE==='cloud')
    throw error('WEEKLY_PDF_CONFIG','Перенесите настройку ГД в HM_OWNER_PDF_CONFIG через /ownerpdf gdlabels.');
  if(!weekly||weekly.mode==='local')return null;
  const cfg=readConfig(env,now());
  if(!cfg||cfg.functionId!==DEFAULT_CONNECTION.function_id||cfg.sa!==DEFAULT_CONNECTION.service_account_id)
    throw error('WEEKLY_PDF_CONFIG','Для отчёта ГД требуется существующая проверенная приватная функция и подтверждённый месячный лимит.');
  const contract=require('./weekly-report-cloud-contract.cjs');
  const target={...cfg,tag:'owner-pdf-v4',limit:Math.min(cfg.limit,30)};
  const cities=contract.parseWeeklyApprovedCities(weekly.approved_cities);
  function validate(report){
    try{return contract.approveWeeklyCloudModel(report,target.approved,cities);}
    catch(e){throw error(e.code==='OWNER_PDF_LABEL_REVIEW'?e.code:'WEEKLY_PDF_DTO',
      e.code==='OWNER_PDF_LABEL_REVIEW'?'Названия точек, товаров, вариантов или городов не подтверждены. Облачный вызов не выполнен.':'Данные отчёта ГД не соответствуют проверенному облачному формату.');}
  }
  return {validate,reserve:()=>reserveAttempt(target,now()),render:(report,file,options={})=>{
    const dto=validate(report);
    return renderPayload(target,{action:'owner-weekly-v4',report:dto,period:dto.period.end_local,pages:7},file,{...options,now});
  }};
}
// Called only by the explicit owner label-review command. No reserve,
// IAM, cloud invocation, file writes or environment changes.
function proposeWeeklyPdfConfig(env,required,at=Date.now()){
  const {weekly}=resolveSettings(env);
  const contract=require('./weekly-report-cloud-contract.cjs');
  const cities=[...new Set([...(weekly?.approved_cities||[]),...required.cities])];
  contract.parseWeeklyApprovedCities(cities);
  const candidate=proposeCompactConfig(env,{
    points:required.points,products:required.products,weights:required.weights,expenses:[]
  },at);
  candidate.weekly_pdf={mode:'cloud',approved_cities:cities};
  const copyValue=encodeCompactValue(candidate);
  const issues=diagnoseConnection({...env,HM_OWNER_PDF_CONFIG:copyValue});
  const message=[
    'ХвостМаркет · настройка облачного PDF ГД.',
    'Предлагаемое значение существующей HM_OWNER_PDF_CONFIG. Новые переменные и ключ не нужны.',
    'Сохранены прежние разрешённые названия, настройки других PDF и общий лимит. Новые названия и города требуют проверки.',
    JSON.stringify(candidate),
    issues.length?'Проверьте настройки: '+issues.map(i=>i.name+': '+i.reason).join('; '):'Формат настроек проверен.',
    'Только после проверки всех названий, городов и остатка бесплатного лимита замените local_ на cloud_ в следующем сообщении и обновите существующую переменную. Это включит в том числе PDF ГД (v4).',
    'Облачных вызовов не было. Доступ и биллинг Яндекса не проверялись.'
  ].join('\n');
  if(message.length>3900||copyValue.length>3900)
    throw error('OWNER_PDF_CONFIG','Список слишком велик для одного сообщения MAX. Ничего не отправлено на Яндекс.');
  return {ok:true,message,copyValue};
}
module.exports={proposeWeeklyPdfConfig,selectWeeklyCloud,readConfig,readOwnerPdfMode,proposeCompactConfig,encodeCompactValue,diagnoseConnection,monthAt,reserveAttempt,createJwt,renderCloud,selectCloud,renderOperationalCloud,renderOperationalDetailCloud,proposeOperationalDetailConfig,selectOperationalCloud};
