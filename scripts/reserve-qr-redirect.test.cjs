'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {route,gateway,handler}=require('./reserve-qr-redirect.cjs');
const base=new URL('https://pay.хвостмаркет.рф').origin;
function get(path,queryStringParameters=null,multiValueQueryStringParameters=null){
 return {httpMethod:'GET',path,queryStringParameters,multiValueQueryStringParameters};
}
test('both printed QR formats preserve point and product without cache',()=>{
 for(const event of [get('/p/OWN-017/treat-1'),get('/',{ref:'OWN-017',product:'treat-1'}),get('/',{ref:'OWN-017',product:'treat-1'},{ref:['OWN-017'],product:['treat-1']})]){
  const r=route(event,true);
  assert.equal(r.statusCode,302);
  assert.equal(r.headers.Location,base+'/p/OWN-017/treat-1');
  assert.match(r.headers['Cache-Control'],/no-store/);
 }
 assert.equal(route(get('/point/OWN-017'),true).headers.Location,base+'/point/OWN-017');
 assert.equal(route(get('/'),true).headers.Location,base+'/');
 assert.equal(route(get('/p/OWN-017/%D0%BA%D0%BE%D1%80%D0%BC'),true).headers.Location,base+'/p/OWN-017/%D0%BA%D0%BE%D1%80%D0%BC');
});
test('no forwarding of callbacks, private routes, post bodies or tokens',()=>{
 for(const event of [
   {...get('/p/1/a'),httpMethod:'POST',body:'secret'},get('/api/points'),get('/api/payment/webhook'),get('/return',{a:'secret'}),get('/gift/abc'),get('/admin'),get('/',{ref:'1',product:'a',token:'secret'}),get('/p/1/a',{phone:'secret'}),
   get('//evil.example'),get('/p/1/%2f%2fevil.example'),get('/p/1/..'),get('/p/1/%2e%2e'),get('/',{ref:'1',product:'a'},{ref:['1','2'],product:['a']}),get('/p/1/%ZZ')
 ]){
   const r=route(event,true);
   assert.ok([400,503].includes(r.statusCode),JSON.stringify(event));
   assert.equal(r.headers.Location,undefined);
   assert.ok(!r.body.includes('secret'));
 }
 assert.equal(route(get('/p/1/a'),false).statusCode,503);
 assert.equal(route(undefined,true).statusCode,503);
});
test('only explicit enable flag activates router; gateway uses private function',async()=>{
 const saved=process.env.RESERVE_QR_REDIRECT_ENABLED;
 try{
  delete process.env.RESERVE_QR_REDIRECT_ENABLED;
  assert.equal((await handler(get('/p/1/a'))).statusCode,503);
  process.env.RESERVE_QR_REDIRECT_ENABLED='1';
  assert.equal((await handler(get('/p/1/a'))).statusCode,302);
 }finally{if(saved===undefined)delete process.env.RESERVE_QR_REDIRECT_ENABLED;else process.env.RESERVE_QR_REDIRECT_ENABLED=saved;}
 const spec=gateway('a'.repeat(20),'b'.repeat(20));
 assert.deepEqual(Object.keys(spec.paths),['/','/{rest+}']);
 for(const path of Object.values(spec.paths)){
  const i=path['x-yc-apigateway-any-method']['x-yc-apigateway-integration'];
  assert.equal(i.tag,'qr-redirect');
  assert.equal(i.payload_format_version,'1.0');
  assert.equal(i.service_account_id,'b'.repeat(20));
 }
 assert.throws(()=>gateway('invalid','b'.repeat(20)));
});
