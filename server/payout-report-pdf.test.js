'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
test('retired PDF button is absent, HTML preview and download remain',()=>{
  const source=fs.readFileSync(require.resolve('../public/payout-reports.js'),'utf8');
  const ctx=vm.createContext({});
  vm.runInContext(source,ctx);
  assert.equal(typeof ctx.downloadPayoutPdf,'undefined');
  assert.equal(typeof ctx.downloadPayoutReport,'function');
  assert.equal(typeof ctx.openPrintablePayoutReport,'function');
  assert.doesNotMatch(source,/pr-pdf-download|Скачать PDF/);
});
test('retired PDF endpoint is authenticated, validates ids, preserves cancellation and never renders',async()=>{
  const handlers=new Map();
  let allowed=false,queried=false,cancelled=false,exists=true;
  const queries=[];
  const db={prepare(sql){
    queried=true;queries.push(sql);
    if(sql.includes('FROM payout_cancelled_reports'))return {get:()=>cancelled?{id:1}:undefined};
    if(sql.includes('FROM payout_reports'))return {get:()=>exists?{id:12}:undefined};
    throw Error('unexpected query: '+sql);
  }};
  const mod={exports:{}};
  const localRequire=name=>{
    if(name==='./db')return db;
    if(name==='./routes-auth')return {requireAuth:()=>()=>allowed?{id:1}:null};
    if(name==='./http-utils')return {sendJson(res,status,data){res.status=status;res.data=data;}};
    if(name==='./payout-report-pdf')assert.fail('retired renderer imported');
    return require(name);
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./routes-payout-reports'),'utf8'),{require:localRequire,module:mod,exports:mod.exports,console});
  mod.exports.registerPayoutReportRoutes({get(p,fn){handlers.set(p,fn);},post(){}});
  const fn=handlers.get('/api/payout-reports/:id/pdf');
  async function invoke(id){const res={setHeader(){}};await fn({},res,{params:{id}});return res;}
  assert.equal((await invoke(12)).status,undefined);assert.equal(queried,false);
  allowed=true;
  assert.equal((await invoke('../../etc')).status,400);assert.equal(queried,false);
  assert.equal((await invoke(12)).status,410);
  assert.ok(queries.every(sql=>/^SELECT\b/i.test(sql)));
  assert.ok(queries.every(sql=>!sql.includes('snapshot_json')));
  cancelled=true;
  assert.equal((await invoke(12)).status,409);
  cancelled=false;exists=false;
  assert.equal((await invoke(12)).status,404);
});
