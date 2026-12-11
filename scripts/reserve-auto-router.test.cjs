'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const {createHandler,timerEvent,oldSampleKeys,publicStatus,chosen,PAYLOAD}=require('./reserve-auto-router.cjs');
const {qrPath,MAIN,PAY}=require('./reserve-manual-router.cjs');
const {MINUTE,MAX_AGE}=require('./reserve-failover-control.cjs');
const fs=require('node:fs'),vm=require('node:vm');
const t=1800000000000,trigger='abcdefghijklmnopqrst';
const event=(at=t,id=trigger)=>({messages:[{event_metadata:{event_type:'yandex.cloud.events.serverless.triggers.TimerMessage',folder_id:'b1ga2ubagm7oghmjb5i1',created_at:new Date(at).toISOString()},details:{trigger_id:id,payload:PAYLOAD}}]});
test('timer validates exact IAM trigger, freshness, payload and rejects HTTP envelope',()=>{
 a.equal(timerEvent(event(),{trigger},t),t);
 a.throws(()=>timerEvent(event(t,'zzzzzzzzzzzzzzzzzzzz'),{trigger},t));
 a.throws(()=>timerEvent(event(t-76000),{trigger},t));
 a.throws(()=>timerEvent({...event(),httpMethod:'POST'},{trigger},t));
 const e=event();e.messages[0].details.payload='other';a.throws(()=>timerEvent(e,{trigger},t));
});
test('retention cannot delete any non-sample or recent key',()=>{
 const p='control:reserve:v1:sample:';
 a.deepEqual(oldSampleKeys([{k:p+'000000000001'}],2),[p+'000000000001']);
 for(const k of [p+'000000000002','control:reserve:v1:mode:000000000001','order:1','test:control:reserve:sample:000000000001'])a.throws(()=>oldSampleKeys([{k}],2));
});
test('public decision is no-store, exact CORS, fresh only and no state disclosure',()=>{
 const e={headers:{Origin:'https://hvostmarket-qr.deploya.online'}};
 const s=publicStatus({telemetryFresh:true,target:'reserve',revision:7},e);
 a.equal(s.statusCode,200);a.deepEqual(JSON.parse(s.body),{ok:true,target:'reserve'});
 a.equal(s.headers['Access-Control-Allow-Origin'],e.headers.Origin);a.match(s.headers['Cache-Control'],/no-store/);
 a.equal(publicStatus({telemetryFresh:false,target:'reserve'},e).statusCode,503);
 a.equal(publicStatus({telemetryFresh:true,target:'main'},{headers:{origin:'https://evil.example'}}).headers['Access-Control-Allow-Origin'],undefined);
});
test('redirect retains exact encoded point and item, hold never redirects',()=>{
 const checked=qrPath({httpMethod:'GET',path:'/q/p/sir-barsik/legkoe-melkoe',queryStringParameters:{}});
 a.equal(chosen(checked,'main').headers.Location,MAIN+'/p/sir-barsik/legkoe-melkoe');
 a.equal(chosen(checked,'reserve').headers.Location,PAY+'/p/sir-barsik/legkoe-melkoe');
 a.equal(chosen(checked,'hold').statusCode,503);
 a.equal(chosen(checked,'hold').headers.Location,undefined);
});
test('candidate refuses all invocations without explicit deployment configuration',async()=>{
 const h=createHandler({env:{},open:async()=>a.fail('no cloud access')});
 a.equal((await h(event())).statusCode,503);
});
async function qrConfig(data){
 const context={window:{},AbortSignal,fetch:async(url,opts)=>{a.equal(url,'/api/product-qr-route');a.equal(opts.cache,'no-store');return {ok:true,json:async()=>data};}};
 vm.runInNewContext(fs.readFileSync('public/config.js','utf8'),context);
 return context.window.TAIGA_QR;
}
test('both QR cabinets share one fixed route, switch only on explicit boolean, never use arbitrary origin',async()=>{
 const qr=await qrConfig({independent:true,base:'https://evil.example'});
 a.throws(()=>qr.product('P1','abc'));await qr.load();
 a.equal(qr.product('sir-barsik','корм'),'https://qr.хвостмаркет.рф/q/p/sir-barsik/%D0%BA%D0%BE%D1%80%D0%BC');
 const direct=await qrConfig({independent:false});await direct.load();
 a.equal(direct.product('P1','abc'),'https://хвостмаркет.рф/p/P1/abc');
 const invalid=await qrConfig({independent:'true'});await a.rejects(invalid.load());a.equal(invalid.isLoaded(),false);
 for(const f of ['public/admin-qr.js','public/taiga-manager.html']){
   const s=fs.readFileSync(f,'utf8');
   a.match(s,/await window\.TAIGA_QR\.load\(\)/);a.match(s,/window\.TAIGA_QR\.product\(pointId, productId\)/);
   a.match(s,/QR_SITE_URL \+ '\/api\/sample-qr\/scan\?point='/);
 }
 a.match(fs.readFileSync('public/taiga-manager.html','utf8'),/QR_SITE_URL \+ '\/purchase-guide\.html\?ref='/);
 a.match(fs.readFileSync('server/server.js','utf8'),/process\.env\.HVOSTMARKET_INDEPENDENT_PRODUCT_QR === '1'/);
});
