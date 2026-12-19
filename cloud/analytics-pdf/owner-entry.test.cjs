'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {syntheticReport}=require('./synthetic.cjs');
const {projectReport,parseApproved,pageCount}=require('./owner-pdf-contract.cjs');
const {handler,createHandler,parse}=require('./owner-entry.cjs');
const {handler:pilot}=require('./index.js');
function request(){
  const r=syntheticReport();r.generated_at=new Date(r.generated_at).toISOString();
  const labels=parseApproved(JSON.stringify({points:r.points.map(p=>p.name),products:r.products.map(p=>p.name),
    weights:r.products.map(p=>p.weight),expenses:r.expenses.map(e=>e.category)}));
  return {action:'owner-month-v1',requestId:crypto.randomUUID(),report:projectReport(r,labels)};
}
test('production candidate defaults disabled and pilot remains synthetic-only',async()=>{
  delete process.env.HM_OWNER_PDF_ENABLED;
  let renders=0;
  const h=createHandler({render:async()=>{renders++;throw Error();}});
  assert.equal((await h(request())).statusCode,503);
  assert.equal(renders,0);
  process.env.HM_PDF_PILOT_ENABLED='1';
  try{assert.equal((await pilot(request())).statusCode,400);}
  finally{delete process.env.HM_PDF_PILOT_ENABLED;}
});
test('strict request shape, HTTP method, request ID and extra fields rejected before render',async()=>{
  process.env.HM_OWNER_PDF_ENABLED='1';
  const p=request();let renders=0;
  const h=createHandler({render:async()=>{renders++;throw Error();}});
  try{
    assert.deepEqual(parse(p),{requestId:p.requestId,report:p.report});
    assert.deepEqual(parse({httpMethod:'POST',body:JSON.stringify(p)}),{requestId:p.requestId,report:p.report});
    for(const input of [{action:'synthetic-pdf'},{...p,phone:'secret'},{...p,requestId:'bad'},
      {...p,report:{...p.report,orders:[]}},{...p,report:{...p.report,points:Array(46).fill(p.report.points[0])}},
      {httpMethod:'GET',body:JSON.stringify(p)},{httpMethod:'POST',isBase64Encoded:true,body:'e30='},
      {httpMethod:'POST',body:' '.repeat(140000)}]){
      assert.equal((await h(input)).statusCode,400);
    }
    assert.equal(renders,0);
  }finally{delete process.env.HM_OWNER_PDF_ENABLED;}
});
test('render candidate on artificial aggregate DTO, verify report figures, Cyrillic, metadata and digest',async()=>{
  process.env.HM_OWNER_PDF_ENABLED='1';
  const p=request(),temp=fs.mkdtempSync(path.join(os.tmpdir(),'hm-owner-candidate-'));
  try{
    const r=await handler(p);
    assert.equal(r.statusCode,200,r.body);
    const j=JSON.parse(r.body),pdf=Buffer.from(j.pdfBase64,'base64'),file=path.join(temp,'sample.pdf');
    assert.equal(j.synthetic,false);assert.equal(j.requestId,p.requestId);assert.equal(j.period,p.report.period.key);
    assert.equal(j.pages,pageCount(p.report));assert.equal(j.bytes,pdf.length);
    assert.equal(j.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
    fs.writeFileSync(file,pdf);
    const info=execFileSync('pdfinfo',[file],{encoding:'utf8'});
    assert.match(info,/Pages:\s+6\b/);assert.match(info,/Title:.*отчёт собственникам/);
    const text=execFileSync('pdftotext',['-layout',file,'-'],{encoding:'utf8'});
    assert.match(text,/ХвостМаркет/);assert.match(text,/9\s*000/);
    assert.match(text,/Тестовая точка А/);assert.match(text,/Лёгкое говяжье/);
    assert.match(text,/Прогноз на следующие 30 дней/);
    if(process.env.HM_OWNER_SAMPLE_PATH)fs.copyFileSync(file,process.env.HM_OWNER_SAMPLE_PATH);
    console.log(JSON.stringify({candidate:true,fixtureOnly:true,pages:j.pages,bytes:j.bytes}));
  }finally{delete process.env.HM_OWNER_PDF_ENABLED;fs.rmSync(temp,{recursive:true,force:true});}
});
