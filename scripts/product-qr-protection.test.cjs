'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../public/config.js'),'utf8');
function load(value){
 const ctx={window:{},AbortSignal,fetch:async()=>({ok:true,json:async()=>({independent:value})})};
 vm.runInNewContext(source,ctx);return ctx.window.TAIGA_QR;
}
test('new product QR never falls back to the Amvera root',async()=>{
 const disabled=load(false);
 assert.throws(()=>disabled.product('salon','beef'),/недоступен/);
 await disabled.load();assert.equal(disabled.isLoaded(),true);assert.equal(disabled.isIndependent(),false);
 assert.throws(()=>disabled.product('salon','beef'),/не активирован/);
 const enabled=load(true);await enabled.load();
 assert.equal(enabled.isIndependent(),true);
 assert.equal(enabled.product('salon','говядина'),'https://qr.хвостмаркет.рф/q/p/salon/'+encodeURIComponent('говядина'));
});
test('label generators stop unsafe products while preserving non-purchase QR modes',()=>{
 const admin=fs.readFileSync(path.join(__dirname,'../public/admin-qr.js'),'utf8');
 const manager=fs.readFileSync(path.join(__dirname,'../public/taiga-manager.html'),'utf8');
 assert.match(admin,/productFilter !== '__sample__'[\s\S]{0,80}!window\.TAIGA_QR\.isIndependent\(\)/);
 assert.match(manager,/!standMode && !sampleMode[\s\S]{0,80}!window\.TAIGA_QR\.isIndependent\(\)/);
});
