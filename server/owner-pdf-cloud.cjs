'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {MAX_REQUEST,MAX_PDF,projectReport,parseApproved,pageCount}=require('./owner-pdf-contract.cjs');
const IAM='https://iam.api.cloud.yandex.net/iam/v1/tokens';
const ID=/^[a-z0-9]{20}$/;
const TAG=/^owner-pdf-v[1-9]\d{0,7}$/;
const forbiddenAccounts=new Set(['aje0incu0mskuknm4jf0','aje72hustortsrgjrk88']);
function error(code,message='Облачный PDF временно недоступен. Повторите позднее.'){
  return Object.assign(Error(message),{code,publicMessage:true});
}
function monthAt(ms){return new Date(ms+3*3600000).toISOString().slice(0,7);}
function assertApproved(config,ms){
  if(config.month!==monthAt(ms)||monthAt(ms+90000)!==config.month)
    throw error('OWNER_PDF_BUDGET_NOT_APPROVED','Лимит облачной аналитики на текущий месяц не подтверждён.');
}
function readConfig(env=process.env,now=Date.now()){
  const mode=env.HM_OWNER_PDF_MODE||'local';
  if(mode==='local')return null;
  if(mode!=='cloud')throw error('OWNER_PDF_CONFIG');
  const functionId=env.HM_OWNER_PDF_FUNCTION_ID||'',tag=env.HM_OWNER_PDF_VERSION_TAG||'',sa=env.HM_OWNER_PDF_SA_ID||'';
  const limit=Number(env.HM_OWNER_PDF_MONTHLY_LIMIT||'30'),month=env.HM_OWNER_PDF_APPROVED_MONTH||'';
  const dataDir=env.DATA_DIR||'',raw=env.HM_OWNER_PDF_SA_KEY_B64||'';
  if(!ID.test(functionId)||!TAG.test(tag)||!ID.test(sa)||forbiddenAccounts.has(sa)||
     !Number.isInteger(limit)||limit<1||limit>100||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||
     !path.isAbsolute(dataDir)||dataDir==='/'||!raw||raw.length>24000||!/^[-A-Za-z0-9+/]+={0,2}$/.test(raw))
    throw error('OWNER_PDF_CONFIG');
  let key,approved,privateKey;
  try{
    key=JSON.parse(Buffer.from(raw,'base64').toString('utf8'));
    if(key.service_account_id!==sa||!ID.test(key.id)||typeof key.private_key!=='string')throw Error();
    const pem=key.private_key.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/);
    if(!pem)throw Error();
    privateKey=crypto.createPrivateKey(pem[0]);
    if(privateKey.asymmetricKeyType!=='rsa'||privateKey.asymmetricKeyDetails.modulusLength<2048)throw Error();
    approved=parseApproved(env.HM_OWNER_PDF_APPROVED_LABELS);
  }catch{throw error('OWNER_PDF_CONFIG');}
  const cfg={functionId,tag,sa,limit,month,dataDir,keyId:key.id,privateKey,approved};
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
  try{dto=projectReport(report,cfg.approved);}catch(e){
    if(e.code==='OWNER_PDF_LABEL_REVIEW')throw error(e.code,'В отчёте появились новые неподтверждённые названия. Облачная отправка остановлена.');
    throw error('OWNER_PDF_DTO','Облачный формат отчёта не подходит для этих данных.');
  }
  const requestId=crypto.randomUUID();
  const payload={action:'owner-month-v1',requestId,report:dto};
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
  if(result?.ok!==true||result.synthetic!==false||result.requestId!==requestId||result.period!==dto.period.key||
     result.pages!==pageCount(dto)||typeof result.pdfBase64!=='string'||result.pdfBase64.length>4*Math.ceil(MAX_PDF/3)||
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
module.exports={readConfig,monthAt,reserveAttempt,createJwt,renderCloud,selectCloud};
