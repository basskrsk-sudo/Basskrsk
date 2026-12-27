'use strict';
// Reuse the already configured, fixed PDF IAM identity. No credentials in
// URLs, no new accounts, static keys, external configuration, or timers.
const crypto=require('node:crypto');
const {connection,jwt,boundedJson,SA}=require('./settlement-pdf-cloud.cjs');
const FOLDER='b1ga2ubagm7oghmjb5i1';
const PRIVATE_BUCKET='hvostmarket-private-salon-media-'+FOLDER;
const PUBLIC_BUCKET='hvostmarket-public-media-'+FOLDER;
const IAM='https://iam.api.cloud.yandex.net/iam/v1/tokens';
const EPHEMERAL='https://iam.api.cloud.yandex.net/iam/aws-compatibility/v1/ephemeralAccessKeys';
const STORAGE='https://storage.api.cloud.yandex.net/storage/v1/buckets/';
const BASE='https://storage.yandexcloud.net/';
const SETTING='existing_cloud_storage_enabled_v1';
const KEY_TABLE='expense_shared_recovery_key';
const MIN_CAP=8*1024*1024,MAX_CAP=128*1024*1024;
const SALON_POLICY=JSON.stringify({Version:'2012-10-17',Statement:[{Effect:'Allow',Principal:'*',Action:['s3:GetObject'],Resource:['arn:aws:s3:::'+PRIVATE_BUCKET+'/salon/*']}]});
const okText=(s,min,max)=>typeof s==='string'&&s.length>=min&&s.length<=max&&!/\s/.test(s);
function validBucket(b,name){
 const flags=b?.anonymousAccessFlags,acl=b?.acl||{};
 const size=String(b?.maxSize||'');
 return [PRIVATE_BUCKET,PUBLIC_BUCKET].includes(name)&&b?.name===name&&b.folderId===FOLDER&&
  b.defaultStorageClass==='STANDARD'&&/^[1-9]\d{0,8}$/.test(size)&&Number(size)>=MIN_CAP&&Number(size)<=MAX_CAP&&
  !!flags&&typeof flags==='object'&&!Array.isArray(flags)&&Object.keys(flags).every(k=>['read','list','configRead'].includes(k))&&
  (flags.read===true)===(name===PUBLIC_BUCKET)&&flags.list!==true&&flags.configRead!==true&&
  (b.policy==null||b.policy===''||b.policy==='{}'||(typeof b.policy==='object'&&!Array.isArray(b.policy)&&Object.keys(b.policy).length===0))&&
  Object.keys(acl).every(k=>k==='grants')&&Array.isArray(acl.grants||[])&&(acl.grants||[]).every(g=>g?.grantType==='GRANT_TYPE_ACCOUNT')&&
  (b.versioning==null||b.versioning==='VERSIONING_DISABLED')&&!b.lifecycleRules?.length;
}
function createExistingCloud({env=process.env,fetchImpl=(...a)=>globalThis.fetch(...a),clock=Date.now,
 backupStatus=()=>require('./backup').getBackupRuntimeStatus('cached'),
 healthy=()=>require('./site-health').canInspectPersistentStorage()}={}){
 let active=false,master=null,keyCreated=null,authCache=null,authFlight=null,authRetryAt=0,signer=null,signFlight=null,signRetryAt=0,activating=false;
 let lastRaw=null,parsed=null;
 const sameEnv=e=>e===env;
 function credential(e){
  if(!sameEnv(e))return null;
  const raw=e.HM_SETTLEMENT_PDF_SA_KEY_B64||e.HM_OWNER_PDF_SA_KEY_B64||'';
  if(raw!==lastRaw){lastRaw=raw;parsed=null;authCache=null;signer=null;authRetryAt=0;signRetryAt=0;
   try{parsed=connection(e);}catch{}
  }
  return parsed;
 }
 const configured=e=>!!credential(e);
 const enabled=e=>active&&configured(e);
 function loadKey(db){
  db.exec('CREATE TABLE IF NOT EXISTS '+KEY_TABLE+' (id INTEGER PRIMARY KEY CHECK(id=1), key_hex TEXT NOT NULL, created_at TEXT NOT NULL)');
  const row=db.prepare('SELECT key_hex,created_at FROM '+KEY_TABLE+' WHERE id=1').get();
  master=row&&/^[a-f0-9]{64}$/.test(row.key_hex)&&row.key_hex.length===64?Buffer.from(row.key_hex,'hex'):null;
  keyCreated=master?Date.parse(row.created_at):null;
 }
 function initialize(db){
  try{
   active=db.prepare('SELECT value FROM site_settings WHERE key=?').get(SETTING)?.value==='1';
   // No schema write if the shared mode has never been activated.
   if(active){loadKey(db);if(!master||!Number.isFinite(keyCreated))active=false;}
  }catch{active=false;master=null;keyCreated=null;}
 }
 async function post(url,body,bearer,timeout=4000){
  const res=await fetchImpl(url,{method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
   headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},
   body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
  return boundedJson(res,32768);
 }
 async function token(e=env){
  const c=credential(e);if(!c)return null;
  const now=clock();
  if(authCache&&authCache.expires>now+60000)return authCache.token;
  if(authFlight)return authFlight;
  if(now<authRetryAt)return null;
  const original=lastRaw;
  authFlight=(async()=>{
   try{
    const a=await post(IAM,{jwt:jwt(c,clock())});
    const expires=Date.parse(a.expiresAt);
    if(lastRaw!==original||!okText(a.iamToken,16,16384)||expires<=clock()+60000)throw Error();
    authCache={token:a.iamToken,expires};return a.iamToken;
   }catch{authRetryAt=clock()+60000;return null;}
  })();
  try{return await authFlight;}finally{authFlight=null;}
 }
 function salonSigner(e=env){
  return enabled(e)&&signer&&signer.expires>clock()+150000?signer:null;
 }
 async function prepareSalonSigner(e=env){
  if(!enabled(e)||e.HM_SALON_MEDIA_DELIVERY==='0')return null;
  if(salonSigner(e))return signer;
  if(signFlight)return signFlight;
  if(clock()<signRetryAt)return null;
  signFlight=(async()=>{
   try{
    const bearer=await token(e);if(!bearer||!enabled(e))return null;
    const r=await post(EPHEMERAL,{subjectId:SA,sessionName:'hvostmarket-salon-read',policy:SALON_POLICY,duration:'900s'},bearer,3500);
    const expires=Date.parse(r.expiresAt);
    if(!enabled(e)||!okText(r.accessKeyId,12,128)||!/^[A-Za-z0-9_-]+$/.test(r.accessKeyId)||
      !okText(r.secret,20,256)||!/^[A-Za-z0-9_+/=-]+$/.test(r.secret)||
      !okText(r.sessionToken,16,1500)||!/^[A-Za-z0-9._~+/=-]+$/.test(r.sessionToken)||
      expires<=clock()+150000||expires>clock()+1000000)throw Error();
    signer={id:r.accessKeyId,secret:r.secret,sessionToken:r.sessionToken,expires};return signer;
   }catch{signRetryAt=clock()+600000;return null;}
  })();
  try{return await signFlight;}finally{signFlight=null;}
 }
 async function statusOnly(url,bearer){
  const res=await fetchImpl(url,{method:'GET',redirect:'error',credentials:'omit',cache:'no-store',
    headers:bearer?{Authorization:'Bearer '+bearer}:{},signal:AbortSignal.timeout(3500)});
  const status=res.redirected?0:res.status;
  try{await res.body?.cancel();}catch{}return status;
 }
 async function preflight(authorize){
  if(!configured(env))return 'старый авторизованный ключ PDF не найден';
  const bearer=await token(env);if(!bearer)return 'Яндекс не подтвердил старый ключ';
  for(const name of [PUBLIC_BUCKET,PRIVATE_BUCKET]){
   if(!authorize())return 'доступ изменился';
   try{
    const r=await fetchImpl(STORAGE+name+'?view=VIEW_FULL',{method:'GET',redirect:'error',credentials:'omit',cache:'no-store',
     headers:{Authorization:'Bearer '+bearer},signal:AbortSignal.timeout(3500)});
    if(!validBucket(await boundedJson(r,32768),name))return 'не подтверждены настройки или размер '+(name===PRIVATE_BUCKET?'закрытого':'публичного')+' бакета';
    const list=BASE+name+'?list-type=2&max-keys=1';
    if(await statusOnly(list,bearer)!==200||![401,403].includes(await statusOnly(list,null)))
      return 'не подтверждены права или закрытый список '+(name===PRIVATE_BUCKET?'закрытого':'публичного')+' бакета';
   }catch{return 'старому аккаунту недоступен '+(name===PRIVATE_BUCKET?'закрытый':'публичный')+' бакет или его настройки';}
  }
  return null;
 }
 function expenseMaster(e=env){return enabled(e)&&master?Buffer.from(master):null;}
 function expenseKeyBackedUp(e=env){
  if(!expenseMaster(e)||!Number.isFinite(keyCreated))return false;
  try{
   const b=backupStatus(),last=Date.parse(b.last_success_at||'');
   return b.configured&&b.schedule_known&&last>keyCreated;
  }catch{return false;}
 }
 async function activate(db,authorize){
  if(activating)return {ok:false,reason:'проверка уже выполняется'};
  activating=true;
  try{
   if(!authorize()||!healthy()||backupStatus().running)return {ok:false,reason:'нет безопасного допуска к хранилищу'};
   const issue=await preflight(authorize);if(issue)return {ok:false,reason:issue};
   if(!authorize()||!healthy()||backupStatus().running)return {ok:false,reason:'началось обслуживание или доступ изменился'};
   // Independent random recovery key, included in the existing private
   // SQLite snapshot/email, not derived from session or IAM secrets.
   loadKey(db);
   if(!master){
    if(db.prepare('SELECT id FROM '+KEY_TABLE+' WHERE id=1').get())return {ok:false,reason:'существующий ключ восстановления повреждён; не заменяем'};
    db.prepare('INSERT INTO '+KEY_TABLE+'(id,key_hex,created_at) VALUES(1,?,?)').run(crypto.randomBytes(32).toString('hex'),new Date(clock()).toISOString());
    loadKey(db);
   }
   if(!master||!Number.isFinite(keyCreated)||!authorize())return {ok:false,reason:'ключ восстановления не подтверждён'};
   db.prepare('INSERT INTO site_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime(\'now\')').run(SETTING,'1');
   active=true;
   const available=!!await prepareSalonSigner(env);
   return {ok:true,salonSigner:available};
  }catch{return {ok:false,reason:'настройка не подтверждена'};}
  finally{activating=false;}
 }
 function deactivate(db,authorize){
  try{if(activating||!authorize())return false;
   // A backed-up plan may already have removed local evidence.
   const cols=db.prepare('PRAGMA table_info(expense_document_cloud_backups)').all();
   if(cols.some(c=>c.name==='local_state')&&db.prepare('SELECT 1 FROM expense_document_cloud_backups WHERE local_state IS NOT NULL LIMIT 1').get())return false;
   db.prepare('INSERT INTO site_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=datetime(\'now\')').run(SETTING,'0');
   active=false;signer=null;return true;
  }catch{return false;}
 }
 return {initialize,configured,enabled,token,salonSigner,prepareSalonSigner,expenseMaster,expenseKeyBackedUp,activate,deactivate};
}
const existingCloud=createExistingCloud();
module.exports={PUBLIC_BUCKET,PRIVATE_BUCKET,FOLDER,SETTING,KEY_TABLE,validBucket,createExistingCloud,existingCloud};
