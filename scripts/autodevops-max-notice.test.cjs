'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {releaseBranch,allowed,binding,reportState,notify}=require('./autodevops-max-notice.cjs');
const {DELAYS}=require('./verify-amvera-release.cjs');
const {authorized,ROUTE}=require('../server/autodevops-max-relay.cjs');
const repo='basskrsk-sudo/Basskrsk';
const dest={reviewer:{chatId:'-11',userId:'12',botId:'13'},groups:{max:'-14',telegram:'-15'}};
const secret='test-relay-secret-0123456789-abcdefghijk';
const env={GITHUB_REPOSITORY:repo,GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:repo+'/.github/workflows/amvera-release-confirmation.yml@refs/heads/main',GITHUB_EVENT_NAME:'push',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'123',RESERVE_CLUB_BINDING:JSON.stringify(dest),RESERVE_MAIN_MAX_WEBHOOK_SECRET:secret};
const ready={expectedFingerprint:'b'.repeat(64),deployed:true,ready:true,reason:'confirmed',liveRequests:2,readinessRequests:1,paymentsCreated:0,actualPaymentVerified:false};
test('only initial trusted main push can invoke signed fixed relay once',async()=>{
 a.equal(allowed(env),true);
 for(const [k,v]of Object.entries({GITHUB_EVENT_NAME:'pull_request',GITHUB_REF:'refs/heads/feature',GITHUB_REPOSITORY:'other/repo',GITHUB_WORKFLOW_REF:'other',GITHUB_RUN_ATTEMPT:'2',GITHUB_SHA:'bad',GITHUB_RUN_ID:'bad'}))
  a.equal((await notify({...env,[k]:v},ready,{fetchImpl:()=>a.fail('no send')})).status,'skipped');
 let n=0;
 const result=await notify(env,ready,{fetchImpl:async(url,opt)=>{
  n++;a.equal(new URL(url).pathname,ROUTE);a.equal(new URL(url).hostname,new URL('https://хвостмаркет.рф').hostname);
  a.equal(opt.redirect,'error');a.equal(opt.method,'POST');
  const p=JSON.parse(opt.body);a.deepEqual(p.reviewer,dest.reviewer);a.equal(p.state,'ready');
  a.equal(authorized(p,opt.headers['X-HM-AutoDevOps-Signature'],env),true);
  a.equal(opt.body.includes(secret),false);a.equal(JSON.stringify(opt.headers).includes(secret),false);
  a.equal(Object.hasOwn(p,'text'),false);
  return new Response('{"ok":true,"delivery":"confirmed"}',{status:200});
 }});
 a.deepEqual(result,{status:'confirmed',reason:'private_receipt_confirmed'});a.equal(n,1);
});
test('group destination and weak secret never reach relay',async()=>{
 const b={...dest,reviewer:{...dest.reviewer,chatId:dest.groups.max}};
 a.throws(()=>binding(JSON.stringify(b)));
 for(const e of [{...env,RESERVE_CLUB_BINDING:JSON.stringify(b)},{...env,RESERVE_MAIN_MAX_WEBHOOK_SECRET:'short'}])
  a.equal((await notify(e,ready,{fetchImpl:()=>a.fail('no send')})).reason,'configuration_unconfirmed');
});
test('no false success or retry on unavailable relay',async()=>{
 a.equal(reportState(ready),'ready');a.equal(reportState({...ready,ready:false}),'readiness_unconfirmed');
 a.equal(reportState({...ready,deployed:false,ready:false,readinessRequests:0}),'revision_unconfirmed');
 a.equal(reportState({...ready,deployed:false}),'unknown');a.equal(reportState(null),'unknown');
 let n=0;
 a.equal((await notify(env,null,{fetchImpl:async()=>{n++;throw Error('never log this');}})).reason,'relay_network');
 a.equal(n,1);
 a.equal((await notify(env,ready,{fetchImpl:async()=>new Response('{"ok":false}',{status:409})})).reason,'relay_http_409');
});

test('unverified relay acknowledgements never count as delivered and are not retried',async()=>{
 const samples=[
  {body:'{"ok":false,"delivery":"confirmed"}',status:200,reason:'relay_receipt_unconfirmed'},
  {body:'{"ok":true,"delivery":"duplicate_unconfirmed"}',status:200,reason:'relay_receipt_unconfirmed'},
  {body:'{"ok":true,"delivery":"confirmed","extra":true}',status:200,reason:'relay_receipt_unconfirmed'},
  {body:'{"ok":true,"delivery":"confirmed"}',status:503,reason:'relay_http_5xx'},
  {body:'{"ok":true,"delivery":"confirmed"}',status:429,reason:'relay_http_429'},
  {body:'not-json',status:200,reason:'relay_network'}
 ];
 for(const s of samples){
  let requests=0;
  const result=await notify(env,ready,{fetchImpl:async()=>{
   requests++;return new Response(s.body,{status:s.status});
  }});
  a.deepEqual(result,{status:'unconfirmed',reason:s.reason});
  a.equal(requests,1);
 }
});
test('unverified payment/readiness evidence cannot produce a positive notice',async()=>{
 for(const r of [{...ready,reason:'unknown'},{...ready,paymentsCreated:1},
  {...ready,actualPaymentVerified:true},{...ready,liveRequests:DELAYS.length+1},{...ready,readinessRequests:0}]){
  a.equal(reportState(r),'unknown');
  const result=await notify(env,r,{fetchImpl:async(url,opt)=>{
   const p=JSON.parse(opt.body);a.equal(p.state,'unknown');
   return new Response('{"ok":true,"delivery":"confirmed"}',{status:200});
  }});
  a.equal(result.status,'confirmed');
 }
});

