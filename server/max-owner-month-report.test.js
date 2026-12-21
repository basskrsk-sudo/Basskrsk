'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {maxOwnerIdentity,mayReadMaxOwnerReport,linkedMaxSuperAdmin}=require('./report-access');
const {createMaxOwnerUpload,createMaxOwnerMonthSender,handleMaxOwnerPdf,requireCloud}=require('./max-owner-month-report');
const {createTelegramOwnerMonthSender}=require('./owner-month-report');
const {prepareOwnerPdfSetup}=require('./owner-pdf-setup.cjs');
const {syntheticReport}=require('../cloud/analytics-pdf/synthetic.cjs');
const period={key:'2026-11',label:'Ноябрь 2026'};
const now=()=>new Date('2026-12-20T06:00:00Z');
const pdf=Buffer.concat([Buffer.from('%PDF-1.4\n'),Buffer.alloc(1200,120)]);
function fixture(){const r=syntheticReport();r.generated_at=new Date(r.generated_at).toISOString();return r;}
function db(){
  return {rows:[{id:7,role:'super'}],prepare(sql){
    assert.match(sql,/active=1 AND CAST\(max_chat_id AS TEXT\)=\?/);
    return {all:chat=>chat==='88111'?this.rows:[]};
  }};
}
function message(){return {recipient:{chat_type:'dialog',chat_id:'88111'},sender:{user_id:'99111',is_bot:false}};}
test('MAX owner authorization requires an authenticated dialog, actual sender and a unique active super binding',()=>{
  const database=db(),m=message(),id=maxOwnerIdentity(m,database);
  assert.deepEqual(id,{chatId:'88111',userId:'99111',adminId:'7'});
  assert.equal(mayReadMaxOwnerReport('88111','99111',id,database),true);
  assert.equal(mayReadMaxOwnerReport('88111','88111',id,database),false);
  for(const recipient of [{chat_type:'chat',chat_id:'88111'},{chat_id:'88111'},{chat_type:'dialog',chat_id:'88002'},{chat_type:'dialog',chat_id:Number.MAX_SAFE_INTEGER+1}]){
    assert.equal(maxOwnerIdentity({...m,recipient},database),null);
  }
  for(const sender of [null,{user_id:'99111',is_bot:true},{user_id:0},{user_id:Number.MAX_SAFE_INTEGER+1}]){
    assert.equal(maxOwnerIdentity({...m,sender},database),null);
  }
  database.rows=[{id:7,role:'admin'}];assert.equal(maxOwnerIdentity(m,database),null);
  database.rows=[{id:7,role:'super'},{id:8,role:'admin'}];assert.equal(linkedMaxSuperAdmin('88111',database),null);
  database.rows=[{id:8,role:'super'}];assert.equal(mayReadMaxOwnerReport('88111','99111',id,database),false);
});
test('MAX setup and result routing never reveal data to a group, guest or revoked admin',async()=>{
  const database=db(),m=message(),calls=[];
  const reply=async(...args)=>calls.push(['reply',...args]);
  const send=async(chat,user,arg,identity)=>{calls.push(['send',chat,user,arg,identity.adminId]);return {ok:true,message:'labels'};};
  await handleMaxOwnerPdf(m,'labels',reply,{database,send});
  assert.deepEqual(calls,[['send','88111','99111','labels','7'],['reply','88111','labels']]);
  calls.length=0;
  await handleMaxOwnerPdf({...m,recipient:{chat_type:'chat',chat_id:'88111'}},'labels',reply,{database,send});
  assert.deepEqual(calls,[]);
  await handleMaxOwnerPdf(m,'labels',reply,{database,send:async()=>{database.rows=[];return {ok:true,message:'private'};}});
  assert.deepEqual(calls,[]);
  await handleMaxOwnerPdf(m,'labels',reply,{database,send});
  assert.deepEqual(calls,[]);
});
test('MAX setup uses plain text, keeps local mode and never sends or prints a key',()=>{
  const r=fixture();r.points[0].name='Точка А & Б <товары>';
  const env={HM_OWNER_PDF_MODE:'local',HM_OWNER_PDF_SA_KEY_B64:'do-not-print-me'};
  const result=prepareOwnerPdfSetup(r,env,now().getTime(),{channel:'max'});
  assert.equal(result.parseMode,undefined);
  assert.match(result.message,/Точка А & Б <товары>/);
  assert.doesNotMatch(result.message,/<pre>|do-not-print-me|9000/);
  assert.equal(env.HM_OWNER_PDF_MODE,'local');
  assert.match(result.message,/Яндекс не вызывался/);
});
test('MAX sender shares one active request, validates before collecting and never runs local renderer',async()=>{
  const database=db(),id=maxOwnerIdentity(message(),database),calls=[];
  const sender=createMaxOwnerMonthSender({database,now,
    collect:async()=>{calls.push('collect');return fixture();},
    acquireMaintenance:()=>{calls.push('gate');return ()=>calls.push('release');},
    selectCloud:()=>({reserve:async()=>calls.push('reserve'),render:async(report,file)=>{
      calls.push('cloud');await fs.writeFile(file,pdf);
      assert.equal((await sender(id.chatId,id.userId,'2026-11',id)).ok,false);
    }}),
    upload:async(chat,file,p,user,canRead)=>{
      assert.equal(chat,id.chatId);assert.equal(user,id.userId);assert.equal(canRead(),true);
      assert.deepEqual(await fs.readFile(file),pdf);
      calls.push('upload');return {message_id:'mid'};
    }
  });
  assert.equal((await sender(id.chatId,id.userId,'2026-11',id)).ok,true);
  assert.deepEqual(calls,['gate','reserve','collect','release','cloud','upload']);
  assert.equal((await sender(id.chatId,id.userId,'2026-11',id)).skipped,true);
  database.rows=[];
  assert.equal((await sender(id.chatId,id.userId,'labels',id)).ok,false);
  assert.equal(calls.length,6);
});
test('MAX setup remains local; disabled or failed cloud requests never run the local PDF path',async()=>{
  const database=db(),id=maxOwnerIdentity(message(),database),calls=[];
  assert.throws(()=>requireCloud({HM_OWNER_PDF_MODE:'local'}),{code:'OWNER_PDF_MAX_DISABLED'});
  const sender=createMaxOwnerMonthSender({database,now,env:{HM_OWNER_PDF_MODE:'local'},
    collect:async()=>{calls.push('collect');return fixture();},
    acquireMaintenance:()=>()=>calls.push('release'),
    prepareSetup:()=>{calls.push('preview');return {ok:true,message:'labels'};},
    upload:()=>{throw Error('Upload forbidden');}
  });
  assert.equal((await sender(id.chatId,id.userId,'labels',id)).ok,true);
  assert.deepEqual(calls,['collect','release','preview']);
  calls.length=0;
  const off=await sender(id.chatId,id.userId,'2026-11',id);
  assert.equal(off.ok,false);assert.match(off.message,/ещё не включено/);
  assert.deepEqual(calls,['release']);
  calls.length=0;
  const failed=createMaxOwnerMonthSender({database,now,
    acquireMaintenance:()=>()=>calls.push('release'),
    collect:async()=>{calls.push('collect');return fixture();},
    selectCloud:()=>({reserve:async()=>calls.push('reserve'),render:async()=>{calls.push('cloud');throw Error('timeout');}}),
    upload:()=>{calls.push('upload');throw Error('forbidden');}
  });
  assert.equal((await failed(id.chatId,id.userId,'2026-11',id)).ok,false);
  assert.deepEqual(calls,['reserve','collect','release','cloud']);
});
test('MAX upload rechecks permissions and targets the authenticated user rather than the chat ID',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hm-max-owner-pdf-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'sample.pdf');await fs.writeFile(file,pdf);
  let allowed=true,sends=0,checks=0;
  const upload=createMaxOwnerUpload({token:()=> 'fixture-token',sendFile:async args=>{
    sends++;assert.equal(args.userId,'99111');assert.equal(args.token,'fixture-token');
    assert.deepEqual(args.pdf,pdf);assert.match(args.filename,/2026-11\.pdf$/);
    args.authorize();return {messageId:'mid.1'};
  }});
  const canRead=()=>{checks++;return allowed;};
  assert.deepEqual(await upload('88111',file,period,'99111',canRead),{message_id:'mid.1'});
  assert.equal(sends,1);assert.ok(checks>=3);
  allowed=false;
  await assert.rejects(upload('88111',file,period,'99111',canRead),{code:'OWNER_PDF_MAX_REVOKED'});
  assert.equal(sends,1);
});
test('Telegram can keep its existing local report before activation but cannot configure or invoke cloud PDF',async()=>{
  const calls=[],env={HM_OWNER_PDF_MODE:'local'};
  const sender=createTelegramOwnerMonthSender({env,authorize:()=>true,now,
    collect:async()=>{calls.push('collect');return fixture();},
    acquireMaintenance:()=>()=>calls.push('release'),
    acquirePdf:()=>({checkpoint(){},release(){}}),
    render:async(r,file)=>{calls.push('local');await fs.writeFile(file,pdf);},
    upload:async()=>({message_id:1}),
    selectCloud:()=>{throw Error('Must never select cloud from Telegram');}
  });
  assert.match((await sender('1','1','labels')).message,/MAX/);
  assert.deepEqual(calls,[]);
  assert.equal((await sender('1','1','2026-11')).ok,true);
  assert.deepEqual(calls,['collect','local','release']);
  calls.length=0;env.HM_OWNER_PDF_MODE='cloud';
  const result=await sender('1','1','2026-10');
  assert.equal(result.ok,false);assert.match(result.message,/MAX/);
  assert.deepEqual(calls,['release']);
});


