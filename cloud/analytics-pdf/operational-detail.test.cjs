'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs/promises');
const {periods}=require('./owner-operational-contract.cjs');
const {createHandler}=require('./owner-v3-entry.cjs');
const {validateOperationalDetail}=require('./owner-operational-detail-contract.cjs');
function fixture(){const p=periods(new Date('2026-12-21T06:00:00.000Z')),m={revenue:3500,orders:10,active_points:4},w={...m,profit_with_point:640,unassigned_orders:1};
  return {summary:{as_of:'2026-12-21T06:00:00.000Z',week:{...p.week,current:w,previous:w},decade:{...p.decade,current:m,previous:m},coverage:{threshold_rub:2000,total:10,covered:3,below:7,zero:2}},
    decade_units:{current:21,previous:12},points:[{name:'Тестовая точка А',sales:2,revenue:1000}],products:[{name:'Лёгкое говяжье',weight:'50 г',units:10}]};}
test('v3 accepts only bounded detailed DTO and renders four pages',async()=>{
  process.env.HM_OWNER_PDF_ENABLED='1';
  try{
    const r=fixture(),requestId=crypto.randomUUID(),action='owner-operational-v3';
    assert.throws(()=>validateOperationalDetail({...r,orders:[]}));
    assert.throws(()=>validateOperationalDetail({...r,products:[{...r.products[0],name:'1234567890'}]}));
    assert.throws(()=>validateOperationalDetail({...r,points:[{...r.points[0],sales:11}]}));
    const h=createHandler();
    assert.equal((await h({action,requestId,report:{...r,phone:'private'}})).statusCode,400);
    const result=await h({action,requestId,report:r});assert.equal(result.statusCode,200,result.body);
    const x=JSON.parse(result.body),pdf=Buffer.from(x.pdfBase64,'base64');
    assert.equal(x.pages,4);assert.equal(x.period,'2026-12-20');assert.equal(x.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
    if(process.env.HM_OPERATIONAL_DETAIL_SAMPLE_PATH)await fs.writeFile(process.env.HM_OPERATIONAL_DETAIL_SAMPLE_PATH,pdf);
  }finally{delete process.env.HM_OWNER_PDF_ENABLED;}
});
