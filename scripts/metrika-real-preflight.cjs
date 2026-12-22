'use strict';
// Deliberate one-off transport check against the owner's public counter.
// No live store requests, customer records, accounts, credentials or payment.
// The entire shop document and its first-party assets are synthetic fixtures;
// only mc.yandex.ru receives actual HTTPS requests, after explicit test consent.
const {chromium,webkit,devices}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const settings=require('../public/analytics-settings.js');
const {ORIGIN,FRAME}=require('../public/analytics-metrika.js');
const src=name=>fs.readFileSync(path.join(__dirname,'..','public',name),'utf8');
const mc='https://mc.yandex.ru';
const marker='HM_PREFLIGHT_SYNTHETIC_PRIVATE_7F2B51';
const markerB64=Buffer.from(marker).toString('base64');
const id=settings.counterId;
assert.equal(id,'115279045');
assert.equal(settings.mode,'shadow');
assert.equal(settings.firstCutoverUtc,'');
const goalName='product_opened';
function decoded(value){
 let s=String(value||'');
 for(let i=0;i<3;i++){try{const next=decodeURIComponent(s);if(next===s)break;s=next;}catch{break;}}
 return s;
}
function privateMarkerPresent(value){
 const s=decoded(value);
 return s.includes(marker)||s.includes(markerB64);
}
function payload(request){
 return decoded(request.url())+'\n'+decoded(request.postData()||'');
}
function watch(request){
 const u=new URL(request.url());
 return u.origin===mc&&new RegExp('^/watch/'+id+'(?:/|$)').test(u.pathname);
}
function fixture(){
 return '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">'+
 '<input id="private-field" value="'+marker+'"><div data-hm-analytics-consent></div>'+
 '<script>localStorage.setItem("private-fixture","'+marker+'");window.HvostAnalyticsSettings='+JSON.stringify(settings)+'</script>'+
 '<script src="/analytics-metrika.js"></script>';
}
async function run(browserType,device){
 const browser=await browserType.launch({headless:true});
 const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
 let providerRequests=0,sdk200=0,watch200=0,goal200=0,failedRequests=0,cspErrors=0,blockedOther=0,blockedFirstParty=0,leak=false;
 let sentGoal=false;
 const summary=()=>({device,engine:browserType.name(),providerRequests,sdk200,watch200,goal200,
  failedRequests,cspErrors,blockedOther,blockedFirstParty,privateMarkerDetected:leak});
 try{
  // Disallow actual store and any unreviewed host. Requests to Yandex are
  // inspected BEFORE transmission; no raw request URLs/headers/bodies logged.
  await context.route('**/*',async route=>{
   const request=route.request(),u=new URL(request.url());
   if(u.origin===mc){
    if(privateMarkerPresent(payload(request))||privateMarkerPresent(JSON.stringify(request.headers()))){
     leak=true;return route.abort();
    }
    if(!['GET','POST','OPTIONS'].includes(request.method())){blockedOther++;return route.abort();}
    providerRequests++;
    // Use real HTTPS without following redirects outside the allowlist.
    try{
     const response=await route.fetch({maxRedirects:0,timeout:8000});
     const status=response.status();
     if(status>=300&&status<400){failedRequests++;return route.abort();}
     if(status>=200&&status<300){
      if(u.pathname==='/metrika/tag.js'&&request.method()==='GET')sdk200++;
      if(watch(request)&&request.method()!=='OPTIONS'){
       watch200++;
       if(sentGoal&&payload(request).includes(goalName))goal200++;
      }
     }
     return route.fulfill({response});
    }catch{failedRequests++;try{await route.abort();}catch{}return;}
   }
   if(u.origin!==ORIGIN){blockedOther++;return route.abort();}
   if(u.pathname==='/'&&!u.search&&request.isNavigationRequest()&&!request.frame().parentFrame())
    return route.fulfill({contentType:'text/html',body:fixture()});
   if(['/analytics-metrika.js','/analytics-metrika-frame.js'].includes(u.pathname)&&!u.search)
    return route.fulfill({contentType:'application/javascript',body:src(u.pathname.slice(1))});
   if(u.pathname===FRAME&&!u.search&&request.isNavigationRequest()&&request.frame().parentFrame())
    return route.fulfill({contentType:'text/html',headers:{
     'Content-Security-Policy':'sandbox allow-scripts; frame-ancestors '+ORIGIN,'Referrer-Policy':'no-referrer',
     'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'
    },body:src(FRAME.slice(1))});
   if(u.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
   blockedFirstParty++;return route.abort();
  });
  const page=await context.newPage();page.setDefaultTimeout(15000);
  page.on('console',message=>{if(/content.security.policy|violates.*directive/i.test(message.text()))cspErrors++;});
  await page.goto(ORIGIN+'/');
  await page.getByText('Разрешить аналитику',{exact:true}).waitFor();
  assert.equal(providerRequests,0,'no provider request before consent');
  assert.equal(await page.locator('iframe').count(),0);
  await page.getByText('Разрешить аналитику',{exact:true}).click();
  assert.equal(await page.locator('iframe').getAttribute('sandbox'),'allow-scripts');
  sentGoal=true;
  const accepted=await page.evaluate(m=>window.HvostMetrika.track('product_opened',{
    phone:m,order_code:m,customer_name:m,token:m
  }),marker);
  assert.equal(accepted,true,'synthetic goal must enter the bounded bridge');
  // A true goal transport is required; tag.js download alone is insufficient.
  // This is not a report/goal-registration check and does not prove complete
  // visitor coverage. A test visit may appear in the counter's statistics.
  const end=Date.now()+15000;
  while(Date.now()<end&&!leak&&!(sdk200>0&&watch200>=1&&goal200>0)){
   await new Promise(resolve=>setTimeout(resolve,200));
  }
  assert.equal(await page.evaluate(()=>typeof window.ym),'undefined','SDK must stay out of parent');
  assert.equal(leak,false,'synthetic private marker blocked');
  assert.equal(blockedFirstParty,0,'provider attempted to access store resources');
  assert.ok(sdk200>0,'real SDK download not verified');
  assert.ok(watch200>=1,'real measurement transport not verified');
  assert.ok(goal200>0,'real named goal transport not verified');
  assert.equal(await page.locator('iframe').count(),1,'bridge must not have timed out');
  const opaque=await page.frames().find(f=>f.url()===ORIGIN+FRAME)?.evaluate(()=>self.origin);
  assert.equal(opaque,'null','sandbox must remain opaque');
  await page.getByText('Отключить',{exact:true}).click();
  assert.equal(await page.locator('iframe').count(),0);
  assert.equal(await page.evaluate(()=>window.HvostMetrika.track('product_opened',{})),false);
  console.log('METRIKA_REAL_PREFLIGHT_OK '+JSON.stringify(summary()));
 }catch(error){
  console.log('METRIKA_REAL_PREFLIGHT_FAILED '+JSON.stringify(summary()));
  // No raw provider error, request data, browser console or trace.
  throw new Error('Isolated real SDK transport did not pass: '+(error.code==='ERR_ASSERTION'?error.message.split('\n')[0]:'browser/network failure'));
 }finally{await context.close();await browser.close();}
}
(async()=>{
 // Two controlled, non-customer test visits; no retry or schedule.
 await run(chromium,'Pixel 7');
 await run(webkit,'iPhone 13');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
