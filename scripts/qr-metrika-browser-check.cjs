'use strict';
const {chromium,webkit,devices}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'../public/qr-metrika.js'),'utf8');
const {ORIGIN,PIXEL}=require('../public/qr-metrika.js');
const qr='/p/test/product';
async function run(browserType,device){
  const browser=await browserType.launch({headless:true});
  const context=await browser.newContext({...devices[device],serviceWorkers:'block'});
  let pixels=0,unexpected=[];
  try{
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.href===PIXEL){pixels++;assert.equal(route.request().headers().referer,ORIGIN+'/');return route.fulfill({status:200,contentType:'image/gif',body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64')});}
      if(url.origin===ORIGIN&&url.pathname===qr)return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><input value="SYNTHETIC_PRIVATE"><div data-hm-qr-metrika-consent hidden></div><script src="/qr-metrika.js"></script><script>HvostQrMetrika.verified()</script>'});
      if(url.origin===ORIGIN&&url.pathname==='/qr-metrika.js')return route.fulfill({contentType:'application/javascript',body:src});
      if(url.origin===ORIGIN&&url.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
      unexpected.push(url.href);return route.abort();
    });
    const page=await context.newPage();await page.goto(ORIGIN+qr);
    const button=page.getByRole('button',{name:'Разрешить',exact:true});await button.waitFor();
    assert.equal(pixels,0);
    const request=page.waitForRequest(PIXEL);await button.click();await request;
    await page.evaluate(()=>HvostQrMetrika.verified());assert.equal(pixels,1);
    await page.getByRole('button',{name:'Отключить',exact:true}).click();
    await page.reload();await button.waitFor();assert.equal(pixels,1);
    await page.goto(ORIGIN+qr+'?order=SYNTHETIC_PRIVATE');
    assert.equal(await page.locator('[data-hm-qr-metrika-consent]').isVisible(),false);
    assert.equal(pixels,1);assert.deepEqual(unexpected,[]);
    console.log(device+' / '+browserType.name()+': direct optional QR image, no private paths, no local tracking');
  }finally{await context.close();await browser.close();}
}
(async()=>{await run(chromium,'Pixel 7');await run(webkit,'iPhone 13');})().catch(e=>{console.error(e);process.exitCode=1;});
