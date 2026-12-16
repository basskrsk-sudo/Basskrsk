'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {resolve,select,run,MAIN,PAY,GATEWAY}=require('../deploya/qr-gateway/router.js');
const base='https://hvostmarket-qr.deploya.online';
const paths=['/','/?utm_source=qr','/?ref=TEST&product=TEST','/?product=TEST&ref=TEST&utm_campaign=qr','/p/TEST/TEST','/p/TEST/TEST/','/p/P_1/a-b.2~','/p/TEST/TEST?utm_source=qr'];
for(const p of paths)test('valid '+p,()=>{
 const r=resolve(base+p);a.equal(r.kind,'qr');
 a.equal(r.path,p==='/p/P_1/a-b.2~'?p:paths.indexOf(p)<2?'/':'/p/TEST/TEST');
});
for(const p of ['/?ref=TEST&product=TEST&secret=abc','/p/TEST/TEST?unknown=1','/?ref=TEST','/?payment_return=ORDER','/p/TEST/TEST?payment_return=ORDER','/miniapp.html?payment_return=ORDER','/?ref=TEST&product=TEST&payment_return=ORDER','/api/sample-qr/scan?point=TEST','/gift/ABCDEFGHIJKLMNOPQRSTUVWXYZ','/admin.html','/point/TEST','/p.html','/#profile','/login.html#auth','//evil.example/x?next=https://evil.example','/p/TEST/TEST?next=https://evil.example']){
 test('primary-only '+p,()=>{const r=resolve(base+p);a.equal(r.kind,'main');a.equal(r.url,MAIN+p);a.equal(new URL(r.url).origin,MAIN);});
}
for(const p of ['/?ref=TEST&ref=OTHER&product=TEST','/?ref=TEST&product=TEST&product=OTHER','/?ref=bad%2Fpoint&product=TEST','/?ref=TEST&product=','/?ref=TEST&product=%252F','/p/TEST/a%2Fb','/p/TEST/a%5Cb','/p/TEST/a%20b','/p/TEST/%ZZ','/p/TEST/a/b','/p/TEST/','/p/TEST/%00','/?utm_source=%00','/p/TEST/TEST?utm_source='+'a'.repeat(513)]){
 test('invalid '+p.slice(0,100),()=>a.equal(resolve(base+p).kind,'invalid'));
}
const response=(data,ok=true)=>({ok,headers:{get:()=> 'application/json; charset=utf-8'},json:async()=>data});
test('fresh gateway result avoids a second health request',async()=>{
 for(const target of ['main','reserve','hold']){
  let calls=0;a.equal(await select(async(u,o)=>{calls++;a.equal(u,GATEWAY+'/q/status');a.equal(o.credentials,'omit');a.equal(o.redirect,'error');return response({ok:true,target});}),target);a.equal(calls,1);
 }
});
test('authoritative hold does not override pause even when main is healthy',async()=>{
 let calls=0;a.equal(await select(async()=>{calls++;return response({ok:false,target:'hold'},false);}), 'hold');a.equal(calls,1);
});
test('Yandex unreachable: independently verify main, never guess reserve',async()=>{
 for(const healthy of [true,false]){
  const calls=[];const target=await select(async u=>{calls.push(u);if(u.startsWith(GATEWAY))throw Error('offline');return response({status:healthy?'ok':'degraded',code:healthy?'ok':'timeout'});});
  a.equal(target,healthy?'main':'hold');a.deepEqual(calls,[GATEWAY+'/q/status',MAIN+'/api/checkout-health']);
 }
});
test('invalid status cannot redirect to a third party',async()=>{
 a.equal(await select(async u=>u.startsWith(GATEWAY)?response({ok:true,target:'https://evil.example'}):response({status:'unknown',code:'unknown'})), 'hold');
});
function browser(path,fetchImpl){
 const nodes=Object.fromEntries(['status','continue','main-link','reserve-link'].map(k=>[k,{hidden:true}]));
 let target=null;return {nodes,target:()=>target,win:{fetch:fetchImpl,location:{href:base+path,replace:u=>{target=u;}},document:{getElementById:k=>nodes[k]}}};
}
test('successful fallback preserves real product and point',async()=>{
 const b=browser('/p/sir-barsik/legkoe-melkoe',async u=>{if(u.startsWith(GATEWAY))throw Error('offline');return response({status:'ok',code:'ok'});});
 await run(b.win);a.equal(b.target(),MAIN+'/p/sir-barsik/legkoe-melkoe');a.equal(b.nodes.continue.href,b.target());
});
test('no verified route means no automatic navigation; both direct links retain product',async()=>{
 const b=browser('/p/TEST/TEST',async()=>{throw Error('offline');});await run(b.win);a.equal(b.target(),null);
 a.equal(b.nodes['main-link'].href,MAIN+'/p/TEST/TEST');a.equal(b.nodes['reserve-link'].href,PAY+'/p/TEST/TEST');
 a.equal(b.nodes['main-link'].hidden,false);a.equal(b.nodes['reserve-link'].hidden,false);a.match(b.nodes.status.textContent,/Не повторяйте/);
});
test('payment return never queries routing health or reserve',async()=>{
 const b=browser('/?payment_return=TEST',async()=>a.fail('fetch'));await run(b.win);a.equal(b.target(),MAIN+'/?payment_return=TEST');
});

test('unknown controller status delegates exact QR to server',async()=>{
 const b=browser('/?ref=TEST&product=TEST',async u=>{a.equal(u,GATEWAY+'/q/status');return response({ok:false},false);});await run(b.win);a.equal(b.target(),GATEWAY+'/q/p/TEST/TEST');
});
