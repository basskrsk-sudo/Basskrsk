'use strict';
// Private, client-side-encrypted backup objects; never sign caller URLs or
// expose plaintext, document names, object identities, or secrets in logs.
const crypto=require('node:crypto');
const {existingCloud,PRIVATE_BUCKET}=require('./existing-cloud-storage.cjs');
const BUCKET='hvostmarket-private-expenses-b1ga2ubagm7oghmjb5i1';
const HOST='storage.yandexcloud.net',BASE='https://'+HOST+'/'+BUCKET;
const MAX_FILE=2*1024*1024,TIMEOUT=10000;
const MAGIC=Buffer.from('HMEC1'),IV_BYTES=12,TAG_BYTES=16,OVERHEAD=MAGIC.length+IV_BYTES+TAG_BYTES;
const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
const hmac=(key,x)=>crypto.createHmac('sha256',key).update(x).digest();
function legacyConfig(env){
 const id=env.HM_EXPENSE_CLOUD_ACCESS_KEY_ID,secret=env.HM_EXPENSE_CLOUD_SECRET_ACCESS_KEY;
 const text=env.HM_EXPENSE_CLOUD_ENCRYPTION_KEY;
 if(env.HM_EXPENSE_CLOUD_MODE!=='mirror'||
    typeof id!=='string'||id.length<12||id.length>128||!/^[A-Za-z0-9_-]+$/.test(id)||
    typeof secret!=='string'||secret.length<20||secret.length>256||!/^[A-Za-z0-9_+/=-]+$/.test(secret)||
    typeof text!=='string')return null;
 // Hex is convenient for offline password generators. Both encodings
 // represent the same 32-byte key and preserve existing object identities.
 let master;
 if(/^[a-fA-F0-9]{64}$/.test(text)&&text.length===64)master=Buffer.from(text,'hex');
 else if(text.length===43&&/^[A-Za-z0-9_-]{43}$/.test(text)){
  master=Buffer.from(text,'base64url');
  if(master.toString('base64url')!==text)return null;
 }else return null;
 if(master.length!==32)return null;
 return {id,secret,encKey:hmac(master,'hvostmarket expense encryption v1'),
   objectKey:hmac(master,'hvostmarket expense object identity v1'),
   keyTag:hmac(master,'hvostmarket expense key check v1').toString('hex').slice(0,32)};
}
function config(env=process.env,shared=existingCloud){
 const legacy=legacyConfig(env);if(legacy)return legacy;
 if(env.HM_EXPENSE_CLOUD_MODE==='off'||env.HM_EXPENSE_CLOUD_MODE==='0')return null;
 const master=shared.expenseMaster(env);
 if(!master)return null;
 return {iam:true,env,bucket:PRIVATE_BUCKET,encKey:hmac(master,'hvostmarket expense encryption v1'),
   objectKey:hmac(master,'hvostmarket expense object identity v1'),
   keyTag:hmac(master,'hvostmarket shared private expense key v1').toString('hex').slice(0,32)};
}
function expenseAutoEnabled(env=process.env){return env.HM_EXPENSE_CLOUD_AUTO!=='0'&&
  (env.HM_EXPENSE_CLOUD_AUTO==='1'||existingCloud.enabled(env));}
function expenseDownloadEnabled(env=process.env){return env.HM_EXPENSE_CLOUD_DOWNLOAD!=='0'&&
  (env.HM_EXPENSE_CLOUD_DOWNLOAD==='1'||existingCloud.enabled(env));}
