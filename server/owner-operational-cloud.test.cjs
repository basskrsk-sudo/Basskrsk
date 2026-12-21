'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {periods}=require('./owner-operational-contract.cjs');
const {readConfig,reserveAttempt,selectOperationalCloud,renderOperationalCloud}=require('./owner-pdf-cloud.cjs');
const now=Date.parse('2026-12-21T06:00:00.000Z'),fid='d4efheiubajqjon8ie24',sa='aje57ev86nf6p6fihdh3';
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),pdf=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,120)]);
function env(dir){return {DATA_DIR:dir,HM_OWNER_PDF_CONFIG:JSON.stringify({mode:'cloud',approved_month:'2026-12',approved_labels:{points:[],products:[],weights:[],expenses:[]},monthly_limit:2}),
 HM_OWNER_PDF_SA_KEY_B64:Buffer.from(JSON.stringify({id:'k'.repeat(20),service_account_id:sa,private_key:keys.privateKey.export({type:'pkcs8',format:'pem'})})).toString('base64')};}
function report(){const p=periods(new Date(now)),m={revenue:100,orders:1,active_points:1},w={...m,profit_with_point:43,unassigned_orders:0};
 return {as_of:new Date(now).toISOString(),week:{...p.week,current:w,previous:w},decade:{...p.decade,current:m,previous:m},coverage:{threshold_rub:2000,total:1,covered:0,below:1,zero:0}};}
test('monthly and operational PDF share the same persistent budget and keep independent pinned tags',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-ops-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const settings=env(dir),monthly=readConfig(settings,now);
  assert.equal(monthly.tag,'owner-pdf-v1');
  assert.equal(await reserveAttempt(monthly,now),1);
  assert.equal(await selectOperationalCloud(settings,()=>now).reserve(),2);
  await assert.rejects(reserveAttempt(readConfig(settings,now),now),{code:'OWNER_PDF_LIMIT'});
  await assert.rejects(selectOperationalCloud(settings,()=>now).reserve(),{code:'OWNER_PDF_LIMIT'});
});
test('operational transport validates aggregate-only contract before IAM, verifies digest and does not retry',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-ops-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const cfg={...readConfig(env(dir),now),tag:'owner-pdf-v2'},calls=[];
  const fetchImpl=async(url,opt)=>{calls.push({url,opt});assert.equal(opt.redirect,'error');
    if(url.includes('iam.api'))return Response.json({iamToken:'fixture-token-not-real-123',expiresAt:new Date(now+3600000).toISOString()});
    const p=JSON.parse(opt.body);assert.equal(p.action,'owner-operational-v2');assert.deepEqual(p.report,report());
    return Response.json({statusCode:200,body:JSON.stringify({ok:true,synthetic:false,requestId:p.requestId,period:p.report.week.current_period.end,pages:2,bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')})});
  };
  const output=path.join(dir,'report.pdf');
  await assert.rejects(renderOperationalCloud(cfg,{...report(),phone:'1234567890'},output,{fetchImpl,now:()=>now}));
  assert.equal(calls.length,0);
  await renderOperationalCloud(cfg,report(),output,{fetchImpl,now:()=>now});
  assert.equal(calls.length,2);
  assert.equal(calls[1].url,'https://functions.yandexcloud.net/'+fid+'?tag=owner-pdf-v2&integration=raw');
  assert.deepEqual(await fs.readFile(output),pdf);
  const failed=async(url,opt)=>{calls.push({url,opt});if(url.includes('iam.api'))return Response.json({iamToken:'fixture-token-not-real-123',expiresAt:new Date(now+3600000).toISOString()});return Response.json({statusCode:500,body:'{}'});};
  await assert.rejects(renderOperationalCloud(cfg,report(),path.join(dir,'bad.pdf'),{fetchImpl:failed,now:()=>now}));
  assert.equal(calls.length,4);
});

test('v3 shares quota, checks names locally, previews without invocation',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-ops-detail-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const settings=env(dir),r={summary:report(),decade_units:{current:1,previous:0},points:[{name:'Точка А',sales:1,revenue:100}],products:[{name:'Лёгкое',weight:'50 г',units:1}]};
  const {renderOperationalDetailCloud,proposeOperationalDetailConfig}=require('./owner-pdf-cloud.cjs');
  const preview=proposeOperationalDetailConfig(settings,r,now);
  assert.match(preview.copyValue,/^local_/);assert.equal(readConfig({...settings,HM_OWNER_PDF_CONFIG:preview.copyValue},now),null);
  const enabled={...settings,HM_OWNER_PDF_CONFIG:preview.copyValue.replace(/^local_/,'cloud_')};
  const cfg={...readConfig(enabled,now),tag:'owner-pdf-v3'},calls=[];
  const fetchImpl=async(url,opt)=>{calls.push(url);
    if(url.includes('iam.api'))return Response.json({iamToken:'fixture-token-not-real-123',expiresAt:new Date(now+3600000).toISOString()});
    const p=JSON.parse(opt.body);assert.equal(p.action,'owner-operational-v3');assert.deepEqual(p.report,r);
    return Response.json({statusCode:200,body:JSON.stringify({ok:true,synthetic:false,requestId:p.requestId,period:p.report.summary.decade.current_period.end,pages:4,bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')})});
  };
  const out=path.join(dir,'detail.pdf');
  await assert.rejects(renderOperationalDetailCloud({...readConfig(settings,now),tag:'owner-pdf-v3'},r,out,{fetchImpl,now:()=>now}),{code:'OWNER_PDF_LABEL_REVIEW'});
  await assert.rejects(renderOperationalDetailCloud(cfg,{...r,phone:'1234567890'},out,{fetchImpl,now:()=>now}),{code:'OWNER_PDF_DTO'});
  assert.equal(calls.length,0);
  assert.equal(await selectOperationalCloud(enabled,()=>now,true).reserve(),1);
  assert.equal(await selectOperationalCloud(enabled,()=>now).reserve(),2);
  await assert.rejects(reserveAttempt(readConfig(enabled,now),now),{code:'OWNER_PDF_LIMIT'});
  await renderOperationalDetailCloud(cfg,r,out,{fetchImpl,now:()=>now});
  assert.equal(calls.length,2);assert.equal(calls[1],'https://functions.yandexcloud.net/'+fid+'?tag=owner-pdf-v3&integration=raw');
  assert.deepEqual(await fs.readFile(out),pdf);
});
