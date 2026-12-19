'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {handler,createHandler,parse}=require('./index');
const {buildMonthPages}=require('./owner-month-layout.cjs');
const {syntheticReport}=require('./synthetic.cjs');
test('synthetic-only contract rejects additional payloads, wrong HTTP methods and encoded bodies',async()=>{
  for(const event of [null,[],{}, {action:'ownerpdf'}, {action:'synthetic-pdf',report:{}},
    {httpMethod:'GET',body:'{"action":"synthetic-pdf"}'}, {httpMethod:'POST',isBase64Encoded:true,body:'e30='},
    {httpMethod:'POST',body:'{"action":"synthetic-pdf","phone":"x"}'}])assert.equal(parse(event),null);
  assert.deepEqual(parse({action:'synthetic-pdf'}),{action:'synthetic-pdf'});
  assert.deepEqual(parse({httpMethod:'POST',body:'{"action":"synthetic-pdf"}'}),{action:'synthetic-pdf'});
  let calls=0;const h=createHandler({render:async()=>{calls++;throw Error('hidden');}});
  delete process.env.HM_PDF_PILOT_ENABLED;
  assert.equal((await h({action:'synthetic-pdf'})).statusCode,503);
  process.env.HM_PDF_PILOT_ENABLED='1';
  assert.equal((await h({action:'synthetic-pdf',data:{}})).statusCode,400);
  assert.equal(calls,0);
  const r=await h({action:'synthetic-pdf'});
  assert.equal(r.statusCode,500);assert.deepEqual(JSON.parse(r.body),{ok:false,code:'render_failed'});
});
test('existing owner-report layout is represented by six pages of bounded vector operations',()=>{
  const pages=buildMonthPages(syntheticReport());
  assert.equal(pages.length,6);
  for(const page of pages)for(const op of page){
    assert.ok(['rect','text'].includes(op.type));
    assert.ok(Number.isFinite(op.x)&&Number.isFinite(op.y));
    if(op.type==='text')assert.doesNotMatch(op.value,/NaN|undefined|Infinity/);
  }
  assert.ok(pages[0].some(o=>o.type==='text'&&o.value.includes('9 000 ₽')));
});
test('generate actual PDF, verify pages, searchable Cyrillic and checksum using Poppler',async()=>{
  process.env.HM_PDF_PILOT_ENABLED='1';
  const r=await handler({action:'synthetic-pdf'});
  assert.equal(r.statusCode,200,r.body);
  const j=JSON.parse(r.body),pdf=Buffer.from(j.pdfBase64,'base64');
  assert.equal(j.pages,6);assert.equal(j.bytes,pdf.length);
  assert.equal(j.sha256,crypto.createHash('sha256').update(pdf).digest('hex'));
  assert.ok(pdf.length<=1024*1024);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'hm-pdf-test-'));
  try{
    const file=path.join(temp,'sample.pdf');fs.writeFileSync(file,pdf);
    const info=execFileSync('pdfinfo',[file],{encoding:'utf8'});
    assert.match(info,/Pages:\s+6\b/);
    const text=execFileSync('pdftotext',['-layout',file,'-'],{encoding:'utf8'});
    assert.match(text,/ХвостМаркет/);assert.match(text,/Тестовая точка А/);
    assert.match(text,/Лёгкое говяжье/);assert.match(text,/9\s*000/);
    assert.match(text,/Прогноз на следующие 30 дней/);
    if(process.env.HM_PDF_SAMPLE_PATH)fs.copyFileSync(file,process.env.HM_PDF_SAMPLE_PATH);
    console.log(JSON.stringify({synthetic:true,pages:j.pages,bytes:j.bytes,durationMs:j.durationMs,rssMiB:j.rssMiB}));
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
});

test('cloud pilot expires without rendering',async()=>{
  process.env.HM_PDF_PILOT_ENABLED='1';
  process.env.HM_PDF_PILOT_EXPIRES_MS=String(Date.now()-1000);
  let calls=0;
  try{
    const h=createHandler({render:async()=>{calls++;throw Error('must not render');}});
    const r=await h({action:'synthetic-pdf'});
    assert.equal(r.statusCode,503);
    assert.deepEqual(JSON.parse(r.body),{ok:false,code:'pilot_expired'});
    assert.equal(calls,0);
  }finally{delete process.env.HM_PDF_PILOT_EXPIRES_MS;}
});
