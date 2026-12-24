'use strict';
// A synthetic hostile SDK is allowed only in the opaque, empty frame.
// All HTTP requests intercepted, including the provider. No real collection.
const {chromium,webkit,devices}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const src=name=>fs.readFileSync(path.join(__dirname,'..','public',name),'utf8');
const origin='https://xn--80adktilqfjfx.xn--p1ai';
const framePath='/analytics-metrika-frame.html';
const sdk='https://mc.yandex.ru/metrika/tag.js';
const syntheticSDK=String.raw`
 window.synthetic={calls:[],parentRead:false,storageRead:false,privateDom:false};
 try{window.synthetic.parentRead=!!parent.document.getElementById('secret');}catch{}
 try{window.synthetic.storageRead=!!localStorage.getItem('private');}catch{}
 window.synthetic.privateDom=!!document.getElementById('secret');
 window.ym=function(id,command,...args){
   window.synthetic.calls.push([id,command,...args]);
   if(command==='init')document.dispatchEvent(new Event('yacounter'+id+'inited'));
 };
 // These requests must be blocked by the frame's CSP; not merely intercepted.
 fetch('https://xn--80adktilqfjfx.xn--p1ai/api/secret-fixture').catch(()=>{});
 const image=new Image();image.src='https://unrelated.invalid/secret';
`;
function fixture(mode){
 return '<!doctype html><meta charset="utf-8"><input id="secret" value="SYNTHETIC_PRIVATE"><div data-hm-analytics-consent></div>'+
  '<script>localStorage.setItem("private","SYNTHETIC_PRIVATE");window.HvostAnalyticsSettings={mode:'+JSON.stringify(mode)+',counterId:"12345678",firstCutoverUtc:""}</script>'+
  '<script src="/analytics-metrika.js"></script>';
}
async function run(browserType,device){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 let provider=0,unexpected=[];
 try{
  await context.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.href===sdk){provider++;return route.fulfill({contentType:'application/javascript',body:syntheticSDK});}
   if(url.origin!==origin){unexpected.push(url.origin);return route.abort();}
   if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:fixture('shadow')});
   if(url.pathname==='/analytics-metrika.js'||url.pathname==='/analytics-metrika-frame.js')
     return route.fulfill({contentType:'application/javascript',body:src(url.pathname.slice(1))});
   if(url.pathname===framePath)return route.fulfill({contentType:'text/html',
     headers:{'Content-Security-Policy':"sandbox allow-scripts; frame-ancestors "+origin,'Referrer-Policy':'no-referrer'},
     body:src(framePath.slice(1))});
   if(url.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
   unexpected.push(url.pathname);return route.abort();
  });
  const page=await context.newPage();page.setDefaultTimeout(10000);
  await page.goto(origin+'/');
  await page.getByText('Разрешить аналитику',{exact:true}).waitFor();
  assert.equal(provider,0);
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(await page.evaluate(()=>typeof window.ym),'undefined');
  await page.getByText('Разрешить аналитику',{exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('iframe')?.getAttribute('sandbox')==='allow-scripts');
  const frame=page.frames().find(f=>f.url()===origin+framePath)||await new Promise(resolve=>{
    page.on('framenavigated',f=>{if(f.url()===origin+framePath)resolve(f);});
  });
  await frame.waitForFunction(()=>window.synthetic?.calls.some(x=>x[1]==='hit'));
  assert.equal(provider,1);
  assert.equal(await page.evaluate(()=>typeof window.ym),'undefined');
  const privateValue=await frame.evaluate(()=>({origin:self.origin, ...window.synthetic}));
  assert.equal(privateValue.origin,'null');assert.equal(privateValue.parentRead,false);
  assert.equal(privateValue.storageRead,false);assert.equal(privateValue.privateDom,false);
  await page.evaluate(()=>window.HvostMetrika.track('product_opened',{product_id:12,phone:'SYNTHETIC_PRIVATE',order_code:'SYNTHETIC_PRIVATE'}));
  await frame.waitForFunction(()=>window.synthetic.calls.some(x=>x[1]==='reachGoal'));
  const calls=await frame.evaluate(()=>window.synthetic.calls);
  assert.deepEqual(calls.find(x=>x[1]==='reachGoal'),[12345678,'reachGoal','product_opened',{scenario:'catalog',product_id:12}]);
  assert.doesNotMatch(JSON.stringify(calls),/SYNTHETIC_PRIVATE/);
  await page.getByText('Отключить',{exact:true}).click();
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(await page.evaluate(()=>window.HvostMetrika.track('product_opened',{product_id:13})),false);
  // Neither provider nor private same-origin endpoint can be called after
  // withdrawal. The real provider has never been contacted.
  assert.equal(provider,1);assert.deepEqual(unexpected,[]);
  console.log(device+' / '+browserType.name()+': opaque analytics, no parent access, consent and withdrawal OK');
 }finally{await context.close();await browser.close();}
}
// Production SDK stays off. The separate MP consent switch is tested in
// real browser engines without any provider requests or payment actions.
async function qrConsent(browserType,device){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 let unexpected=[];
 const qr='/p/test/item';
 try{
  await context.route('**/*',async route=>{
   const u=new URL(route.request().url());
   if(u.origin===origin&&u.pathname===qr)return route.fulfill({contentType:'text/html',body:
    '<!doctype html><meta charset="utf-8"><div data-hm-qr-mp-consent hidden></div>'+
    '<script>window.HvostAnalyticsSettings={mode:"off",firstCutoverUtc:"",mpQrShadow:true}</script>'+
    '<script src="/qr-mp-consent.js"></script>'});
   if(u.origin===origin&&u.pathname==='/qr-mp-consent.js')return route.fulfill({contentType:'application/javascript',body:src('qr-mp-consent.js')});
   if(u.origin===origin&&u.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
   unexpected.push(u.pathname);return route.abort();
  });
  const page=await context.newPage();page.setDefaultTimeout(10000);
  await page.goto(origin+qr);
  const box=page.locator('[data-hm-qr-mp-consent]');
  await page.evaluate(()=>HvostQrMpConsent.render(false));
  assert.equal(await box.isVisible(),false);
  assert.equal(await page.evaluate(()=>HvostQrMpConsent.set(true)),false);
  await page.evaluate(()=>HvostQrMpConsent.render(true));
  assert.equal(await box.isVisible(),true);
  assert.equal(await page.evaluate(()=>HvostQrMpConsent.allowed()),false);
  await box.getByRole('button',{name:'Разрешить',exact:true}).click();
  assert.equal(await page.evaluate(()=>HvostQrMpConsent.allowed()),true);
  await page.reload();
  await page.evaluate(()=>HvostQrMpConsent.render(false));
  assert.equal(await page.evaluate(()=>HvostQrMpConsent.allowed()),false);
  assert.equal(await box.isVisible(),true,'saved permission can be revoked while pilot is inactive');
  await box.getByRole('button',{name:'Отключить',exact:true}).click();
  assert.equal(await box.isVisible(),false);
  await page.evaluate(()=>HvostQrMpConsent.render(true));
  assert.equal(await page.evaluate(()=>HvostQrMpConsent.allowed()),false);
  assert.deepEqual(unexpected,[]);
  console.log(device+' / '+browserType.name()+': QR Measurement Protocol permission, disabled gate and withdrawal OK');
 }finally{await context.close();await browser.close();}
}
(async()=>{
 for(const [browser,device] of [[chromium,'Pixel 7'],[webkit,'iPhone 13']]){
  await run(browser,device);await qrConsent(browser,device);
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
