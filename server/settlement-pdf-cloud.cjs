'use strict';
// Private IAM-only Yandex function; fixed version, no local PDF renderer,
// no public URL, no disk archives, no retries or background work.
const crypto=require('node:crypto');
const {MAX_REQUEST,MAX_PDF,MAX_PAGES,validate}=require('./settlement-pdf-contract.cjs');
const IAM='https://iam.api.cloud.yandex.net/iam/v1/tokens';
// Dedicated private renderer v4: cloud synthetic acceptance in run 51926005983;
// version d4e1r0q8blhso9tqqse7; v1, v2 and v3 preservation verified.
// The invocation tag changes; the stable request protocol does not.
// A configured URL or ID must never redirect financial data to another function.
const FUNCTION_ID='d4eokgprmong5004n9dt',SA='aje57ev86nf6p6fihdh3',TAG='settlement-pdf-v4',ACTION='settlement-pdf-v1';
const URL='https://functions.yandexcloud.net/'+FUNCTION_ID+'?tag='+TAG+'&integration=raw';
const fail=(message,statusCode=502)=>Object.assign(Error(message),{statusCode,publicMessage:true});
function connection(env){
 const configured=env.HM_SETTLEMENT_PDF_FUNCTION_ID;
 if(configured&&configured!==FUNCTION_ID)
  throw fail('Настройка ID PDF-функции не совпадает с проверенной закрытой функцией. Локальная генерация отключена.',503);
 const raw=env.HM_SETTLEMENT_PDF_SA_KEY_B64||env.HM_OWNER_PDF_SA_KEY_B64||'';
 try{
  if(typeof raw!=='string'||raw.length>24000)throw Error();
  const encoded=raw.replace(/[ \t\r\n]/g,'');
  if(!encoded||Buffer.from(encoded,'base64').toString('base64')!==encoded)throw Error();
  const k=JSON.parse(Buffer.from(encoded,'base64').toString('utf8'));
  if(k.service_account_id!==SA||!/^[a-z0-9]{20}$/.test(k.id)||typeof k.private_key!=='string')throw Error();
  const pem=k.private_key.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/);
  const privateKey=crypto.createPrivateKey(pem[0]);
  if(privateKey.asymmetricKeyType!=='rsa'||privateKey.asymmetricKeyDetails.modulusLength<2048)throw Error();
  return {id:k.id,privateKey,functionId:FUNCTION_ID};
 }catch{throw fail('Облачный PDF ещё не подключён: требуется действующий закрытый ключ сервисного аккаунта Яндекса.',503);}
}
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
function jwt(c,now){
 const iat=Math.floor(now/1000),body=b64({typ:'JWT',alg:'PS256',kid:c.id})+'.'+b64({iss:SA,aud:IAM,iat,exp:iat+300});
 return body+'.'+crypto.sign('sha256',Buffer.from(body),{key:c.privateKey,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString('base64url');
}
async function boundedJson(response,max){
 if(!response?.ok||response.redirected||!response.body)throw Error('http');
 const reader=response.body.getReader(),chunks=[];let total=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>max)throw Error('size');chunks.push(Buffer.from(value));}
  return JSON.parse(Buffer.concat(chunks,total).toString('utf8'));
 }finally{try{await reader.cancel();}catch{}reader.releaseLock();}
}
async function renderSettlementPdf(report,{env=process.env,fetchImpl=globalThis.fetch,now=Date.now,authorize=()=>{}}={}){
 validate(report);const c=connection(env),requestId=crypto.randomUUID();
 const payload={action:ACTION,requestId,report};
 if(Buffer.byteLength(JSON.stringify(payload))>MAX_REQUEST)throw fail('Отчёт превышает безопасный размер.',413);
 async function post(url,body,token,timeout,max){
  const res=await fetchImpl(url,{method:'POST',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
  if(res?.status===401||res?.status===403||(url===IAM&&res?.status===400)){
   try{await res.body?.cancel();}catch{}
   throw fail(url===IAM?'Яндекс отклонил авторизацию сервисного аккаунта. Проверьте действующий закрытый ключ в Amvera.':'Яндекс отклонил вызов закрытой PDF-функции. Проверьте право functions.functionInvoker. Локальная генерация отключена.',503);
  }
  if(url===URL&&res?.status===404){try{await res.body?.cancel();}catch{}throw fail('Проверенная облачная PDF-функция или её версия недоступна. Локальная генерация отключена.',503);}
  return boundedJson(res,max);
 }
 try{
  authorize();
  const auth=await post(IAM,{jwt:jwt(c,now())},null,6000,32768);
  if(typeof auth.iamToken!=='string'||auth.iamToken.length<16||auth.iamToken.length>16384||/\s/.test(auth.iamToken)||!(Date.parse(auth.expiresAt)>now()+60000))throw Error('iam');
  authorize();
  const envelope=await post(URL,payload,auth.iamToken,22000,1500000);
  if(envelope.statusCode!==200||typeof envelope.body!=='string')throw Error('remote');
  const r=JSON.parse(envelope.body);
  if(r.ok!==true||r.requestId!==requestId||r.start!==report.period.start||r.end!==report.period.end||!Number.isInteger(r.pages)||r.pages<1||r.pages>MAX_PAGES||typeof r.pdfBase64!=='string'||r.pdfBase64.length>4*Math.ceil(MAX_PDF/3)||!/^[A-Za-z0-9+/]+={0,2}$/.test(r.pdfBase64))throw Error('response');
  const pdf=Buffer.from(r.pdfBase64,'base64');
  if(pdf.length<1000||pdf.length>MAX_PDF||r.bytes!==pdf.length||pdf.subarray(0,5).toString()!=='%PDF-'||pdf.toString('base64')!==r.pdfBase64||r.sha256!==crypto.createHash('sha256').update(pdf).digest('hex'))throw Error('integrity');
  return pdf;
 }catch(e){if(e.publicMessage)throw e;throw fail('Яндекс не подтвердил формирование PDF. Локальная генерация отключена.');}
}
module.exports={renderSettlementPdf,connection,jwt,boundedJson,FUNCTION_ID,SA,TAG};
