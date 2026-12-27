'use strict';
const test=require('node:test'),a=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {probe,stage,run,allowed,notifyMax}=require('./ssl-certificate-monitor.cjs');
const {authorized}=require('../server/autodevops-max-relay.cjs');
const DAY=86400000,now=Date.parse('2026-12-27T12:00:00Z');
const exp=(domain,days)=>({domain,status:'expiring',expiresAt:new Date(now+days*DAY).toISOString()});
test('TLS uses IDN SNI, mandatory validation and bounded connection',async()=>{
 let destroyed=0;
 const connect=options=>{
  a.equal(options.host,'xn----7sbal3ajopsm.xn--p1ai');
  a.equal(options.servername,options.host);a.equal(options.rejectUnauthorized,true);a.equal(options.port,443);
  const s=new EventEmitter();s.authorized=true;s.destroy=()=>destroyed++;
  s.getPeerCertificate=()=>({valid_to:new Date(now+8*DAY).toISOString(),issuer:{CN:'Test CA'}});
  queueMicrotask(()=>s.emit('secureConnect'));return s;
 };
 const r=await probe('legacy',{connect,clock:()=>now});a.equal(r.status,'expiring');a.equal(r.issuer,'Test CA');a.equal(destroyed,1);
 for(const [code,status] of [['CERT_HAS_EXPIRED','invalid'],['ENOTFOUND','unreachable']]){
  const failed=await probe('main',{connect:()=>{const s=new EventEmitter();s.destroy=()=>{};queueMicrotask(()=>s.emit('error',{code}));return s;}});
  a.equal(failed.status,status);
 }
 a.equal((await probe('main',{timeoutMs:2,connect:()=>{const s=new EventEmitter();s.destroy=()=>{};return s;}})).code,'timeout');
});
test('warning thresholds including missed dates',()=>{
 for(const [days,threshold] of [[31,null],[30,30],[15,30],[14,14],[8,14],[7,7],[4,7],[3,3],[2,3],[1,1]])a.equal(stage(now+days*DAY,now),threshold);
});
test('one alert per threshold and certificate; renewal closes incident',async()=>{
 const issues=[],messages=[];
 const api=async(method,path,body)=>{
  if(method==='GET')return issues.filter(x=>x.state==='open');
  if(method==='POST'&&path==='/issues'){const i={...body,number:issues.length+1,state:'open'};issues.push(i);return i;}
  if(method==='POST')return {};
  const i=issues.find(x=>x.number===Number(path.split('/').pop()));Object.assign(i,body);return i;
 };
 const opts={api,notify:async checks=>{messages.push(checks);return 'max';},logger:{log(){}},now};
 await run({...opts,results:[exp('legacy',8),exp('main',30)]});
 a.equal(messages.length,1);a.equal(messages[0].length,2);
 await run({...opts,results:[exp('legacy',8),exp('main',30)]});a.equal(messages.length,1);
 await run({...opts,now:now+DAY,results:[exp('legacy',8),exp('main',30)]});
 a.equal(messages.length,2);a.equal(messages[1][0].domain,'legacy');a.equal(messages[1].length,1);
 await run({...opts,results:[{...exp('legacy',90),status:'healthy'}]});a.equal(issues[0].state,'closed');
});
test('MAX only trusted initial main run, signs fixed payload, no retry',async()=>{
 const repo='basskrsk-sudo/Basskrsk',secret='test-relay-secret-0123456789-abcdefghijk';
 const env={GITHUB_REPOSITORY:repo,GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:repo+'/.github/workflows/ssl-certificates.yml@refs/heads/main',GITHUB_EVENT_NAME:'schedule',GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'123',RESERVE_MAIN_MAX_WEBHOOK_SECRET:secret,RESERVE_CLUB_BINDING:JSON.stringify({reviewer:{chatId:'-11',userId:'12',botId:'13'},groups:{max:'-14',telegram:'-15'}})};
 a.equal(allowed(env),true);a.equal(await notifyMax([exp('legacy',8)],{...env,GITHUB_EVENT_NAME:'pull_request'},{fetchImpl:()=>a.fail('no send')}),false);
 let n=0;
 a.equal(await notifyMax([exp('legacy',8)],env,{now:()=>now,fetchImpl:async(url,opt)=>{
  n++;const p=JSON.parse(opt.body);a.equal(p.version,2);a.equal(authorized(p,opt.headers['X-HM-AutoDevOps-Signature'],env),true);
  a.equal(opt.redirect,'error');a.equal(Object.hasOwn(p,'text'),false);
  return new Response('{"ok":true,"delivery":"confirmed"}',{status:200});
 }}),true);a.equal(n,1);
 a.equal(await notifyMax([exp('legacy',8)],env,{fetchImpl:async()=>{n++;throw Error('network');}}),false);a.equal(n,2);
});
