'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises');
const {weeklyFixture}=require('./weekly-vector-fixture.cjs');
const {createHandler}=require('./owner-v4-entry.cjs');
const {validateWeeklyCloudModel,requiredWeeklyLabels,approveWeeklyCloudModel,parseWeeklyCities}=require('./weekly-report-cloud-contract.cjs');
test('weekly wire rejects arbitrary fields, unsafe text, dates, labels and oversized arrays',()=>{
  const r=weeklyFixture(),labels=requiredWeeklyLabels(r);
  const approved=Object.fromEntries(['points','products','weights'].map(k=>[k,new Set(labels[k])]));
  const cities=parseWeeklyCities(labels.cities.join(';'));
  assert.equal(approveWeeklyCloudModel(r,approved,cities),r);
  const mutations=[
    x=>x.current.orders=[{phone:'private'}],
    x=>x.points[0].phone='private',
    x=>x.alerts[0]='Сообщение клиента: secret',
    x=>x.growth_plan.alerts[0].detail='Неизвестный произвольный текст',
    x=>x.bsc.perspectives[0].kpis[0].name='Неизвестное поле',
    x=>x.points[0].name='+7 (999) 111-22-33',
    x=>x.daily[0].date='2026-12-13',
    x=>x.daily.push(x.daily[0]),
    x=>x.points.push(x.points[0]),
    x=>x.current.revenue=NaN,
    x=>x.growth_plan.quarterly.quarters[0].period='client id',
  ];
  for(const mutate of mutations){const x=weeklyFixture();mutate(x);assert.throws(()=>validateWeeklyCloudModel(x),{code:'WEEKLY_PDF_DTO'});}
  for(const mutate of [x=>x.points[0].city='Новый город',x=>x.products[0].weight='300 г',x=>x.alerts[0]='Без продаж: Неизвестная точка.']){
    const x=weeklyFixture();mutate(x);
    assert.throws(()=>approveWeeklyCloudModel(x,approved,cities),{code:'OWNER_PDF_LABEL_REVIEW'});
  }
  assert.throws(()=>parseWeeklyCities('abc;abc'));
});
test('v4 renders a real artificial seven-page PDF and preserves old action routing',async()=>{
  const old=process.env.HM_OWNER_PDF_ENABLED;
  process.env.HM_OWNER_PDF_ENABLED='1';
  try{
    const r=weeklyFixture(),requestId='12345678-1234-4234-8234-123456789abc',action='owner-weekly-v4';
    const calls=[],h=createHandler({legacy:async x=>{calls.push(x.action);return {statusCode:202};}});
    for(const a of ['owner-month-v1','owner-operational-v2','owner-operational-v3'])assert.equal((await h({action:a})).statusCode,202);
    assert.equal(calls.length,3);
    const bad=await h({action,requestId,report:{...r,customer_phone:'private'}});assert.equal(bad.statusCode,400);
    assert.doesNotMatch(bad.body,/private/);
    const out=await h({action,requestId,report:r});assert.equal(out.statusCode,200,out.body);
    const x=JSON.parse(out.body),pdf=Buffer.from(x.pdfBase64,'base64');
    assert.equal(x.pages,7);assert.equal(x.period,r.period.end_local);
    assert.equal(x.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
    assert.equal(x.bytes,pdf.length);
    if(process.env.HM_WEEKLY_V4_SAMPLE_PATH)await fs.writeFile(process.env.HM_WEEKLY_V4_SAMPLE_PATH,pdf,{mode:0o600});
  }finally{if(old===undefined)delete process.env.HM_OWNER_PDF_ENABLED;else process.env.HM_OWNER_PDF_ENABLED=old;}
});
