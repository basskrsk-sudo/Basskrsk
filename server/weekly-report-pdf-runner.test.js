'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { writePdfFromJpegs, writePdfFromJpegsAsync } = require('./weekly-report-pdf');
const path = require('node:path');

test('on-demand PDF assembly streams JPEG bytes asynchronously and remains byte-for-byte compatible',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-pdf-stream-'));
  try {
    const jpegs=[1,2,3].map((id)=>{
      const file=path.join(dir,'page-'+id+'.jpg');
      fs.writeFileSync(file,Buffer.concat([
        Buffer.from([0xff,0xd8,0xff,0xe0,id]),Buffer.alloc(129*1024,id),Buffer.from([0xff,0xd9])
      ]));
      return file;
    });
    const oldPath=path.join(dir,'old.pdf');
    const newPath=path.join(dir,'new.pdf');
    writePdfFromJpegs(jpegs,oldPath);
    let eventLoopWasResponsive=false;
    const assembling=writePdfFromJpegsAsync(jpegs,newPath);
    await new Promise(resolve=>setImmediate(()=>{eventLoopWasResponsive=true;resolve();}));
    await assembling;
    assert.equal(eventLoopWasResponsive,true);
    assert.deepEqual(fs.readFileSync(newPath),fs.readFileSync(oldPath));
    assert.ok(fs.statSync(newPath).size>3*129*1024);
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('asynchronous PDF writer removes incomplete files when an image is missing',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-pdf-fail-'));
  try{
    const output=path.join(dir,'incomplete.pdf');
    await assert.rejects(writePdfFromJpegsAsync([path.join(dir,'missing.jpg')],output),/ENOENT/);
    assert.equal(fs.existsSync(output),false);
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('atomic PDF assembly keeps existing archive on memory pressure and cleans staging',async()=>{
  const {writePdfFromJpegsAtomic}=require('./weekly-report-pdf');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-pdf-atomic-'));
  try{
    const jpeg=path.join(dir,'page.jpg'),output=path.join(dir,'report.pdf');
    fs.writeFileSync(jpeg,Buffer.from([0xff,0xd8,0xff,0xd9]));
    fs.writeFileSync(output,'previous archive');
    await assert.rejects(writePdfFromJpegsAtomic([jpeg],output,{checkpoint:()=>{throw Error('memory pressure');}}),/memory pressure/);
    assert.equal(fs.readFileSync(output,'utf8'),'previous archive');
    assert.deepEqual(fs.readdirSync(dir).sort(),['page.jpg','report.pdf']);
    await writePdfFromJpegsAtomic([jpeg],output);
    const expected=path.join(dir,'expected.pdf');
    writePdfFromJpegs([jpeg],expected);
    assert.deepEqual(fs.readFileSync(output),fs.readFileSync(expected));
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
