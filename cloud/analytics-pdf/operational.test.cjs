'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises');
const {periods}=require('./owner-operational-contract.cjs');
const {createHandler}=require('./owner-v2-entry.cjs');
const {pageModel}=require('./operational-render.cjs');
const fixture=()=>{const p=periods(new Date('2026-12-21T06:00:00.000Z')),m={revenue:3500,orders:10,active_points:4},w={...m,profit_with_point:640,unassigned_orders:1};return {as_of:'2026-12-21T06:00:00.000Z',week:{...p.week,current:w,previous:{...w,revenue:2000}},decade:{...p.decade,current:m,previous:{...m,revenue:2100}},coverage:{threshold_rub:2000,total:10,covered:3,below:7,zero:2}};};
test('v2 delegates month action and rejects invalid operational requests before rendering',async()=>{
  process.env.HM_OWNER_PDF_ENABLED='1';let rendered=0,delegated=0;
  try{
    const h=createHandler({monthly:async()=>{delegated++;return {statusCode:200};},render:async()=>{rendered++;throw Error();}});
    assert.equal((await h({action:'owner-month-v1'})).statusCode,200);assert.equal(delegated,1);
    const requestId=crypto.randomUUID();assert.equal((await h({action:'owner-operational-v2',requestId,report:{...fixture(),customer:'private'}})).statusCode,400);assert.equal(rendered,0);
    assert.equal((await h({httpMethod:'GET',body:'{}'})).statusCode,400);
  }finally{delete process.env.HM_OWNER_PDF_ENABLED;}
  assert.equal((await createHandler()({action:'owner-operational-v2',requestId:crypto.randomUUID(),report:fixture()})).statusCode,503);
});
test('render real two-page PDF with correct dates and digest',async()=>{
  process.env.HM_OWNER_PDF_ENABLED='1';const r=fixture(),requestId=crypto.randomUUID();assert.equal(pageModel(r).length,2);
  try{
    const result=await createHandler()({action:'owner-operational-v2',requestId,report:r});assert.equal(result.statusCode,200);
    const data=JSON.parse(result.body),pdf=Buffer.from(data.pdfBase64,'base64');assert.equal(data.requestId,requestId);assert.equal(data.pages,2);assert.equal(data.period,'2026-12-20');assert.equal(data.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
    if(process.env.HM_OPERATIONAL_SAMPLE_PATH)await fs.writeFile(process.env.HM_OPERATIONAL_SAMPLE_PATH,pdf);
  }finally{delete process.env.HM_OWNER_PDF_ENABLED;}
});
