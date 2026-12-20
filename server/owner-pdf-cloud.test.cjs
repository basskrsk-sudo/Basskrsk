'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {syntheticReport}=require('../cloud/analytics-pdf/synthetic.cjs');
const {projectReport,validateReport,parseApproved,pageCount}=require('./owner-pdf-contract.cjs');
const {readConfig,monthAt,reserveAttempt,createJwt,renderCloud,selectCloud}=require('./owner-pdf-cloud.cjs');
const {createOwnerMonthSender}=require('./owner-month-report');
const now=Date.parse('2026-12-19T19:00:00Z');
const testId=s=>s.repeat(20);
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const pdf=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,120)]);
function fixture(){
  const r=syntheticReport();
  r.generated_at=new Date(r.generated_at).toISOString();
  r.customer_phone='79999999999';
  r.orders=[{id:'secret-order',phone:'79999999999'}];
  r.points[0].id='secret-point';r.points[0].phone='79999999999';
  return r;
}
function labels(r=fixture()){
  return {points:r.points.map(p=>p.name),products:r.products.map(p=>p.name),
    weights:r.products.map(p=>p.weight).filter(Boolean),expenses:r.expenses.map(p=>p.category).filter(Boolean)};
}
function env(dir,override={}){
  return {DATA_DIR:dir,HM_OWNER_PDF_MODE:'cloud',HM_OWNER_PDF_FUNCTION_ID:testId('f'),
    HM_OWNER_PDF_VERSION_TAG:'owner-pdf-v1',HM_OWNER_PDF_SA_ID:testId('s'),
    HM_OWNER_PDF_SA_KEY_B64:Buffer.from(JSON.stringify({id:testId('k'),service_account_id:testId('s'),
      private_key:keys.privateKey.export({type:'pkcs8',format:'pem'})})).toString('base64'),
    HM_OWNER_PDF_APPROVED_MONTH:'2026-12',HM_OWNER_PDF_MONTHLY_LIMIT:'3',
    HM_OWNER_PDF_APPROVED_LABELS:JSON.stringify(labels()),...override};
}
async function tmp(t){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-owner-cloud-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;
}
test('strict allowlist projects only the required report data and rejects new labels or extra wire fields',()=>{
  const r=fixture(),approved=parseApproved(JSON.stringify(labels(r)));
  const dto=projectReport(r,approved);
  assert.deepEqual(validateReport(dto),dto);
  assert.equal(pageCount(dto),6);
  assert.equal(dto.current.revenue,r.current.revenue);
  assert.equal(dto.points[0].name,r.points[0].name);
  assert.doesNotMatch(JSON.stringify(dto),/79999999999|secret-order|secret-point|customer_phone/);
  assert.throws(()=>validateReport({...dto,orders:[]}),{code:'OWNER_PDF_DTO_INVALID'});
  assert.throws(()=>validateReport({...dto,points:dto.points.map(p=>({...p,phone:'hidden'}))}),{code:'OWNER_PDF_DTO_INVALID'});
  assert.throws(()=>projectReport({...r,points:[{...r.points[0],name:'Новая точка'}]},approved),{code:'OWNER_PDF_LABEL_REVIEW'});
  assert.throws(()=>parseApproved(JSON.stringify({...labels(r),points:['+7 (999) 111-22-33']})));
  assert.throws(()=>projectReport({...r,points:Array(46).fill(r.points[0])},approved));
  assert.throws(()=>validateReport({...dto,daily:[]}));
  assert.throws(()=>validateReport({...dto,current:{...dto.current,revenue:NaN}}));
  assert.equal(pageCount({...dto,points:Array(45).fill(dto.points[0])}),8);
});
test('local default, explicit cloud mode, dedicated identity, pinned tag and manual monthly approval',async t=>{
  const dir=await tmp(t);
  assert.equal(selectCloud({}),null);
  const c=readConfig(env(dir),now);
  assert.equal(c.limit,3);
  assert.equal(monthAt(Date.parse('2026-12-31T21:00:00Z')),'2027-01');
  for(const override of [{HM_OWNER_PDF_MODE:'fallback'},{HM_OWNER_PDF_VERSION_TAG:'$latest'},
    {HM_OWNER_PDF_SA_ID:'aje0incu0mskuknm4jf0'},{HM_OWNER_PDF_MONTHLY_LIMIT:'101'},
    {DATA_DIR:'relative'},{HM_OWNER_PDF_SA_KEY_B64:'notakey'},
    {HM_OWNER_PDF_APPROVED_LABELS:'{}'}]){
    assert.throws(()=>readConfig(env(dir,override),now),{code:'OWNER_PDF_CONFIG'});
  }
  assert.throws(()=>readConfig(env(dir),Date.parse('2027-01-01T00:00:00Z')),{code:'OWNER_PDF_BUDGET_NOT_APPROVED'});
  assert.throws(()=>readConfig(env(dir),Date.parse('2026-12-31T20:59:30Z')),{code:'OWNER_PDF_BUDGET_NOT_APPROVED'});
});
test('persistent exclusive budget slots are not reused after failures or restarts',async t=>{
  const dir=await tmp(t),cfg=readConfig(env(dir),now);
  const results=await Promise.allSettled(Array.from({length:6},()=>reserveAttempt(cfg,now)));
  assert.deepEqual(results.filter(x=>x.status==='fulfilled').map(x=>x.value).sort(),[1,2,3]);
  assert.ok(results.filter(x=>x.status==='rejected').every(x=>x.reason.code==='OWNER_PDF_LIMIT'));
  await assert.rejects(reserveAttempt(readConfig(env(dir),now),now),{code:'OWNER_PDF_LIMIT'});
  await assert.rejects(reserveAttempt(cfg,Date.parse('2027-01-01T00:00:00Z')),{code:'OWNER_PDF_BUDGET_NOT_APPROVED'});
  const slots=await fs.readdir(path.join(dir,'hm-owner-pdf-budget-v1','2026-12'));
  assert.equal(slots.length,3);
});
test('IAM JWT uses PS256, correct key identity and five-minute expiry',async t=>{
  const cfg=readConfig(env(await tmp(t)),now),jwt=createJwt(cfg,now);
  const [header,body,sig]=jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header,'base64url')),{typ:'JWT',alg:'PS256',kid:cfg.keyId});
  assert.deepEqual(JSON.parse(Buffer.from(body,'base64url')),{iss:cfg.sa,aud:'https://iam.api.cloud.yandex.net/iam/v1/tokens',iat:Math.floor(now/1000),exp:Math.floor(now/1000)+300});
  assert.equal(crypto.verify('sha256',Buffer.from(header+'.'+body),{key:keys.publicKey,padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32},Buffer.from(sig,'base64url')),true);
});
function mockFetch(calls,{mutate=()=>{},status=200}={}){
  return async(url,options)=>{
    const payload=JSON.parse(options.body);calls.push({url,options,payload});
    assert.equal(options.redirect,'error');
    if(calls.length===1)return Response.json({iamToken:'fixture-token-not-real-123',expiresAt:new Date(now+3600000).toISOString()});
    const result={ok:true,synthetic:false,requestId:payload.requestId,period:payload.report.period.key,
      pages:pageCount(payload.report),bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),
      pdfBase64:pdf.toString('base64')};
    mutate(result);
    return Response.json({statusCode:status,body:JSON.stringify(result)});
  };
}
test('one bounded private request, exact version, integrity check and no customer or payment details',async t=>{
  const dir=await tmp(t),cfg=readConfig(env(dir),now),file=path.join(dir,'report.pdf'),calls=[];
  await renderCloud(cfg,fixture(),file,{fetchImpl:mockFetch(calls),now:()=>now});
  assert.deepEqual(await fs.readFile(file),pdf);
  assert.equal(calls.length,2);
  assert.equal(calls[0].url,'https://iam.api.cloud.yandex.net/iam/v1/tokens');
  assert.equal(calls[1].url,'https://functions.yandexcloud.net/'+cfg.functionId+'?tag=owner-pdf-v1&integration=raw');
  assert.equal(calls[1].options.headers.authorization,'Bearer fixture-token-not-real-123');
  assert.doesNotMatch(JSON.stringify(calls[1].payload),/79999999999|secret-point|secret-order/);
  assert.equal(calls[1].payload.report.current.revenue,9000);
});
test('failed remote response is never retried, unapproved labels never leave the server',async t=>{
  const dir=await tmp(t),cfg=readConfig(env(dir),now),file=path.join(dir,'report.pdf');
  for(const mutate of [r=>r.sha256='bad',r=>r.requestId='wrong',r=>r.synthetic=true,r=>r.pages=7]){
    const calls=[];
    await assert.rejects(renderCloud(cfg,fixture(),file,{fetchImpl:mockFetch(calls,{mutate}),now:()=>now}));
    assert.equal(calls.length,2);
    await assert.rejects(fs.stat(file),{code:'ENOENT'});
  }
  const calls=[],r=fixture();r.points[0].name='Новая точка';
  await assert.rejects(renderCloud(cfg,r,file,{fetchImpl:mockFetch(calls),now:()=>now}),{code:'OWNER_PDF_LABEL_REVIEW'});
  assert.equal(calls.length,0);
});
test('owner sender checks permissions, reserves before reads, releases maintenance before cloud, and never invokes local renderer',async()=>{
  let authorized=true;
  const calls=[];
  const sender=createOwnerMonthSender({
    authorize:()=>authorized,now:()=>new Date(now),
    selectCloud:()=>({reserve:async()=>calls.push('reserve'),render:async(report,file)=>{
      calls.push('cloud');assert.equal(report.current.revenue,9000);await fs.writeFile(file,pdf);
    }}),
    collect:async()=>{calls.push('collect');return fixture();},
    acquireMaintenance:()=>{calls.push('maintenance');return ()=>calls.push('release');},
    acquirePdf:()=>{throw Error('Local PDF slot is forbidden');},
    render:()=>{throw Error('Local render is forbidden');},
    upload:async()=>{calls.push('upload');return {message_id:123};}
  });
  assert.equal((await sender('1','1','2026-11')).ok,true);
  assert.deepEqual(calls,['maintenance','reserve','collect','release','cloud','upload']);
  authorized=false;
  assert.equal((await sender('1','1','2026-11')).ok,false);
  assert.equal(calls.length,6);
});
test('exhausted budget does not read database; remote failures or revoked rights do not fall back or upload',async()=>{
  for(const mode of ['budget','cloud','revoked']){
    const calls=[];let authorized=true;
    const sender=createOwnerMonthSender({
      authorize:()=>authorized,now:()=>new Date(now),
      selectCloud:()=>({reserve:async()=>{calls.push('reserve');if(mode==='budget')throw Error('limit');},
        render:async()=>{calls.push('cloud');throw Error('remote error');}}),
      collect:async()=>{calls.push('collect');if(mode==='revoked')authorized=false;return fixture();},
      acquireMaintenance:()=>()=>calls.push('release'),
      acquirePdf:()=>{calls.push('local-slot');throw Error();},
      render:()=>{calls.push('local-render');throw Error();},
      upload:async()=>{calls.push('upload');return {message_id:1};}
    });
    assert.equal((await sender('1','1','2026-11')).ok,false);
    assert.deepEqual(calls,mode==='budget'?['reserve','release']:mode==='revoked'?['reserve','collect','release']:['reserve','collect','release','cloud']);
  }
});

