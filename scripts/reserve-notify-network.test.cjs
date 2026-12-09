'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {diagnose,probe}=require('./reserve-notify-network.cjs');
const lookup=async()=>({address:'192.0.2.1',family:4});
test('network diagnostics use fixed endpoints and report only safe status',async()=>{
 const calls=[];
 const r=await diagnose({lookup:async h=>{calls.push(h);return lookup();},connect:async()=>true,http:async()=>401});
 assert.deepEqual(calls.sort(),['api.telegram.org','platform-api2.max.ru']);
 assert.equal(r.credentialsSent,false);assert.equal(r.ipv4Only,true);
 for(const p of [r.telegram,r.max]){
  assert.equal(p.dns,'ok');assert.equal(p.tcp,'ok');assert.equal(p.tls,'ok');assert.equal(p.http,'ok');assert.equal(p.httpStatus,401);
 }
 assert.equal(JSON.stringify(r).includes('192.0.2.1'),false);
});
test('network diagnostics stop at first failed layer, do not expose error message',async()=>{
 const error=Object.assign(Error('sensitive raw data'),{code:'ETIMEDOUT'});
 const r=await probe('api.telegram.org',{lookup,connect:async()=>{throw error;},http:()=>{throw Error('must not run');}});
 assert.equal(r.dns,'ok');assert.equal(r.tcp,'ETIMEDOUT');assert.equal(r.tls,'not_run');assert.equal(r.http,'not_run');
 assert.equal(JSON.stringify(r).includes('sensitive'),false);
});
test('TLS failures are distinct from TCP failures',async()=>{
 const r=await probe('api.telegram.org',{lookup,connect:async(_ip,_host,secure)=>{if(secure)throw Object.assign(Error('private certificate details'),{code:'UNABLE_TO_VERIFY_LEAF_SIGNATURE'});return true;},http:()=>{throw Error('must not run');}});
 assert.equal(r.tcp,'ok');assert.equal(r.tls,'UNABLE_TO_VERIFY_LEAF_SIGNATURE');assert.equal(r.http,'not_run');
});
test('invalid DNS replies stop before opening sockets',async()=>{
 const r=await probe('api.telegram.org',{lookup:async()=>({address:'invalid'}),connect:()=>{throw Error('must not run');}});
 assert.equal(r.dns,'network_error');assert.equal(r.tcp,'not_run');
});
