'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {preview,MAIN_HOST,AMVERA_HOST,EXT}=require('./miniapp-vpn-preview.cjs');
test('VPN connectivity preview has exactly four fixed GET routes and no application API access',()=>{
 const s=preview();
 assert.deepEqual(Object.keys(s.paths).sort(),['/','/check/amvera','/check/gateway','/check/main']);
 for(const [path,route] of Object.entries(s.paths)){
  assert.deepEqual(Object.keys(route),['get'],path);
  assert.ok(!/[{}]/.test(path));
  const integration=route.get[EXT];
  assert.ok(['http','dummy'].includes(integration.type));
  if(integration.type==='http'){
   const u=new URL(integration.url);
   assert.equal(u.protocol,'https:');
   assert.ok([MAIN_HOST,AMVERA_HOST].includes(u.host));
   assert.equal(u.pathname,'/api/live');
   assert.equal(u.search,'');assert.equal(u.hash,'');
   assert.equal(integration.method,'GET');
   assert.deepEqual(Object.keys(integration.headers).sort(),['Accept','Cache-Control','Host']);
   assert.deepEqual(integration.query,{});
   assert.equal(integration.headers.Host,u.host);
   assert.equal(integration.timeouts.connect,2);assert.equal(integration.timeouts.read,6);
  }else{
   assert.equal(integration.http_headers['Cache-Control'],'no-store');
   assert.equal(integration.http_headers['Referrer-Policy'],'no-referrer');
   assert.match(integration.http_headers['Content-Security-Policy'],/default-src 'none'/);
  }
 }
 assert.equal(s.paths['/check/gateway'].get[EXT].content['*'],'HM-GATEWAY-OK');
 const html=s.paths['/'].get[EXT].content['*'];
 assert.doesNotMatch(html,/<script|<form|<input|localStorage|initData/i);
 assert.ok(html.includes('https://'+AMVERA_HOST+'/api/live'));
 assert.ok(html.includes('https://'+MAIN_HOST+'/api/live'));
});
test('preview is deterministic and contains no broad proxy, auth, payment or cloud credentials',()=>{
 const a=JSON.stringify(preview());
 assert.equal(a,JSON.stringify(preview()));
 assert.doesNotMatch(a,/api\/miniapp\/auth|api\/backup|api\/orders|api\/payment|serviceAccountId|Authorization|Cookie|x-yc-apigateway-any-method/i);
});
