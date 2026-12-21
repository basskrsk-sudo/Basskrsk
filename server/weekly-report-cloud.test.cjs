'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {weeklyFixture}=require('../cloud/analytics-pdf/weekly-vector-fixture.cjs');
const {requiredWeeklyLabels}=require('./weekly-report-cloud-contract.cjs');
const {selectWeeklyCloud,selectOperationalCloud,readConfig,reserveAttempt,readOwnerPdfMode,proposeWeeklyPdfConfig,proposeCompactConfig,encodeCompactValue}=require('./owner-pdf-cloud.cjs');
const {prepareWeeklyCloudArchive}=require('./weekly-report-cloud-archive.cjs');
const now=Date.parse('2026-12-21T06:00:00Z'),fid='d4efheiubajqjon8ie24',sa='aje57ev86nf6p6fihdh3';
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),pdf=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,120)]);
async function tmp(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-weekly-cloud-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
function settings(root){
  const {cities,...labels}=requiredWeeklyLabels(weeklyFixture());
  return {DATA_DIR:root,
    HM_OWNER_PDF_CONFIG:encodeCompactValue({mode:'cloud',approved_month:'2026-12',approved_labels:{...labels,expenses:[]},monthly_limit:3,weekly_pdf:{mode:'cloud',approved_cities:cities}}),
    HM_OWNER_PDF_SA_KEY_B64:Buffer.from(JSON.stringify({id:'k'.repeat(20),service_account_id:sa,private_key:keys.privateKey.export({type:'pkcs8',format:'pem'})})).toString('base64')};
}
test('GD is separately opt-in, pins v4 and shares persistent quota; new labels never reach IAM',async t=>{
  const root=await tmp(t),env=settings(root),r=weeklyFixture(),calls=[];
  assert.deepEqual(Object.keys(env).sort(),['DATA_DIR','HM_OWNER_PDF_CONFIG','HM_OWNER_PDF_SA_KEY_B64']);
  const config=JSON.parse(Buffer.from(env.HM_OWNER_PDF_CONFIG.slice(6),'base64url'));
  const old={...env,HM_OWNER_PDF_CONFIG:encodeCompactValue({mode:'cloud',approved_month:config.approved_month,approved_labels:config.approved_labels,monthly_limit:3})};
  assert.equal(selectWeeklyCloud(old,()=>now),null);
  assert.equal(selectWeeklyCloud({...env,HM_OWNER_PDF_CONFIG:'local'},()=>now),null);
  assert.equal(selectWeeklyCloud({...env,HM_OWNER_PDF_CONFIG:encodeCompactValue({mode:'cloud',...config,weekly_pdf:{mode:'local',approved_cities:[]}})},()=>now),null);
  assert.throws(()=>selectWeeklyCloud({...old,HM_WEEKLY_PDF_MODE:'cloud'},()=>now),{code:'WEEKLY_PDF_CONFIG'});
  assert.throws(()=>selectWeeklyCloud({...env,HM_OWNER_PDF_CONFIG:env.HM_OWNER_PDF_CONFIG.replace(/^cloud_/,'local_')},()=>now),{code:'WEEKLY_PDF_CONFIG'});
  for(const weekly_pdf of [{mode:'fallback',approved_cities:[]},{mode:'cloud',approved_cities:'+7 999 111 22 33'},{mode:'cloud',approved_cities:['+7 999 111 22 33']},{mode:'cloud',approved_cities:['A','A']},{mode:'cloud',approved_cities:[],token:'private'}])
    assert.throws(()=>readConfig({...env,HM_OWNER_PDF_CONFIG:JSON.stringify({mode:'cloud',...config,weekly_pdf})},now),{code:'OWNER_PDF_CONFIG'});
  const c=selectWeeklyCloud(env,()=>now),fetchImpl=async(url,opt)=>{
    calls.push(url);assert.equal(opt.redirect,'error');
    if(url.includes('iam.api'))return Response.json({iamToken:'fixture-token-not-real-123',expiresAt:new Date(now+3600000).toISOString()});
    const p=JSON.parse(opt.body);assert.equal(p.action,'owner-weekly-v4');assert.deepEqual(p.report,r);
    return Response.json({statusCode:200,body:JSON.stringify({ok:true,synthetic:false,requestId:p.requestId,period:r.period.end_local,pages:7,bytes:pdf.length,sha256:crypto.createHash('sha256').update(pdf).digest('hex'),pdfBase64:pdf.toString('base64')})});
  };
  const bad=weeklyFixture();bad.points[0].city='Не утверждено';
  assert.throws(()=>c.render(bad,path.join(root,'bad.pdf'),{fetchImpl}),{code:'OWNER_PDF_LABEL_REVIEW'});
  assert.equal(calls.length,0);
  assert.equal(await reserveAttempt(readConfig(env,now),now),1);
  assert.equal(await selectOperationalCloud(env,()=>now,true).reserve(),2);
  assert.equal(await c.reserve(),3);
  await assert.rejects(c.reserve(),{code:'OWNER_PDF_LIMIT'});
  const out=path.join(root,'ok.pdf');
  await c.render(r,out,{fetchImpl});
  assert.equal(calls.length,2);
  assert.equal(calls[1],'https://functions.yandexcloud.net/'+fid+'?tag=owner-pdf-v4&integration=raw');
  assert.deepEqual(await fs.readFile(out),pdf);
});
test('cloud failure, revoked access, partial publish and discard do not replace old archive',async t=>{
  const root=await tmp(t),baseName='weekly-gd-2026-12-14_2026-12-20',old=baseName+'.pdf',oldExcel=baseName+'.xls';
  await fs.writeFile(path.join(root,old),'old PDF');await fs.writeFile(path.join(root,oldExcel),'old Excel');
  let reserves=0,renders=0,authorized=true;
  const cloud={validate:()=>{},reserve:async()=>{reserves++;},render:async(_,file)=>{renders++;await fs.writeFile(file,pdf);}};
  const args={root,baseName,model:weeklyFixture(),cloud,spreadsheet:()=>'<excel/>',authorize:()=>authorized};
  const untouched=async()=>{
    assert.deepEqual((await fs.readdir(root)).sort(),[old,oldExcel].sort());
    assert.equal(await fs.readFile(path.join(root,old),'utf8'),'old PDF');
    assert.equal(await fs.readFile(path.join(root,oldExcel),'utf8'),'old Excel');
  };
  await assert.rejects(prepareWeeklyCloudArchive({...args,cloud:{...cloud,render:async()=>{throw Error('offline');}}}),/offline/);
  await untouched();
  await assert.rejects(prepareWeeklyCloudArchive({...args,cloud:{...cloud,reserve:async()=>{authorized=false;}}}),/отозван/);
  assert.equal(renders,0);await untouched();authorized=true;
  let links=0;
  await assert.rejects(prepareWeeklyCloudArchive({...args,io:{...fs,link:async(...a)=>{if(++links===2)throw Error('disk error');return fs.link(...a);}}}),/disk error/);
  await untouched();
  const result=await prepareWeeklyCloudArchive(args);
  assert.match(result.pdfName,/-cloud-[a-f0-9]{16}\.pdf$/);assert.notEqual(result.pdfName,old);
  assert.deepEqual(await fs.readFile(result.pdfPath),pdf);assert.equal(await fs.readFile(result.excelPath,'utf8'),'<excel/>');
  await result.discard();await untouched();
});

test('one existing setting is enough; GD preview and subsequent monthly review preserve all previously approved names, cities and slots',async t=>{
  const root=await tmp(t),env=settings(root);
  const old=JSON.parse(Buffer.from(env.HM_OWNER_PDF_CONFIG.slice(6),'base64url'));
  old.approved_labels.points.push('Ранее согласованная точка');
  old.approved_labels.products.push('Ранее согласованный товар');
  old.approved_labels.expenses.push('Логистика');
  old.weekly_pdf.approved_cities.push('Красноярск');
  old.monthly_limit=2;
  const settingsBefore={...env,HM_OWNER_PDF_CONFIG:encodeCompactValue({mode:'cloud',...old})};
  assert.equal(await reserveAttempt(readConfig(settingsBefore,now),now),1);
  const labels=requiredWeeklyLabels(weeklyFixture());
  const result=proposeWeeklyPdfConfig(settingsBefore,labels,now);
  assert.match(result.copyValue,/^local_[A-Za-z0-9_-]+$/);
  assert.equal(readOwnerPdfMode({...settingsBefore,HM_OWNER_PDF_CONFIG:result.copyValue}),'local');
  const candidate=JSON.parse(Buffer.from(result.copyValue.slice(6),'base64url'));
  assert.equal(candidate.monthly_limit,2);
  assert.deepEqual(candidate.weekly_pdf,{mode:'cloud',approved_cities:old.weekly_pdf.approved_cities});
  assert.deepEqual(candidate.approved_labels,old.approved_labels);
  assert.equal(result.message.includes(env.HM_OWNER_PDF_SA_KEY_B64),false);
  assert.equal(result.copyValue.includes(env.HM_OWNER_PDF_SA_KEY_B64),false);
  const activated={...settingsBefore,HM_OWNER_PDF_CONFIG:result.copyValue.replace(/^local_/,'cloud_')};
  assert.equal(await selectWeeklyCloud(activated,()=>now).reserve(),2);
  await assert.rejects(selectOperationalCloud(activated,()=>now).reserve(),{code:'OWNER_PDF_LIMIT'});
  const monthly=proposeCompactConfig(activated,{points:['Новая точка'],products:[],weights:[],expenses:[]},now);
  assert.deepEqual(monthly.weekly_pdf,candidate.weekly_pdf);
  assert.equal(monthly.monthly_limit,2);
  assert.ok(monthly.approved_labels.points.includes('Ранее согласованная точка'));
  assert.ok(monthly.approved_labels.points.includes('Новая точка'));
  assert.deepEqual(monthly.approved_labels.expenses,['Логистика']);
  assert.throws(()=>proposeWeeklyPdfConfig(activated,{...labels,cities:['+7 (999) 123-45-67']},now));
});