function validDocument(doc){
 return !!doc&&Number.isSafeInteger(doc.id)&&doc.id>0&&
   typeof doc.storage_name==='string'&&/^[a-f0-9]{32}\.[a-z0-9]{2,5}$/.test(doc.storage_name)&&
   !doc.storage_name.includes('\n')&&typeof doc.sha256==='string'&&doc.sha256.length===64&&/^[a-f0-9]{64}$/.test(doc.sha256)&&
   Number.isSafeInteger(doc.size_bytes)&&doc.size_bytes>0&&doc.size_bytes<=MAX_FILE;
}
function identity(doc){
 if(!validDocument(doc))throw Error('Invalid expense document identity');
 // Include no original filename, person, expense category or date.
 return Buffer.from('expense-v1\0'+doc.storage_name+'\0'+doc.sha256+'\0'+String(doc.size_bytes));
}
function objectPath(doc,c){
 const bucket=c.bucket||BUCKET;if(![BUCKET,PRIVATE_BUCKET].includes(bucket))throw Error('Expense bucket');
 return '/'+bucket+'/expense/v1/'+hmac(c.objectKey,identity(doc)).toString('hex')+'.bin';
}
function matches(doc,raw){return validDocument(doc)&&Buffer.isBuffer(raw)&&raw.length===doc.size_bytes&&digest(raw)===doc.sha256;}
function seal(doc,raw,c){
 if(!matches(doc,raw))throw Error('Local expense checksum mismatch');
 const iv=crypto.randomBytes(IV_BYTES),cipher=crypto.createCipheriv('aes-256-gcm',c.encKey,iv);
 cipher.setAAD(identity(doc));
 const encrypted=Buffer.concat([cipher.update(raw),cipher.final()]);
 return Buffer.concat([MAGIC,iv,cipher.getAuthTag(),encrypted]);
}
function unseal(doc,raw,c){
 if(!validDocument(doc)||!Buffer.isBuffer(raw)||raw.length!==doc.size_bytes+OVERHEAD||
    !raw.subarray(0,MAGIC.length).equals(MAGIC))throw Error('Invalid encrypted expense');
 const ivStart=MAGIC.length,tagStart=ivStart+IV_BYTES,bodyStart=tagStart+TAG_BYTES;
 const decipher=crypto.createDecipheriv('aes-256-gcm',c.encKey,raw.subarray(ivStart,tagStart));
 decipher.setAAD(identity(doc));decipher.setAuthTag(raw.subarray(tagStart,bodyStart));
 const clear=Buffer.concat([decipher.update(raw.subarray(bodyStart)),decipher.final()]);
 if(!matches(doc,clear))throw Error('Expense recovery checksum mismatch');
 return clear;
}
function signedRequest(method,doc,c,now,body){
 if(!['GET','PUT'].includes(method)||!validDocument(doc)||
   (method==='PUT'&&(!Buffer.isBuffer(body)||body.length!==doc.size_bytes+OVERHEAD))||
   (method==='GET'&&body!==undefined))throw Error('Invalid expense storage request');
 const target=objectPath(doc,c);
 if(c.iamToken)return {url:'https://'+HOST+target,headers:{Authorization:'Bearer '+c.iamToken,
  ...(method==='PUT'?{'content-type':'application/octet-stream','cache-control':'private, no-store',
   'content-md5':crypto.createHash('md5').update(body).digest('base64'),'if-none-match':'*'}:{})}};
 const stamp=new Date(now).toISOString().replace(/[-:]|\.\d{3}/g,'');
 const date=stamp.slice(0,8),scope=date+'/ru-central1/s3/aws4_request';
 const payload=digest(method==='PUT'?body:'');
 const headers={host:HOST,'x-amz-content-sha256':payload,'x-amz-date':stamp,
   ...(method==='PUT'?{'content-type':'application/octet-stream','cache-control':'private, no-store',
      'content-md5':crypto.createHash('md5').update(body).digest('base64'),'if-none-match':'*'}:{})};
 const keys=Object.keys(headers).sort(),signed=keys.join(';');
 const canonical=[method,target,'',keys.map(k=>k+':'+headers[k]+'\n').join(''),signed,payload].join('\n');
 const key=hmac(hmac(hmac(hmac('AWS4'+c.secret,date),'ru-central1'),'s3'),'aws4_request');
 const signature=hmac(key,['AWS4-HMAC-SHA256',stamp,scope,digest(canonical)].join('\n')).toString('hex');
 const {host,...out}=headers;
 out.Authorization='AWS4-HMAC-SHA256 Credential='+c.id+'/'+scope+', SignedHeaders='+signed+', Signature='+signature;
 return {url:'https://'+HOST+target,headers:out};
}
async function cancel(response){try{await response?.body?.cancel();}catch{}}
async function exactEncryptedBody(response,doc){
 let reader,complete=false;
 try{
  const size=doc.size_bytes+OVERHEAD;
  if(response.status!==200||response.redirected||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/octet-stream')throw Error('Expense readback unavailable');
  const length=response.headers.get('content-length');
  if(length!==null&&(!/^\d+$/.test(length)||Number(length)!==size))throw Error('Expense readback length mismatch');
  reader=response.body?.getReader();if(!reader)throw Error('Expense readback missing');
  const result=Buffer.alloc(size);let offset=0;
  for(;;){
   const {done,value}=await reader.read();
   if(done){complete=true;break;}
   if(!value||offset+value.byteLength>size)throw Error('Expense readback limit');
   result.set(value,offset);offset+=value.byteLength;
  }
  if(offset!==size)throw Error('Expense readback length mismatch');
  return result;
 }finally{
  if(reader){if(!complete)try{await reader.cancel();}catch{}reader.releaseLock();}
  else await cancel(response);
 }
}
function createPrivateExpenseStorage({fetchImpl=globalThis.fetch,clock=Date.now,shared=existingCloud}={}){
 const bucketBase=c=>'https://'+HOST+'/'+(c.bucket||BUCKET);
 async function auth(c){if(!c.iam)return c;const iamToken=await shared.token(c.env);return iamToken&&shared.enabled(c.env)?{...c,iamToken}:null;}
 async function denied(url,options,allowed){
  const res=await fetchImpl(url,{...options,method:'GET'});
  const ok=allowed.includes(res.status)&&!res.redirected;
  await cancel(res);return ok;
 }
 async function readClear(doc,c,authorize,options){
  if(!authorize())return null;
  const get=signedRequest('GET',doc,c,clock());
  const response=await fetchImpl(get.url,{...options,method:'GET',headers:get.headers});
  const encrypted=await exactEncryptedBody(response,doc);
  const clear=unseal(doc,encrypted,c);
  if(!authorize())return null;
  return await denied(get.url,options,[401,403,404])&&authorize()?clear:null;
 }
 function options(signal){
  const timeout=AbortSignal.timeout(TIMEOUT);
  return {redirect:'error',credentials:'omit',cache:'no-store',
    signal:signal?AbortSignal.any([signal,timeout]):timeout};
 }
 async function read(doc,c,authorize,{signal}={}){
  try{
   if(!validDocument(doc)||!authorize())return null;
   c=await auth(c);if(!c||!authorize())return null;
   const opt=options(signal);
   if(!await denied(bucketBase(c)+'?list-type=2&max-keys=1',opt,[401,403]))return null;
   return await readClear(doc,c,authorize,opt);
  }catch{return null;}
 }
 return {
  read,
  async copy(doc,raw,c,authorize,{signal}={}){
   try{
    if(!matches(doc,raw)||!authorize())return false;
    c=await auth(c);if(!c||!authorize())return false;
    const opt=options(signal);
    // Closed listing is necessary but not sufficient. All uploaded bytes are
    // encrypted first; public object GET must also be denied after readback.
    if(!await denied(bucketBase(c)+'?list-type=2&max-keys=1',opt,[401,403])||!authorize())return false;
    const body=seal(doc,raw,c),put=signedRequest('PUT',doc,c,clock(),body);
    const response=await fetchImpl(put.url,{...opt,method:'PUT',headers:put.headers,body});
    const accepted=[200,201,412].includes(response.status)&&!response.redirected;await cancel(response);
    if(!accepted)return false;
    return !!(await readClear(doc,c,authorize,opt));
   }catch{return false;}
  },
  async verify(doc,c,authorize,options){
   return !!(await read(doc,c,authorize,options));
  }
 };
}
module.exports={BUCKET,MAX_FILE,OVERHEAD,config,expenseAutoEnabled,expenseDownloadEnabled,validDocument,matches,objectPath,seal,unseal,signedRequest,createPrivateExpenseStorage};
