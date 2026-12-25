'use strict';
// Deliberate allowlist. Shared, unknown, mixed and deleted files require full CI.
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const groups={
  'reserve-import':new Set(['server/reserve-order-import.js','public/reserve-order-import.js','scripts/reserve-order-import.test.cjs']),
  'reserve-cloud':new Set(['scripts/build-emergency-payment.cjs','scripts/reserve-cloud-entry.cjs',
    'scripts/reserve-cloud-entry.test.cjs','scripts/reserve-event-journal.cjs','scripts/reserve-event-journal.test.cjs',
    'scripts/reserve-flow.cjs','scripts/reserve-flow.test.cjs','scripts/reserve-health-observer.cjs',
    'scripts/reserve-health-observer.test.cjs','scripts/reserve-qr-redirect.cjs','scripts/reserve-qr-redirect.test.cjs',
    'scripts/reserve-ydb-probe.cjs','scripts/reserve-ydb-store.cjs','scripts/reserve-ydb-store.test.cjs']),
  'uptime-monitor':new Set(['scripts/site-uptime-monitor.js','scripts/site-uptime-monitor.test.js']),
  // Only these isolated map/call-list styles are eligible. Shared CSS, HTML,
  // scripts, finance, auth and mixed changes always require full CI.
  'presentation-ui':new Set(['public/miniapp-network-map.css','public/miniapp-leads.css'])
};
const full=reason=>({scope:'full',full:true,reason});
const html='public/taiga-admin.html';
function versionOnly(before,after){
  if(typeof before!=='string'||typeof after!=='string'||before===after)return false;
  const pattern=/<script src="\/reserve-order-import\.js\?v=[A-Za-z0-9._-]+"><\/script>/g;
  return (before.match(pattern)||[]).length===1&&(after.match(pattern)||[]).length===1&&
    before.replace(pattern,'<reserve-import-version>')===after.replace(pattern,'<reserve-import-version>');
}
function classify({event,files,exists=()=>true,readBefore,readAfter}){
  if(event!=='pull_request')return full('scheduled-or-manual');
  if(!Array.isArray(files)||!files.length)return full('empty-or-unavailable-diff');
  const scopes=new Set();
  for(const file of files){
    if(typeof file!=='string'||!exists(file))return full('deleted-or-unknown-file');
    if(file===html){
      if(!versionOnly(readBefore?.(file),readAfter?.(file)))return full('shared-admin-html');
      scopes.add('reserve-import');continue;
    }
    const group=Object.entries(groups).find(([,paths])=>paths.has(file))?.[0];
    if(!group)return full('shared-or-unclassified-file');
    scopes.add(group);
  }
  if(scopes.size!==1)return full('mixed-scopes');
  return {scope:[...scopes][0],full:false,reason:'explicit-allowlist'};
}
function git(args){return execFileSync('git',args,{encoding:'utf8',maxBuffer:32*1024*1024});}
function plan(env=process.env){
  if(env.GITHUB_EVENT_NAME!=='pull_request')return {result:full('scheduled-or-manual'),files:[]};
  const base=env.CI_BASE_SHA;
  if(!/^[a-f0-9]{40}$/i.test(base||''))return {result:full('invalid-base'),files:[]};
  try{
    const files=git(['diff','--name-only','--no-renames','-z',base,'HEAD','--']).split('\0').filter(Boolean);
    return {files,result:classify({event:env.GITHUB_EVENT_NAME,files,
      exists:file=>fs.existsSync(file),readBefore:file=>git(['show',base+':'+file]),
      readAfter:file=>fs.readFileSync(file,'utf8')})};
  }catch{return {result:full('diff-unavailable'),files:[]};}
}
function main(){
  const {result,files}=plan();
  console.log('CI scope:',result.scope,'reason:',result.reason,'changed files:',files.length);
  for(const file of files){
    if(fs.existsSync(file)&&/\.(?:js|cjs|mjs)$/.test(file)&&/^(?:server|public|scripts)\//.test(file)){
      console.log('Syntax:',JSON.stringify(file));
      execFileSync(process.execPath,['--check',file],{stdio:'inherit'});
    }
  }
  if(!process.env.GITHUB_OUTPUT)throw Error('Missing GITHUB_OUTPUT');
  fs.appendFileSync(process.env.GITHUB_OUTPUT,'full='+result.full+'\nscope='+result.scope+'\n');
}
if(require.main===module)main();
module.exports={classify,versionOnly};
