'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {glob,prTrigger,expectedWorkflows,coreReady,runVerdict,verifyPR,waitChecks}=require('./merge-ready.cjs');
const SELF='.github/workflows/miniapp-checks.yml',EXTRA='.github/workflows/extra.yml',BROWSER='.github/workflows/browser.yml';
const base='a'.repeat(40),head='b'.repeat(40),repo='basskrsk-sudo/Basskrsk';
const ctx={base,head,branch:'feat/demo',number:123};
const workflow=patterns=>'name: Test\non:\n  pull_request:\n    branches: [main]\n'+
 (patterns?'    paths:\n'+patterns.map(x=>"      - '"+x+"'\n").join(''):'')+'  workflow_dispatch:\njobs:\n  validate:\n    runs-on: ubuntu-latest\n';
const pr={number:123,state:'open',draft:false,head:{sha:head,ref:ctx.branch,repo:{full_name:repo}},base:{sha:base,ref:'main'}};
function run(file,kw={}){return {id:123,event:'pull_request',head_sha:head,head_branch:ctx.branch,
 head_repository:{full_name:repo},pull_requests:[pr],path:file,status:'completed',conclusion:'success',...kw};}
test('patterns match nested trees, not unrelated paths; complex filters fail closed',()=>{
 a.equal(glob('public/**').test('public/deep/file.js'),true);
 a.equal(glob('scripts/reserve-*.cjs').test('scripts/nested/reserve-a.cjs'),false);
 a.equal(glob('cloud/**/file.js').test('cloud/file.js'),true);
 a.throws(()=>glob('!public/**'));
 a.throws(()=>prTrigger('on:\n  pull_request:\n    paths-ignore:\n      - public/**\n'));
 a.throws(()=>prTrigger('on: [pull_request]\n'));
 a.equal(prTrigger('on:\n  workflow_dispatch:\njobs:\n'),null);
});
test('base and proposed workflow filters are both considered; missing/large diff fails',()=>{
 const old={[SELF]:workflow(),[EXTRA]:workflow(['server/server.js'])};
 const next={[SELF]:workflow(),[EXTRA]:workflow(['public/**']),[BROWSER]:workflow(['public/pay.html'])};
 a.deepEqual(expectedWorkflows(old,next,['server/server.js']),[EXTRA]);
 a.deepEqual(expectedWorkflows(old,next,['public/pay.html']),[BROWSER,EXTRA]);
 a.deepEqual(expectedWorkflows(old,next,['README.md']),[]);
 a.throws(()=>expectedWorkflows(old,next,[]));a.throws(()=>expectedWorkflows(old,next,Array(301).fill('a')));
});
test('only explicit scoped skips are accepted; failed core or missing suite fails',()=>{
 const n={plan:{result:'success',outputs:{full:'true',scope:'full'}},critical:{result:'success'},
 'checkout-stress':{result:'success'},'full-core':{result:'success'},'full-integrations':{result:'success'},'ui-regressions':{result:'success'}};
 a.doesNotThrow(()=>coreReady(n));
 a.throws(()=>coreReady({...n,'full-integrations':{result:'skipped'}}));
 a.throws(()=>coreReady({...n,critical:{result:'failure'}}));
 a.doesNotThrow(()=>coreReady({...n,plan:{result:'success',outputs:{full:'false',scope:'reserve-cloud'}},
 'full-core':{result:'skipped'},'full-integrations':{result:'skipped'},'ui-regressions':{result:'skipped'}}));
 a.throws(()=>coreReady({...n,plan:{result:'success',outputs:{full:'false',scope:'unknown'}}}));
 const ui={...n,plan:{result:'success',outputs:{full:'false',scope:'presentation-ui'}},'full-core':{result:'skipped'},'full-integrations':{result:'skipped'}};
 a.doesNotThrow(()=>coreReady(ui));
 a.throws(()=>coreReady({...ui,'ui-regressions':{result:'skipped'}}));
 a.throws(()=>coreReady({...n,'ui-regressions':{result:'failure'}}));
 const missing={...n};delete missing['ui-regressions'];a.throws(()=>coreReady(missing));
});
test('requires exact head, base and PR; latest failures and extra runs cannot be ignored',()=>{
 a.deepEqual(runVerdict([run(EXTRA)],[EXTRA],ctx),{pending:[],failed:[],checked:1});
 a.deepEqual(runVerdict([run(EXTRA,{head_sha:base}),run(EXTRA,{pull_requests:[]})],[EXTRA],ctx).pending,[EXTRA]);
 a.deepEqual(runVerdict([run(EXTRA),run(EXTRA,{id:124,conclusion:'failure'})],[EXTRA],ctx).failed,[EXTRA]);
 a.deepEqual(runVerdict([run(BROWSER,{conclusion:'cancelled'})],[],ctx).failed,[BROWSER]);
 a.deepEqual(runVerdict([run(SELF)],[],ctx),{pending:[],failed:[],checked:0});
 a.throws(()=>verifyPR({...pr,base:{sha:head,ref:'main'}},ctx));
});
test('draft and absent readiness are distinct blocking conditions, including a change during polling',async()=>{
 a.doesNotThrow(()=>verifyPR(pr,ctx));
 a.throws(()=>verifyPR({...pr,draft:true},ctx),/pr_draft_not_ready/);
 a.throws(()=>verifyPR({...pr,draft:undefined},ctx),/pr_readiness_unconfirmed/);
 a.throws(()=>verifyPR({...pr,draft:true,number:999},ctx),/pr_changed_or_unconfirmed/);
 let reads=0;
 await a.rejects(waitChecks([EXTRA],ctx,{read:async s=>s.startsWith('/pulls/')?{...pr,draft:++reads>1}:{total_count:1,workflow_runs:[run(EXTRA)]},wait:async()=>{}}),/pr_draft_not_ready/);
});
test('bounded wait verifies PR again, stops on failure and never treats missing runs as success',async()=>{
 let polls=0,reads=0;
 const read=async s=>s.startsWith('/pulls/')?(reads++,pr):({total_count:1,workflow_runs:[run(EXTRA,{status:++polls===1?'queued':'completed'})]});
 a.deepEqual(await waitChecks([EXTRA],ctx,{read,wait:async()=>{},attempts:2}),{pending:[],failed:[],checked:1});
 a.equal(reads,2);a.equal(polls,2);
 await a.rejects(waitChecks([EXTRA],ctx,{read:async s=>s.startsWith('/pulls/')?pr:{total_count:0,workflow_runs:[]},wait:async()=>{},attempts:2}),/unconfirmed/);
 await a.rejects(waitChecks([EXTRA],ctx,{read:async s=>s.startsWith('/pulls/')?pr:{total_count:1,workflow_runs:[run(EXTRA,{conclusion:'failure'})]},wait:async()=>a.fail('no retry')}),/failed/);
});
