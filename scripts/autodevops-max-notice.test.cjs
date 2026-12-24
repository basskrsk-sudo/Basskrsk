'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {allowed,binding,reportState,notify}=require('./autodevops-max-notice.cjs');
const repo='basskrsk-sudo/Basskrsk';
const dest={reviewer:{chatId:'-11',userId:'12',botId:'13'},groups:{max:'-14',telegram:'-15'}};
const env={GITHUB_REPOSITORY:repo,GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:repo+'/.github/workflows/amvera-release-confirmation.yml@refs/heads/main',GITHUB_EVENT_NAME:'push',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'123',RESERVE_CLUB_BINDING:JSON.stringify(dest),RESERVE_MAX_BOT_TOKEN:'test-token'};
const ready={expectedFingerprint:'b'.repeat(64),deployed:true,ready:true,reason:'confirmed',liveRequests:2,readinessRequests:1,paymentsCreated:0,actualPaymentVerified:false};
test('only initial trusted main push can deliver to existing private reviewer',async()=>{
 a.equal(allowed(env),true);
 for(const [k,v]of Object.entries({GITHUB_EVENT_NAME:'pull_request',GITHUB_REF:'refs/heads/feature',GITHUB_REPOSITORY:'other/repo',GITHUB_WORKFLOW_REF:'other',GITHUB_RUN_ATTEMPT:'2',GITHUB_SHA:'bad',GITHUB_RUN_ID:'bad'})){
  a.equal(await notify({...env,[k]:v},ready,()=>a.fail('no send')),'skipped');
 }
 a.equal(await notify(env,ready,({reviewer,token})=>{
  a.deepEqual(reviewer,dest.reviewer);a.equal(token,'test-token');
  return {deliver:async body=>{a.match(body.text,/Версия на Amvera подтверждена/);a.match(body.text,/Реальные платежи не проверялись/);a.equal(Object.keys(body).join(','),'text');return true;}};
 }),'confirmed');
});
test('groups are never accepted as reviewer destination',async()=>{
 const b={...dest,reviewer:{...dest.reviewer,chatId:dest.groups.max}};
 a.throws(()=>binding(JSON.stringify(b)));
 a.equal(await notify({...env,RESERVE_CLUB_BINDING:JSON.stringify(b)},ready,()=>a.fail('no send')),'unconfirmed');
});
test('no false success or retry on unavailable transport',async()=>{
 a.equal(reportState(ready),'ready');
 a.equal(reportState({...ready,ready:false}),'readiness_unconfirmed');
 a.equal(reportState({...ready,deployed:false,ready:false,readinessRequests:0}),'revision_unconfirmed');
 a.equal(reportState({...ready,deployed:false}),'unknown');
 a.equal(reportState(null),'unknown');
 let n=0;
 a.equal(await notify(env,null,()=>({deliver:async body=>{n++;a.match(body.text,/не завершена/);throw Error('timeout');}})),'unconfirmed');
 a.equal(n,1);
});

test('fixed diagnostic codes distinguish failure before send from ambiguous message receipt',async()=>{
 const {diagnosticTransport}=require('./autodevops-max-notice.cjs');
 const pre=diagnosticTransport(async()=>new Response('{}',{status:403}));
 await pre.transport('https://platform-api2.max.ru/me',{method:'GET'});
 a.equal(pre.reason(),'bot_http_403');a.equal(pre.sendAttempted(),false);
 const post=diagnosticTransport(async()=>{throw new Error('never log this');});
 await a.rejects(post.transport('https://platform-api2.max.ru/messages?chat_id=-1',{method:'POST'}));
 a.equal(post.reason(),'message_network');a.equal(post.sendAttempted(),true);
});
