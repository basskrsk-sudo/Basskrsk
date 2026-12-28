'use strict';
// A single required-check candidate. Read-only GitHub token; no merge/deploy,
// cloud calls or secrets. Unknown trigger syntax and ambiguous evidence fail closed.
const fs=require('node:fs'),{execFileSync}=require('node:child_process');
const REPO='basskrsk-sudo/Basskrsk',SELF='.github/workflows/miniapp-checks.yml';
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const pathOK=v=>typeof v==='string'&&/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(v);
function need(ok,reason){if(!ok)throw Error(reason);}
function coreReady(needs){
 const required=['plan','critical','checkout-stress','full-core','full-integrations','ui-regressions'];
 need(needs&&required.every(n=>Object.hasOwn(needs,n)),'core_evidence_missing');
 need(['plan','critical','checkout-stress'].every(n=>needs[n].result==='success'),'core_failed');
 const full=needs.plan.outputs?.full,scope=needs.plan.outputs?.scope;
 need((full==='true'&&scope==='full')||(full==='false'&&['reserve-import','reserve-cloud','uptime-monitor','presentation-ui'].includes(scope)),'scope_unconfirmed');
 const expected=full==='true'?'success':'skipped';
 need(['full-core','full-integrations'].every(n=>needs[n].result===expected),'full_suite_unconfirmed');
 const uiExpected=full==='true'||scope==='presentation-ui'?'success':'skipped';
 need(needs['ui-regressions'].result===uiExpected,'ui_suite_unconfirmed');
}
function glob(pattern){
 // Current repository uses positive literal paths, * and ** only.
 // Never guess the semantics of future exclusion/type/complex patterns.
 need(typeof pattern==='string'&&/^[A-Za-z0-9_./*-]+$/.test(pattern)&&!pattern.includes('***')&&!pattern.startsWith('/'),'unsupported_path_pattern');
 let expression='^';
 for(let i=0;i<pattern.length;i++){
  const c=pattern[i];
  if(c==='*'){
   if(pattern[i+1]==='*'){
    i++;
    if(pattern[i+1]==='/'){i++;expression+='(?:.*/)?';}
    else expression+='.*';
   }else expression+='[^/]*';
  }else expression+=c==='.'?'\\.':c;
 }
 return new RegExp(expression+'$');
}
function prTrigger(raw){
 const lines=raw.split(/\r?\n/);
 const start=lines.findIndex(x=>/^on:\s*$/.test(x));
 need(start>=0&&lines.filter(x=>/^on:/.test(x)).length===1,'unsupported_workflow_trigger');
 let pr=false,branches=false,paths=null,inside=false;
 for(let i=start+1;i<lines.length;i++){
  const l=lines[i];
  if(!l.trim()||l.trimStart().startsWith('#'))continue;
  if(!/^\s/.test(l))break;
  if(/^  [a-z_]+:/.test(l)){
   const event=l.match(/^  ([a-z_]+):/)[1];
   // All events are read from this restricted root mapping. Non-PR events
   // are irrelevant, but the PR event must be a mapping with known filters.
   inside=event==='pull_request';
   if(inside){need(!pr&&/^  pull_request:\s*$/.test(l),'unsupported_pr_event');pr=true;}
   continue;
  }
  if(!inside)continue;
  if(/^    branches:\s*\[main\]\s*$/.test(l)){
   need(!branches,'duplicate_branches');branches=true;continue;
  }
  if(/^    paths:\s*$/.test(l)){
   need(paths===null,'duplicate_paths');paths=[];continue;
  }
  const m=l.match(/^      - (?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_./*-]+))\s*$/);
  need(paths!==null&&m,'unsupported_pr_filter');
  paths.push(glob(m[1]||m[2]||m[3]));
 }
 if(!pr)return null;
 need(paths===null||paths.length>0,'empty_path_filter');
 return paths===null?()=>true:files=>files.some(f=>paths.some(p=>p.test(f)));
}
function expectedWorkflows(before,after,files){
 need(Array.isArray(files)&&files.length>0&&files.length<=300,'diff_unconfirmed');
 const out=new Set();
 for(const map of [before,after]){
  need(map&&typeof map==='object'&&Object.hasOwn(map,SELF),'workflow_inventory_unconfirmed');
  for(const [file,raw] of Object.entries(map)){
   need(pathOK(file)&&typeof raw==='string'&&raw.length<=250000,'workflow_inventory_unconfirmed');
   const trigger=prTrigger(raw);
   if(file!==SELF&&trigger&&trigger(files))out.add(file);
  }
 }
 return [...out].sort();
}
function runVerdict(rows,expected,ctx){
 need(Array.isArray(rows)&&rows.length<=100,'run_inventory_unconfirmed');
 const newest=new Map();
 for(const r of rows){
  if(r.event!=='pull_request'||r.head_sha!==ctx.head||r.head_branch!==ctx.branch||
     r.head_repository?.full_name!==REPO)continue;
  if(!Array.isArray(r.pull_requests)||!r.pull_requests.some(p=>p.number===ctx.number&&
       p.head?.sha===ctx.head&&p.base?.sha===ctx.base&&p.base?.ref==='main'))continue;
  const file=typeof r.path==='string'?r.path.split('@')[0]:'';
  need(pathOK(file)&&Number.isSafeInteger(r.id)&&r.id>0,'run_identity_unconfirmed');
  if(file===SELF)continue;
  if(!newest.has(file)||newest.get(file).id<r.id)newest.set(file,r);
 }
 const files=[...new Set([...expected,...newest.keys()])].sort();
 const pending=[],failed=[];
 for(const file of files){
  const row=newest.get(file);
  if(!row||row.status!=='completed')pending.push(file);
  else if(row.conclusion!=='success')failed.push(file);
 }
 return {pending,failed,checked:files.length};
}
function git(args){return execFileSync('git',args,{encoding:'utf8',maxBuffer:32*1024*1024});}
function inventory(ref){
 const map={};
 const files=git(['ls-tree','-r','--name-only','-z',ref,'--','.github/workflows']).split('\0').filter(Boolean);
 need(files.length<=100,'workflow_inventory_too_large');
 for(const file of files){
  need(pathOK(file),'unknown_workflow_file');
  map[file]=git(['show',ref+':'+file]);
 }
 return map;
}
function context(env){
 need(env.GITHUB_REPOSITORY===REPO&&env.GITHUB_EVENT_NAME==='pull_request'&&env.CI_HEAD_REPO===REPO,'untrusted_pr');
 const ctx={head:env.CI_HEAD_SHA,base:env.CI_BASE_SHA,branch:env.CI_HEAD_REF,number:Number(env.CI_PR_NUMBER)};
 need(sha(ctx.head)&&sha(ctx.base)&&typeof ctx.branch==='string'&&ctx.branch.length>0&&
  /^[1-9]\d{0,8}$/.test(env.CI_PR_NUMBER||''),'invalid_pr_context');
 return ctx;
}
function verifyTree(ctx){
 // Checkout is the exact PR merge commit. Require its application tree to
 // match the head so older optional checks cannot hide untested base changes.
 // A strict up-to-date branch rule will independently enforce this on merge.
 need(git(['rev-parse','HEAD^1']).trim()===ctx.base&&git(['rev-parse','HEAD^2']).trim()===ctx.head,'merge_parent_changed');
 need(git(['rev-parse','HEAD^{tree}']).trim()===git(['rev-parse',ctx.head+'^{tree}']).trim(),'branch_update_required');
}
async function api(suffix,token){
 need(typeof token==='string'&&token.length>0,'read_token_missing');
 let r;
 try{
  r=await fetch('https://api.github.com/repos/'+REPO+suffix,{redirect:'error',headers:{
   Authorization:'Bearer '+token,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'
  },signal:AbortSignal.timeout(10000)});
 }catch{throw Error('github_read_unavailable');}
 need(r.ok,'github_read_unavailable');
 return r.json();
}
function verifyPR(pr,ctx){
 need(pr?.number===ctx.number&&pr.state==='open'&&pr.base?.ref==='main'&&
  pr.base?.sha===ctx.base&&pr.head?.sha===ctx.head&&pr.head?.ref===ctx.branch&&
  pr.head?.repo?.full_name===REPO,'pr_changed_or_unconfirmed');
 // A draft is intentionally not mergeable by this gate. Never infer readiness
 // when the API fails to return an explicit draft flag.
 need(pr.draft!==true,'pr_draft_not_ready');
 need(pr.draft===false,'pr_readiness_unconfirmed');
}
async function waitChecks(expected,ctx,{read,wait=(ms)=>new Promise(resolve=>setTimeout(resolve,ms)),attempts=9}){
 await verifyPR(await read('/pulls/'+ctx.number),ctx);
 for(let i=0;i<attempts;i++){
  const q=new URLSearchParams({event:'pull_request',head_sha:ctx.head,per_page:'100'});
  const data=await read('/actions/runs?'+q);
  need(Number.isSafeInteger(data.total_count)&&data.total_count<=100&&
       Array.isArray(data.workflow_runs)&&data.workflow_runs.length===data.total_count,'run_inventory_unconfirmed');
  const v=runVerdict(data.workflow_runs,expected,ctx);
  console.log('Optional workflows: '+JSON.stringify(v));
  need(!v.failed.length,'additional_checks_failed');
  if(!v.pending.length){
   verifyPR(await read('/pulls/'+ctx.number),ctx);
   return v;
  }
  if(i+1<attempts)await wait(15000);
 }
 throw Error('additional_checks_unconfirmed');
}
async function main(){
 const env=process.env,ctx=context(env);
 coreReady(JSON.parse(env.CI_NEEDS));verifyTree(ctx);
 const files=git(['diff','--name-only','--no-renames','-z',ctx.base,ctx.head,'--']).split('\0').filter(Boolean);
 const expected=expectedWorkflows(inventory(ctx.base),inventory(ctx.head),files);
 console.log('Expected optional workflows: '+JSON.stringify(expected));
 const verdict=await waitChecks(expected,ctx,{read:suffix=>api(suffix,env.GH_TOKEN)});
 fs.appendFileSync(env.GITHUB_STEP_SUMMARY,'## HvostMarket merge readiness\n\nCore checks and '+verdict.checked+' applicable additional workflow(s) passed for the exact PR head. No merge or deployment performed by this check.\n');
}
if(require.main===module)main().catch(e=>{console.error('Merge readiness not confirmed: '+e.message);process.exitCode=1;});
module.exports={glob,prTrigger,expectedWorkflows,coreReady,runVerdict,verifyPR,waitChecks};
