'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const retired=["server/max-owner-month-report.js","server/max-owner-operational-report.cjs","server/max-reward-report-file.js","server/owner-month-report-data.js","server/owner-month-report-pdf.js","server/owner-month-report.js","server/owner-operational-contract.cjs","server/owner-operational-data.cjs","server/owner-operational-detail-contract.cjs","server/owner-operational-worker.cjs","server/owner-pdf-cloud.cjs","server/owner-pdf-contract.cjs","server/owner-pdf-expenses.cjs","server/owner-pdf-setup.cjs","server/owner-report-20261116.js","server/weekly-report-pdf.js","cloud/analytics-pdf","scripts/analytics_pdf_cloud_trial.py","scripts/owner_pdf_cloud_deploy.py","scripts/owner_pdf_bind_invoker.py","scripts/owner_pdf_v2_deploy.py","scripts/owner_pdf_v3_deploy.py"];
test('one-time archive deletion code is absent after production cleanup',()=>{
  for(const name of ['server/max-owner-archive-cleanup.cjs','server/retired-archive-cleanup.cjs','server/retired-archive-cleanup.test.cjs'])
    assert.equal(fs.existsSync(path.join(root,name)),false,name);
  const max=fs.readFileSync(path.join(root,'server/max-bot.js'),'utf8');
  assert.doesNotMatch(max,/archivecleanup|archive-cleanup/);
  assert.match(max,/diskplan/);
});
test('old owner renderers and cloud deployment entrypoints cannot be reactivated',()=>{
  for(const name of retired)assert.equal(fs.existsSync(path.join(root,name)),false,name);
  const workflow=fs.readFileSync(path.join(root,'.github/workflows/analytics-pdf-pilot.yml'),'utf8');
  assert.match(workflow,/run: python3 scripts\/public_media_pilot.py/);
  assert.doesNotMatch(workflow,/\b(?:cloud_trial|owner_deploy|owner_bind|owner_v2|owner_v3):/);
  assert.match(fs.readFileSync(path.join(root,'Dockerfile'),'utf8'),/apk add --no-cache imagemagick/);
});
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hm-retired-owner-pdf-'));
process.env.DATA_DIR=tmp;
process.env.TG_TOKEN='retired-owner-pdf-test';
delete process.env.TG_CHAT_ID;
const db=require('./db');
const poller=require('./telegram-login-poller');
const approvals=require('./report-approvals');
for(const [chat,role,active] of [[9111101,'super',1],[9111102,'admin',1],[9111103,'super',0]])
  db.prepare('INSERT INTO admins(login,password_hash,role,active,telegram_chat_id) VALUES(?,?,?,?,?)').run('retired-pdf-'+chat,'hash',role,active,String(chat));
test('Telegram retired commands and old buttons never generate documents or expose owner data',async()=>{
  const oldFetch=global.fetch,calls=[];
  global.fetch=async(url,options={})=>{
    const method=String(url).split('/').pop();
    calls.push({method,body:typeof options.body==='string'?JSON.parse(options.body):null});
    return {ok:true,status:200,json:async()=>({ok:true,result:{message_id:123}})};
  };
  const msg=(id,text,type='private',sender=id)=>({message:{chat:{type,id},from:{id:sender},text}});
  const cb=(id)=>({callback_query:{id:'old-pdf-'+id,from:{id},message:{chat:{type:'private',id}},data:'ownerpdf:send'}});
  try{
    assert.equal(poller.TELEGRAM_BOT_COMMANDS.some(x=>x.command==='ownerpdf'),false);
    for(const text of ['/ownerpdf','/ownerpdf 2026-11','/ownerpdf_archive']){
      for(const id of [9111102,9111103])await poller.processUpdate(msg(id,text));
      await poller.processUpdate(msg(-100101,text,'group',9111101));
      await poller.processUpdate(msg(9111101,text,'private',9111102));
      await poller.processUpdate(msg(9111101,text));
    }
    await poller.processUpdate(cb(9111101));
    await poller.processUpdate(cb(9111102));
    assert.equal(calls.filter(x=>x.method==='sendDocument').length,0);
    const messages=calls.filter(x=>x.method==='sendMessage');
    assert.equal(messages.length,4);
    assert.ok(messages.every(x=>String(x.body.chat_id)==='9111101'&&/удалены/.test(x.body.text)));
    assert.equal(approvals.canRequest('9111101','ownerpdf'),false);
  }finally{global.fetch=oldFetch;}
});
test.after(()=>{try{db.close();}catch{}fs.rmSync(tmp,{recursive:true,force:true});});
