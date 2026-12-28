'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');

test('retired Win-back returns 410 for admin and no personal data, sends or writes',()=>{
  const source=read('server/winback.js');
  const module={exports:{}},routes={};
  const deps={
    './http-utils':{sendJson(res,status,body){res.status=status;res.body=body;}},
    './routes-auth':{requireAuth:roles=>(req,res)=>roles.includes(req.role)?{id:1}:(res.status=401,null)}
  };
  vm.runInNewContext(source,{module,require:name=>{
    assert.ok(Object.hasOwn(deps,name),'no business modules may load: '+name);
    return deps[name];
  }});
  module.exports.registerWinbackRoutes({
    get:(url,fn)=>routes['GET '+url]=fn,
    post:(url,fn)=>routes['POST '+url]=fn
  });
  for(const name of ['GET /api/admin/winback/candidates','POST /api/admin/winback/run']){
    for(const role of ['admin','customer']){
      const res={};
      routes[name]({role},res,{});
      assert.equal(res.status,role==='admin'?410:401);
      if(role==='admin')assert.equal(res.body.code,'WINBACK_RETIRED');
      assert.equal(res.body?.candidates,undefined);
    }
  }
  assert.deepEqual(Object.keys(module.exports),['registerWinbackRoutes']);
  assert.doesNotMatch(source,/setInterval|setTimeout|awardBones|sendToChat|db\.prepare/);
  const main=read('server/server.js'),admin=read('public/taiga-admin.html'),nav=read('public/admin-navigation.js');
  assert.match(main,/registerWinbackRoutes\(router\)/);
  assert.doesNotMatch(main,/\.scheduleWinback\s*\(/);
  assert.doesNotMatch(admin,/sec-winback|runWinbackNow|loadWinbackCandidates|\/api\/admin\/winback/);
  assert.doesNotMatch(nav,/loadWinbackCandidates|\['winback','Возврат клиентов'\]/);
  assert.match(nav,/if\(id==='winback'\)id='campaigns'/);
});
