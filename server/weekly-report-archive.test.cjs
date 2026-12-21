'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {archiveName,createArchiveDownload}=require('./weekly-report-archive.cjs');
const record={pdf_file:'weekly-gd-2026-11-02_2026-11-08.pdf',excel_file:'weekly-gd-2026-11-02_2026-11-08.xls'};
const content=Buffer.from('%PDF-1.4\narchive');
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'hm-archive-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.writeFile(path.join(root,record.pdf_file),content);
  await fs.writeFile(path.join(root,record.excel_file),'excel');
  return root;
}
async function listen(t,handler){
  const server=http.createServer((req,res)=>{void handler(req,res).catch(()=>res.destroy());});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  return 'http://127.0.0.1:'+server.address().port;
}
test('private archive streams exact existing files, rejects traversal and symlinks',async t=>{
  const root=await fixture(t);
  await fs.symlink(path.join(root,record.pdf_file),path.join(root,'link.pdf'));
  const download=createArchiveDownload();
  const url=await listen(t,(req,res)=>download(res,{root,format:req.url==='/excel'?'excel':'pdf',record:req.url==='/link'?{pdf_file:'link.pdf'}:req.url==='/invalid'?{pdf_file:'../taiga.db'}:record,authorize:()=>true}));
  const pdf=await fetch(url);assert.equal(pdf.status,200);assert.deepEqual(Buffer.from(await pdf.arrayBuffer()),content);assert.equal(pdf.headers.get('cache-control'),'private, no-store');
  const xls=await fetch(url+'/excel');assert.equal(xls.status,200);assert.equal(await xls.text(),'excel');
  for(const p of ['/link','/invalid']){const r=await fetch(url+p);assert.equal(r.status,404);await r.text();}
  assert.equal(archiveName({pdf_file:'a.pdf\r\nX: injected'},'pdf'),null);
});
test('storage pressure and revocation block delivery; slow open owns one slot, not a queue',async t=>{
  const root=await fixture(t);let allow=false,authorized=true,openCalls=0,unblock,started;
  const opening=new Promise(r=>started=r),wait=new Promise(r=>unblock=r);
  const download=createArchiveDownload({allow:()=>allow,io:{lstat:fs.lstat,open:async(...a)=>{openCalls++;started();await wait;return fs.open(...a);}}});
  const url=await listen(t,(req,res)=>download(res,{root,record,format:'pdf',authorize:()=>{
    if(!authorized){res.writeHead(401);res.end();return false;}return true;
  }}));
  let r=await fetch(url);assert.equal(r.status,503);await r.text();assert.equal(openCalls,0);
  allow=true;
  const first=fetch(url);await opening;
  r=await fetch(url);assert.equal(r.status,503);await r.text();assert.equal(openCalls,1);
  authorized=false;unblock();
  r=await first;assert.equal(r.status,401);await r.text();
  assert.equal(openCalls,1);
});
