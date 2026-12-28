'use strict';
// A non-publishing release plan. GitHub evidence only; never treats a
// successful plan as a guarantee of checkout continuity or permission to push.
const fs=require('node:fs');
const REPO='basskrsk-sudo/Basskrsk',MAX_COMMITS=25;
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const pos=v=>Number.isSafeInteger(v)&&v>0;
const arr=v=>Array.isArray(v)&&v.length<=100;
function need(ok,reason){if(!ok)throw Error(reason);}
const refs=async read=>{
 const [main,production]=await Promise.all([read('/git/ref/heads/main'),read('/git/ref/heads/production')]);
 const a=main?.object?.sha,b=production?.object?.sha;
 need(sha(a)&&sha(b),'refs_unconfirmed');return {main:a,production:b};
};
function branchProtection(rules){
 return arr(rules)&&['deletion','non_fast_forward','update'].every(type=>rules.some(r=>r.type===type));
}
function comparison(data,base,head){
 need(data?.status==='ahead'&&data?.base_commit?.sha===base&&data?.merge_base_commit?.sha===base,
  'not_a_fast_forward');
 need(pos(data.total_commits)&&data.total_commits<=MAX_COMMITS&&data.ahead_by===data.total_commits&&data.behind_by===0&&
  Array.isArray(data.commits)&&data.commits.length===data.total_commits,'batch_incomplete_or_too_large');
 let prior=base;
 for(const c of data.commits){
  need(sha(c.sha)&&c.parents?.length===1&&c.parents[0].sha===prior&&sha(c.commit?.tree?.sha),'nonlinear_or_unconfirmed_batch');
  prior=c.sha;
 }
 need(prior===head,'candidate_not_exact');return data.commits;
}
async function commitEvidence(read,commit){
 const associated=await read('/commits/'+commit.sha+'/pulls?per_page=100');
 need(arr(associated)&&associated.length<100,'pr_inventory_unconfirmed');
 const matches=associated.filter(p=>p.state==='closed'&&p.base?.ref==='main'&&p.merge_commit_sha===commit.sha&&pos(p.number));
 need(matches.length===1,'merged_pr_unconfirmed');
 const p=await read('/pulls/'+matches[0].number);
 need(p?.merged===true&&p.state==='closed'&&p.merge_commit_sha===commit.sha&&p.base?.ref==='main'&&
  p.base?.sha===commit.parents[0].sha&&p.head?.repo?.full_name===REPO&&sha(p.head?.sha)&&
  typeof p.head.ref==='string'&&p.head.ref.length>0&&p.number===matches[0].number,'pr_identity_unconfirmed');
 const head=await read('/git/commits/'+p.head.sha);
 need(head?.sha===p.head.sha&&head.tree?.sha===commit.commit.tree.sha,'merged_tree_differs');
 const runs=await read('/actions/runs?event=pull_request&head_sha='+p.head.sha+'&per_page=100');
 need(arr(runs?.workflow_runs)&&runs.total_count===runs.workflow_runs.length&&runs.total_count<100,'ci_inventory_unconfirmed');
 const matched=runs.workflow_runs.filter(r=>r.event==='pull_request'&&r.head_sha===p.head.sha&&
  r.head_branch===p.head.ref&&r.head_repository?.full_name===REPO&&
  typeof r.path==='string'&&r.path.split('@')[0]==='.github/workflows/miniapp-checks.yml');
 need(matched.length>0&&matched.every(r=>pos(r.id)&&pos(r.run_attempt)),'ci_run_unconfirmed');
 const run=matched.sort((a,b)=>b.id-a.id)[0];
 // GitHub may omit the PR links after merge. Do not invent a base binding:
 // the required job checked it before merge, but independent proof is absent.
 need(arr(run.pull_requests),'ci_pr_links_unconfirmed');
 const bound=run.pull_requests.some(x=>x.number===p.number&&
  x.head?.sha===p.head.sha&&x.base?.sha===p.base.sha&&x.base?.ref==='main');
 // A receipt may replace a missing historical link, never contradictory links.
 need(bound||run.pull_requests.length===0,'ci_pr_link_conflict');
 need(run.status==='completed'&&run.conclusion==='success','ci_not_successful');
 const jobs=await read('/actions/runs/'+run.id+'/attempts/'+run.run_attempt+'/jobs?per_page=100');
 need(arr(jobs?.jobs)&&jobs.total_count===jobs.jobs.length&&jobs.total_count<100,'ci_jobs_unconfirmed');
 const gates=jobs.jobs.filter(x=>x.name==='HvostMarket merge readiness');
 need(gates.length===1&&gates[0].status==='completed'&&gates[0].conclusion==='success','required_gate_unconfirmed');
 // A merged PR's link can disappear. New gates retain a precise receipt.
 let receipt=false;
 if(!bound){
  const artifacts=await read('/actions/runs/'+run.id+'/artifacts?per_page=100');
  need(arr(artifacts?.artifacts)&&artifacts.total_count===artifacts.artifacts.length&&artifacts.total_count<100,'ci_receipts_unconfirmed');
  const name='hm-merge-evidence-pr-'+p.number+'-'+p.base.sha+'-'+p.head.sha+'-attempt-'+run.run_attempt;
  const exact=artifacts.artifacts.filter(a=>a.name===name&&a.expired===false&&pos(a.id)&&pos(a.size_in_bytes));
  receipt=exact.length===1;
  if(receipt&&exact[0].workflow_run!=null){
   const origin=exact[0].workflow_run;
   // The artifact listing is scoped to the run; reject contradictory origin
   // metadata if GitHub includes it in the returned artifact record.
   need(origin.id===run.id&&origin.head_sha===p.head.sha&&origin.head_branch===p.head.ref,'ci_receipt_origin_conflict');
  }
 }
 return {commit:commit.sha,pr:p.number,ci_run:run.id,ci_attempt:run.run_attempt,exact_pr_link_retained:bound,exact_gate_receipt:receipt};
}
async function plan({read,expectedProduction,candidate,releaseBranch}){
 const blockers=[],commits=[];
 const result={version:1,advisory_only:true,release_allowed:false,status:'blocked',candidate:null,production:null,
  commits,blockers,external_checks_required:['confirmed_amvera_branch_binding','protected_release_operator_and_lock',
   'fresh_main_and_reserve_payment_checks','coordinated_checkout_during_switch','backup_restore_and_rollback']};
 const block=reason=>{if(!blockers.includes(reason))blockers.push(reason);};
 if(!sha(expectedProduction)||!sha(candidate)){block('invalid_explicit_shas');return result;}
 result.candidate=candidate;result.production=expectedProduction;
 if(releaseBranch!=='production')block('release_branch_not_configured');
 try{
  const before=await refs(read);
  need(before.main===candidate&&before.production===expectedProduction,'branch_heads_changed');
  try{if(!branchProtection(await read('/rules/branches/production')))block('production_protection_incomplete');}
  catch{block('production_protection_unconfirmed');}
  if(candidate===expectedProduction){block('nothing_to_release');return result;}
  const batch=comparison(await read('/compare/'+expectedProduction+'...'+candidate+'?per_page=100'),expectedProduction,candidate);
  for(const commit of batch){
   try{
    const evidence=await commitEvidence(read,commit);commits.push(evidence);
    if(!evidence.exact_pr_link_retained&&!evidence.exact_gate_receipt)block('historical_ci_pr_link_unconfirmed');
   }catch(e){block('commit_ci_unconfirmed');commits.push({commit:commit.sha,confirmed:false});}
  }
  const after=await refs(read);
  need(after.main===candidate&&after.production===expectedProduction,'branch_heads_changed');
 }catch(e){
  const known=['refs_unconfirmed','branch_heads_changed','not_a_fast_forward','batch_incomplete_or_too_large','nonlinear_or_unconfirmed_batch','candidate_not_exact'];
  block(known.includes(e.message)?e.message:'github_read_unconfirmed');
 }
 result.status=blockers.length?'blocked':'github_checks_clear';
 return result;
}
async function api(suffix,token){
 need(typeof token==='string'&&token.length>0,'read_token_missing');
 const res=await fetch('https://api.github.com/repos/'+REPO+suffix,{method:'GET',redirect:'error',
  headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},
  signal:AbortSignal.timeout(10000)});
 need(res.ok,'github_read_unconfirmed');return res.json();
}
async function main(){
 const env=process.env;
 need(env.GITHUB_REPOSITORY===REPO&&env.GITHUB_REF==='refs/heads/main'&&
  env.GITHUB_EVENT_NAME==='workflow_dispatch'&&
  env.GITHUB_WORKFLOW_REF===REPO+'/.github/workflows/production-release-plan.yml@refs/heads/main','untrusted_dispatch');
 const report=await plan({read:suffix=>api(suffix,env.GH_TOKEN),expectedProduction:env.HM_EXPECTED_PRODUCTION,
  candidate:env.HM_CANDIDATE,releaseBranch:env.HM_AMVERA_RELEASE_BRANCH});
 console.log(JSON.stringify(report));
 if(env.GITHUB_STEP_SUMMARY)fs.appendFileSync(env.GITHUB_STEP_SUMMARY,
  '## Production release plan (read-only)\n\n'+
  'GitHub verdict: '+report.status+'\n\nCandidate: '+(report.candidate||'unconfirmed')+
  '\n\nProduction: '+(report.production||'unconfirmed')+'\n\nChecked commits: '+report.commits.length+
  '\n\nBlockers: '+(report.blockers.join(', ')||'none in GitHub evidence')+
  '\n\nPublication is NOT authorized. External payment, Amvera binding, lock and rollback checks are mandatory.\n');
 if(report.status!=='github_checks_clear')process.exitCode=1;
}
if(require.main===module)main().catch(()=>{console.error('Production release plan unconfirmed. No publication attempted.');process.exitCode=1;});
module.exports={branchProtection,comparison,commitEvidence,plan};