test('long build window still permits a positive result only after verified readiness',()=>{
 a.equal(reportState({...ready,liveRequests:DELAYS.length}),'ready');
 a.equal(reportState({...ready,liveRequests:DELAYS.length,deployed:false,ready:false,readinessRequests:0,reason:'revision_unconfirmed'}),'revision_unconfirmed');
});

test('explicit production cutover authorizes only the selected branch and exact workflow identity',async()=>{
 const production={...env,HM_AMVERA_RELEASE_BRANCH:'production',GITHUB_REF:'refs/heads/production',
  GITHUB_WORKFLOW_REF:repo+'/.github/workflows/amvera-release-confirmation.yml@refs/heads/production'};
 a.equal(releaseBranch(env),'main');
 a.equal(releaseBranch({...env,HM_AMVERA_RELEASE_BRANCH:''}),'main');
 a.equal(allowed(production),true);
 a.equal(allowed({...env,HM_AMVERA_RELEASE_BRANCH:'main'}),true);
 for(const bad of [
  {...production,HM_AMVERA_RELEASE_BRANCH:''},{...production,HM_AMVERA_RELEASE_BRANCH:'main'},
  {...env,HM_AMVERA_RELEASE_BRANCH:'production'},
  {...production,GITHUB_WORKFLOW_REF:env.GITHUB_WORKFLOW_REF},
  {...production,GITHUB_REF:'refs/heads/feature'},
  {...production,GITHUB_EVENT_NAME:'workflow_dispatch'},
  {...production,GITHUB_RUN_ATTEMPT:'2'},
  {...env,HM_AMVERA_RELEASE_BRANCH:'Production'},{...env,HM_AMVERA_RELEASE_BRANCH:'staging'},
  {...env,HM_AMVERA_RELEASE_BRANCH:' main'},{...env,HM_AMVERA_RELEASE_BRANCH:null}
 ]){
  a.equal(allowed(bad),false);
  a.equal((await notify(bad,ready,{fetchImpl:()=>a.fail('no send')})).status,'skipped');
 }
 let calls=0;
 const r=await notify(production,ready,{fetchImpl:async(url,opt)=>{
  calls++;const payload=JSON.parse(opt.body);
  a.equal(payload.state,'ready');
  a.equal(authorized(payload,opt.headers['X-HM-AutoDevOps-Signature'],production),true);
  return new Response('{"ok":true,"delivery":"confirmed"}',{status:200});
 }});
 a.equal(r.status,'confirmed');a.equal(calls,1);
});
test('release workflow and post-release audit remain read-only and use the explicit branch',()=>{
 const fs=require('node:fs'),path=require('node:path');
 const read=name=>fs.readFileSync(path.join(__dirname,'..','.github','workflows',name),'utf8');
 const release=read('amvera-release-confirmation.yml'),audit=read('salon-delivery-after-release.yml');
 a.match(release,/push:\s*branches: \[main, production\]/);
 a.match(release,/github\.ref == format\('refs\/heads\/\{0\}', vars\.HM_AMVERA_RELEASE_BRANCH \|\| 'main'\)/);
 a.match(release,/HM_AMVERA_RELEASE_BRANCH: \$\{\{ vars\.HM_AMVERA_RELEASE_BRANCH \|\| 'main' \}\}/);
 a.match(release,/group: amvera-release-confirmation\s*#.*\n\s*cancel-in-progress: false/);
 a.doesNotMatch(release,/contents:\s*write|git push|update-ref/);
 a.match(audit,/branches: \[main, production\]/);
 a.match(audit,/head_branch == \(vars\.HM_AMVERA_RELEASE_BRANCH \|\| 'main'\)/);
 a.match(audit,/\.name == "verify" and \.status == "completed" and \.conclusion == "success"/);
 a.match(audit,/\[\[ "\$current" == "\$HM_RELEASE_SHA" \]\]/);
 a.match(audit,/\[\[ "\$HM_RELEASE_BRANCH" == production \]\]/);
 a.doesNotMatch(audit,/contents:\s*write|git push|update-ref|id-token:\s*write/);
});