test('compact cloud mode blocks Telegram local rendering; malformed compact config also fails closed',async()=>{
  const calls=[],env={HM_OWNER_PDF_MODE:'local',HM_OWNER_PDF_CONFIG:'{"mode":"cloud"}'};
  const sender=createTelegramOwnerMonthSender({env,authorize:()=>true,now,
    collect:async()=>{calls.push('collect');throw Error('forbidden');},
    acquireMaintenance:()=>()=>calls.push('release'),
    acquirePdf:()=>{calls.push('pdf');throw Error('forbidden');},
    render:()=>{calls.push('local');throw Error('forbidden');}
  });
  const result=await sender('1','1','2026-11');
  assert.equal(result.ok,false);assert.match(result.message,/MAX/);
  env.HM_OWNER_PDF_CONFIG='bad-json';
  const invalid=await sender('1','1','2026-11');
  assert.equal(invalid.ok,false);assert.match(invalid.message,/HM_OWNER_PDF_CONFIG/);
  assert.deepEqual(calls,['release','release']);
  assert.throws(()=>requireCloud({HM_OWNER_PDF_CONFIG:'{"mode":"local"}'}),{code:'OWNER_PDF_MAX_DISABLED'});
});


test('MAX sends reviewed settings and one copy-only value, rechecks permission and stops on delivery failure',async()=>{
  const database=db(),m=message(),calls=[];
  const settings={HM_OWNER_PDF_CONFIG:'local',HM_OWNER_PDF_SA_KEY_B64:'not-a-key'};
  const candidate=prepareOwnerPdfSetup(fixture(),settings,now().getTime(),{channel:'max'});
  assert.match(candidate.copyValue,/^local_[A-Za-z0-9_-]+$/);
  assert.match(candidate.message,/Сам JSON ниже только для сверки/);
  const send=async()=>candidate;
  const result=await handleMaxOwnerPdf(m,'labels 2026-11',async(chat,text)=>{calls.push([chat,text]);return {ok:true};},{database,send});
  assert.equal(result.ok,true);
  assert.deepEqual(calls,[['88111',candidate.message],['88111',candidate.copyValue]]);
  calls.length=0;
  const revoked=await handleMaxOwnerPdf(m,'labels',async(chat,text)=>{calls.push(text);database.rows=[];return {ok:true};},{database,send});
  assert.equal(revoked.denied,true);assert.deepEqual(calls,[candidate.message]);
  database.rows=[{id:7,role:'super'}];calls.length=0;
  const failed=await handleMaxOwnerPdf(m,'labels',async(chat,text)=>{calls.push(text);return {ok:false};},{database,send});
  assert.equal(failed.deliveryFailed,true);assert.deepEqual(calls,[candidate.message]);
  calls.length=0;
  await handleMaxOwnerPdf(m,'2026-11',async(chat,text)=>{calls.push(text);return {ok:true};},{database,send});
  assert.deepEqual(calls,[candidate.message]);
});
