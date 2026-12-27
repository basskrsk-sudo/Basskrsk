'use strict';
// Exact Docker application inputs; mirror .dockerignore exclusions.
// Never read /data, generated aliases or credentials.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const INPUTS=Object.freeze(['Dockerfile','package.json','backlog.json','server','public',
 'cloud/club-max-delivery/protocol.cjs','scripts/restore-doc-aliases.js',
 'scripts/reserve-event-journal.cjs','scripts/release-fingerprint.cjs',
 'scripts/reserve-club-max-ingress.cjs','scripts/install-runtime-apk-bundle.sh']);
const sha=raw=>crypto.createHash('sha256').update(raw).digest('hex');
const valid=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function excluded(rel){
 return /^server\/[^/]+\.test\.(?:js|cjs|mjs)$/.test(rel)||/^public\/docs\/#U[^/]*\.pdf$/.test(rel);
}
function fingerprint(root){
 const rows=[];
 function visit(rel){
  if(excluded(rel))return;
  const full=path.join(root,...rel.split('/')),st=fs.lstatSync(full);
  if(st.isDirectory()){for(const name of fs.readdirSync(full).sort())visit(rel+'/'+name);return;}
  if(!st.isFile())throw Error('Unsupported runtime input type');
  rows.push([rel,sha(fs.readFileSync(full))]);
 }
 for(const rel of INPUTS)visit(rel);
 rows.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
 return sha(JSON.stringify({version:1,files:rows}));
}
function readFingerprint(root){
 try{
  const file=path.join(root,'runtime-release.json');
  if(fs.statSync(file).size>1024)return null;
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  return v?.version===1&&valid(v.fingerprint)?v.fingerprint:null;
 }catch{return null;}
}
if(require.main===module)process.stdout.write(JSON.stringify({version:1,fingerprint:fingerprint(path.resolve(__dirname,'..'))})+'\n');
module.exports={INPUTS,excluded,fingerprint,readFingerprint,valid};
