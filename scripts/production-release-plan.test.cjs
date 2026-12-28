'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {plan}=require('./production-release-plan.cjs');
const repo='basskrsk-sudo/Basskrsk',base='a'.repeat(40),head='b'.repeat(40),prHead='c'.repeat(40),tree='d'.repeat(40);
const rules=[{type:'deletion'},{type:'non_fast_forward'},{type:'update'}];
const commit={sha:head,parents:[{sha:base}],commit:{tree:{sha:tree}}};
const diff={status:'ahead',base_commit:{sha:base},merge_base_commit:{sha:base},total_commits:1,ahead_by:1,behind_by:0,commits:[commit]};
const pr={number:739,state:'closed',merged:true,base:{ref:'main',sha:base},head:{sha:prHead,ref:'feature/checked',repo:{full_name:repo}},merge_commit_sha:head};
const run={id:123,run_attempt:2,event:'pull_request',status:'completed',conclusion:'success',head_sha:prHead,head_branch:pr.head.ref,head_repository:{full_name:repo},path:'.github/workflows/miniapp-checks.yml',pull_requests:[{number:739,base:{sha:base,ref:'main'},head:{sha:prHead}}]};
const gate={name:'HvostMarket merge readiness',status:'completed',conclusion:'success'};
const comparePath='/compare/'+base+'...'+head+'?per_page=100',runPath='/actions/runs?event=pull_request&head_sha='+prHead+'&per_page=100';
const jobsPath='/actions/runs/123/attempts/2/jobs?per_page=100',receiptPath='/actions/runs/123/artifacts?per_page=100';
const receipt={id:42,name:'hm-merge-evidence-pr-739-'+base+'-'+prHead+'-attempt-2',expired:false,size_in_bytes:100};
function fixture(overrides={}){
 const values={
  '/git/ref/heads/main':{object:{sha:head}},'/git/ref/heads/production':{object:{sha:base}},
  '/rules/branches/production':rules,[comparePath]:diff,['/commits/'+head+'/pulls?per_page=100']:[pr],
  '/pulls/739':pr,['/git/commits/'+prHead]:{sha:prHead,tree:{sha:tree}},
  [runPath]:{total_count:1,workflow_runs:[run]},[jobsPath]:{total_count:1,jobs:[gate]},
  [receiptPath]:{total_count:1,artifacts:[receipt]},...overrides
 };
 return async suffix=>{
  a.ok(Object.hasOwn(values,suffix),'Unexpected read '+suffix);
  const v=values[suffix];if(v instanceof Error)throw v;return typeof v==='function'?v():v;
 };
}
const opts={expectedProduction:base,candidate:head,releaseBranch:'production'};
test('even complete GitHub proof is advisory and never permits a release',async()=>{
 const r=await plan({...opts,read:fixture()});
 a.equal(r.status,'github_checks_clear');a.equal(r.release_allowed,false);a.equal(r.advisory_only,true);
 a.deepEqual(r.blockers,[]);a.equal(r.commits[0].pr,739);a.equal(r.commits[0].exact_pr_link_retained,true);
 a.ok(r.external_checks_required.includes('fresh_main_and_reserve_payment_checks'));
});
test('retained exact gate receipt restores the CI binding lost from closed PR links',async()=>{
 const oldRun={...run,pull_requests:[]};
 const r=await plan({...opts,read:fixture({[runPath]:{total_count:1,workflow_runs:[oldRun]}})});
 a.equal(r.status,'github_checks_clear');a.equal(r.commits[0].exact_pr_link_retained,false);a.equal(r.commits[0].exact_gate_receipt,true);
 for(const artifact of [{...receipt,expired:true},{...receipt,name:receipt.name.replace('attempt-2','attempt-1')},{...receipt,name:'unrelated'}]){
  const failed=await plan({...opts,read:fixture({[runPath]:{total_count:1,workflow_runs:[oldRun]},[receiptPath]:{total_count:1,artifacts:[artifact]}})});
  a.equal(failed.status,'blocked');a.ok(failed.blockers.includes('historical_ci_pr_link_unconfirmed'));a.equal(failed.release_allowed,false);
 }
});
test('a receipt cannot override conflicting PR links or conflicting artifact origin',async()=>{
 const oldRun={...run,pull_requests:[]};
 const validOrigin={id:run.id,head_sha:prHead,head_branch:pr.head.ref};
 const withOrigin={...receipt,workflow_run:validOrigin};
 const good=await plan({...opts,read:fixture({[runPath]:{total_count:1,workflow_runs:[oldRun]},[receiptPath]:{total_count:1,artifacts:[withOrigin]}})});
 a.equal(good.status,'github_checks_clear');
 for(const wrong of [{...run,pull_requests:[{...run.pull_requests[0],number:999}]},{...run,pull_requests:[{...run.pull_requests[0],base:{sha:head,ref:'main'}}]},{...run,pull_requests:undefined}]){
  const r=await plan({...opts,read:fixture({[runPath]:{total_count:1,workflow_runs:[wrong]}})});
  a.equal(r.status,'blocked');a.ok(r.blockers.includes('commit_ci_unconfirmed'));
 }
 for(const origin of [{...validOrigin,id:999},{...validOrigin,head_sha:head},{...validOrigin,head_branch:'wrong'}]){
  const r=await plan({...opts,read:fixture({[runPath]:{total_count:1,workflow_runs:[oldRun]},[receiptPath]:{total_count:1,artifacts:[{...receipt,workflow_run:origin}]}})});
  a.equal(r.status,'blocked');a.ok(r.blockers.includes('commit_ci_unconfirmed'));a.equal(r.release_allowed,false);
 }
});
test('wrong branch, missing protection, stale SHA and invalid evidence fail closed',async()=>{
 for(const [changes,reason] of [
  [{releaseBranch:'main'},'release_branch_not_configured'],
  [{candidate:'wrong'},'invalid_explicit_shas'],
  [{read:fixture({'/rules/branches/production':rules.slice(0,2)})},'production_protection_incomplete'],
  [{read:fixture({'/rules/branches/production':Error('forbidden')})},'production_protection_unconfirmed'],
  [{read:fixture({'/git/ref/heads/main':{object:{sha:base}}})},'branch_heads_changed'],
  [{read:fixture({[comparePath]:{...diff,status:'diverged'}})},'not_a_fast_forward'],
  [{read:fixture({[comparePath]:{...diff,total_commits:26,ahead_by:26}})},'batch_incomplete_or_too_large'],
  [{read:fixture({[comparePath]:{...diff,commits:[{...commit,parents:[{sha:base},{sha:prHead}]}]}})},'nonlinear_or_unconfirmed_batch'],
  [{read:fixture({['/git/commits/'+prHead]:{sha:prHead,tree:{sha:base}}})},'commit_ci_unconfirmed'],
  [{read:fixture({[jobsPath]:{total_count:1,jobs:[{...gate,conclusion:'failure'}]}})},'commit_ci_unconfirmed'],
  [{read:fixture({[runPath]:{total_count:2,workflow_runs:[run,{...run,id:124,status:'in_progress',conclusion:null}]}})},'commit_ci_unconfirmed'],
 ]){
  const r=await plan({...opts,read:fixture(),...changes});
  a.equal(r.status,'blocked',reason);a.ok(r.blockers.includes(reason),reason);a.equal(r.release_allowed,false);
 }
});
test('ref movement during review and no changes both block publication',async()=>{
 let reads=0;
 const r=await plan({...opts,read:fixture({'/git/ref/heads/main':()=>({object:{sha:++reads===1?head:prHead}})})});
 a.ok(r.blockers.includes('branch_heads_changed'));a.equal(r.release_allowed,false);
 const same=await plan({...opts,candidate:base,read:fixture({'/git/ref/heads/main':{object:{sha:base}}})});
 a.ok(same.blockers.includes('nothing_to_release'));a.equal(same.release_allowed,false);
});
test('workflow is manual, read-only and records evidence only after required gate succeeds',()=>{
 const read=n=>fs.readFileSync(path.join(__dirname,'..','.github','workflows',n),'utf8');
 const workflow=read('production-release-plan.yml'),gateWorkflow=read('miniapp-checks.yml'),release=read('amvera-release-confirmation.yml');
 a.match(workflow,/^on:\s+workflow_dispatch:/m);
 a.match(workflow,/github\.ref == 'refs\/heads\/main'/);
 a.match(workflow,/group: hm-production-release-plan\s+cancel-in-progress: false/);
 a.doesNotMatch(workflow,/contents:\s*write|id-token:\s*write|git push|schedule:|pull_request:|update-ref/);
 const confirmed=gateWorkflow.indexOf('run: node scripts/merge-ready.cjs'),receipt=gateWorkflow.indexOf('name: Record exact verified PR receipt',confirmed);
 a.ok(confirmed>=0&&receipt>confirmed);
 const uploaded=gateWorkflow.slice(receipt);
 a.match(uploaded,/actions\/upload-artifact@v4/);
 a.match(uploaded,/name: hm-merge-evidence-pr-/);
 a.match(uploaded,/if-no-files-found: error/);
 a.doesNotMatch(uploaded,/if: always\(\)|continue-on-error: true/);
 a.match(release,/node --test .*scripts\/production-release-plan\.test\.cjs/);
});