test('local setup proposes exact labels, escapes Telegram HTML and validates key syntax without approving anything',async t=>{
  const {prepareOwnerPdfSetup,proposeLabels}=require('./owner-pdf-setup.cjs');
  const r=fixture();
  r.points[0].name='Точка А & Б <товары>';
  const settings=env(await tmp(t),{HM_OWNER_PDF_MODE:'local',HM_OWNER_PDF_APPROVED_LABELS:'',HM_OWNER_PDF_APPROVED_MONTH:''});
  const result=prepareOwnerPdfSetup(r,settings,now);
  assert.equal(result.ok,true);
  assert.equal(result.parseMode,'HTML');
  assert.match(result.message,/Точка А &amp; Б &lt;товары&gt;/);
  assert.match(result.message,/Локальная проверка формата ключа и настроек пройдена/);
  assert.doesNotMatch(result.message,/79999999999|secret-order|secret-point|PRIVATE KEY|9000/);
  assert.equal(result.message.includes(settings.HM_OWNER_PDF_SA_KEY_B64),false);
  assert.equal(settings.HM_OWNER_PDF_MODE,'local');
  assert.equal(settings.HM_OWNER_PDF_APPROVED_MONTH,'');
  assert.equal(settings.HM_OWNER_PDF_APPROVED_LABELS,'');
  const raw=proposeLabels(r);
  assert.equal(JSON.parse(raw).points.includes(r.points[0].name),true);
  assert.deepEqual(validateReport(projectReport(r,parseApproved(raw))),projectReport(r,parseApproved(raw)));
  assert.match(prepareOwnerPdfSetup(r,{...settings,HM_OWNER_PDF_SA_KEY_B64:'invalid'},now).message,/ещё не подтверждены/);
  r.points[0].name='79999999999';
  assert.throws(()=>proposeLabels(r),{code:'OWNER_PDF_SETUP_DTO'});
});
test('setup preview shares the local read gate, respects permissions and never reserves or renders PDF',async()=>{
  const calls=[];let authorized=true;
  const sender=createOwnerMonthSender({
    authorize:()=>authorized,now:()=>new Date(now),
    selectCloud:()=>{throw Error('Cloud selection forbidden in setup');},
    collect:async period=>{calls.push('collect:'+period.key);return fixture();},
    prepareSetup:(report,at)=>{calls.push('preview');assert.equal(at,now);return {ok:true,message:'labels',parseMode:'HTML'};},
    acquireMaintenance:()=>{calls.push('gate');return ()=>calls.push('release');},
    acquirePdf:()=>{throw Error('Local PDF slot forbidden in setup');},
    render:()=>{throw Error('Render forbidden in setup');},
    upload:()=>{throw Error('Upload forbidden in setup');}
  });
  const result=await sender('1','1','labels 2026-11');
  assert.equal(result.ok,true);
  assert.equal(result.parseMode,'HTML');
  assert.deepEqual(calls,['gate','collect:2026-11','release','preview']);
  authorized=false;
  assert.equal((await sender('1','1','labels')).ok,false);
  assert.equal(calls.length,4);
});
test('setup preview does not reveal labels if authorization is revoked during collection',async()=>{
  let authorized=true;
  const sender=createOwnerMonthSender({
    authorize:()=>authorized,now:()=>new Date(now),
    acquireMaintenance:()=>()=>{},
    collect:async()=>{authorized=false;return fixture();},
    prepareSetup:()=>{throw Error('Preview must not be called after revocation');},
    selectCloud:()=>{throw Error('Cloud selection forbidden');}
  });
  const result=await sender('1','1','labels');
  assert.equal(result.ok,false);
  assert.match(result.message,/отозван/);
});
