'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {classify,decide,makeServer,MAIN,PAY,GATEWAY}=require('./decision.cjs');
const qr='/p/salon-one/beef',old='/?ref=salon-one&product=beef';
const request=(raw=qr,phase='decide',method='GET')=>({raw,phase,method});
const mock=(status,loc)=>async(url,options)=>{
 assert.equal(url,GATEWAY+'/q'+qr);
 assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');
 assert.equal(options.credentials,'omit');assert.ok(!options.headers.Cookie);
 return new Response(null,{status,headers:loc?{Location:loc}:{}});
};
test('only exact existing product QR formats are eligible',()=>{
 for(const raw of [qr,qr+'/',old,old+'&utm_source=printed',qr+'?yclid=1'])assert.equal(classify('GET',raw),qr);
 assert.equal(classify('HEAD','/p/abc/%D0%BA%D0%BE%D1%80%D0%BC'),'/p/abc/%D0%BA%D0%BE%D1%80%D0%BC');
 for(const raw of ['/', '/?ref=salon-one','/purchase-guide.html?ref=salon-one','/point/salon-one','/api/orders','/api/max/webhook','/pay.html?order=1','/return','/gift/secret',qr+'?payment_return=1',qr+'?token=abc',old+'&ref=another',qr+'?utm_source=x&utm_source=y','/p/a/%2e%2e','/p/a/%2f','/p/a/%ZZ','//evil.test/p/a/b','/p/a/b#fragment'])assert.equal(classify('GET',raw),null,raw);
 for(const method of ['POST','PUT','PATCH','DELETE','OPTIONS'])assert.equal(classify(method,qr),null);
});
test('confirmed reserve redirects both printed formats and preserves point and product',async()=>{
 for(const raw of [qr,old,old+'&utm_campaign=qr']){
  const out=await decide(request(raw),mock(302,PAY+qr));
  assert.equal(out.status,302);assert.equal(out.headers.Location,PAY+qr);assert.match(out.headers['Cache-Control'],/no-store/);
 }
});
test('main is proxied internally once, never redirected back to its own public domain',async()=>{
 assert.equal((await decide(request(),mock(302,MAIN+qr))).headers['X-Accel-Redirect'],'/_hm_primary_qr');
 const out=await decide(request(qr,'after-failure'),mock(302,MAIN+qr));
 assert.equal(out.status,503);assert.ok(!out.headers.Location&&!out.headers['X-Accel-Redirect']);
 assert.match(out.body,/Не платите повторно/);
});
test('confirmed reserve after primary failure redirects; unknown and hold do not guess',async()=>{
 assert.equal((await decide(request(qr,'after-failure'),mock(302,PAY+qr))).headers.Location,PAY+qr);
 for(const fetchImpl of [mock(503),mock(302,'https://evil.test'+qr),mock(302,PAY+'/p/other/beef'),async()=>{throw Error('offline');}]){
  const out=await decide(request(qr,'after-failure'),fetchImpl);
  assert.equal(out.status,503);assert.ok(!out.headers.Location);assert.ok(!out.body.includes('evil.test'));
 }
 assert.equal((await decide(request(),mock(503))).status,503);
});
test('non-QR and write requests cannot reach the reserve controller',async()=>{
 const never=()=>{throw Error('must not fetch')};
 for(const [method,raw] of [['POST',qr],['POST','/api/payments'],['GET','/api/live'],['GET',qr+'?payment_return=1']]){
  const out=await decide(request(raw,'decide',method),never);
  assert.equal(out.headers['X-Accel-Redirect'],'/_hm_primary');
 }
});
test('sidecar HTTP response does not return body to HEAD and requires explicit local routing headers',async t=>{
 const server=makeServer({fetchImpl:mock(302,PAY+qr)});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>server.close());
 const u='http://127.0.0.1:'+server.address().port+qr;
 assert.equal((await fetch(u,{redirect:'manual'})).status,400);
 const r=await fetch(u,{method:'HEAD',redirect:'manual',headers:{'X-HM-Original-Method':'HEAD','X-HM-Original-Uri':qr,'X-HM-Phase':'decide'}});
 assert.equal(r.status,302);assert.equal(r.headers.get('location'),PAY+qr);assert.equal(await r.text(),'');
});
test('candidate nginx does not replay writes or route ordinary APIs through sidecar',()=>{
 const conf=fs.readFileSync(path.join(__dirname,'nginx.conf'),'utf8'),inc=fs.readFileSync(path.join(__dirname,'primary.inc'),'utf8');
 assert.match(conf,/map "\$request_method:\$request_uri"/);assert.match(conf,/~\^\(GET\|HEAD\):\/p\//);
 assert.equal((conf.match(/proxy_intercept_errors on/g)||[]).length,1);
 assert.match(conf,/location = \/_hm_primary_qr[\s\S]*?internal;[\s\S]*?error_page 502 503 504 = @hm_qr_after/);
 assert.match(inc,/proxy_next_upstream off;/);assert.match(inc,/proxy_pass https:\/\/hm_primary\$request_uri;/);
 assert.match(inc,/proxy_ssl_verify on;/);
});
