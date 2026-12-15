'use strict';
// A real browser POST to the real form/handler on a loopback HTTP server.
// No external requests or payments. The only provider is a synthetic stub.
const assert=require('node:assert/strict');
const http=require('node:http');
const {chromium}=require('playwright-core');
const {createHandler,makeSnapshot}=require('./build-emergency-payment.cjs');

async function main(){
 const cat=makeSnapshot([{id:'salon',name:'Test salon',active:1}],[{id:1,slug:'lung',name:'Treat',variants:[{id:10,weight:'50g',price:250,active:1}]}],new Date().toISOString());
 const calls=[],requests=[],posts=[],contacts=[];
 let origin,browser;
 const handler=createHandler(async()=>({attempt:async(_code,_data,request,contact)=>{requests.push(request);contacts.push(contact);return {recorded:true};}}),{
   loadConfig:()=>({origin,key:'a'.repeat(64),enabled:true,test:true,manualReceiptEmail:'merchant@example.com',contactPhoneRequired:true,qrScannerEnabled:true}),
   loadCatalog:async()=>cat,requireDurableAttempt:true,
   callProvider:async(c,path,payload,key)=>{
     assert.equal(c.origin,origin);assert.equal(path,'/payments');
     calls.push({payload,key});
     return {id:'synthetic-payment-123456',test:true,metadata:payload.metadata,amount:payload.amount,status:'pending',paid:false,confirmation:{confirmation_url:'https://yookassa.ru/checkout/example'}};
   }
 });
 const server=http.createServer(async(req,res)=>{
   try{
     const u=new URL(req.url,origin),chunks=[];
     if(u.pathname==='/synthetic-handoff'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<p>Local synthetic payment handoff</p>');return;}
     for await(const chunk of req)chunks.push(chunk);
     if(req.method==='POST')posts.push({origin:req.headers.origin,site:req.headers['sec-fetch-site']});
     const result=await handler({httpMethod:req.method,path:u.pathname,headers:req.headers,queryStringParameters:Object.fromEntries(u.searchParams),body:Buffer.concat(chunks).toString('utf8')},{});
     const headers={...result.headers};
     // Validate the redirect but keep the test browser entirely on loopback.
     if(req.method==='POST'&&result.statusCode===303){assert.equal(headers.Location,'https://yookassa.ru/checkout/example');headers.Location='/synthetic-handoff';}
     // The old policy is exercised only against the synthetic handler.
     if(u.searchParams.get('old_policy')==='1'&&req.method==='GET')headers['Referrer-Policy']='no-referrer';
     res.writeHead(result.statusCode,headers);res.end(result.body||'');
   }catch{res.writeHead(500);res.end('synthetic handler failed');}
 });
 try{
   await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
   origin='http://127.0.0.1:'+server.address().port;
   assert.ok(process.env.CHROME_BIN,'Chrome executable is required');
   browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
   const page=await browser.newPage();
   await page.route('**/*',route=>{
     const url=route.request().url();
     if(url.startsWith(origin+'/'))return route.continue();
     return route.abort();
   });
   for(const [suffix,checked] of [['',false],['',true],['?old_policy=1',false]]){
     const result=await page.goto(origin+'/'+suffix);
     assert.equal(result.status(),200);
     assert.equal(result.headers()['referrer-policy'],suffix?'no-referrer':'strict-origin');
     await page.locator('select[name="point"]').selectOption('salon');
     await page.locator('select[name="advisor"]').selectOption('self');
     await page.locator('select[name="item"]').first().selectOption('10');
     const phone=page.locator('#contact-phone');
     assert.equal(await phone.getAttribute('required'),'');
     assert.equal(await phone.evaluate(el=>el.checkValidity()),false);
     await phone.fill('+7 900 000-00-00');
     const email=page.locator('#receipt-email');
     const submit=page.getByRole('button',{name:'Перейти к оплате через ЮKassa',exact:true});
     const checkbox=page.locator('#receipt-by-email');
     const positions=await Promise.all([phone,submit,checkbox].map(el=>el.boundingBox()));
     assert.ok(positions.every(Boolean)&&positions[0].y<positions[1].y&&positions[1].y+positions[1].height<=positions[2].y);
     assert.equal(await checkbox.evaluate(el=>el.form?.id),'reserve-checkout-form');
     assert.equal(await email.evaluate(el=>el.form?.id),'reserve-checkout-form');
     assert.equal(await email.isVisible(),false);
     if(checked){await page.locator('#receipt-by-email').check();await email.fill('buyer@example.com');}
     const response=page.waitForResponse(r=>r.url()===origin+'/pay'&&r.request().method()==='POST');
     await submit.click();
     const post=await response;
     assert.equal(post.status(),303,'Native POST must reach synthetic payment handoff');
     await page.waitForURL(origin+'/synthetic-handoff');
     assert.equal(calls.at(-1).payload.receipt.customer.email,'merchant@example.com');
     assert.equal(requests.at(-1)?.email,checked?'buyer@example.com':undefined);
     assert.equal(contacts.at(-1).phone,'+79000000000');
     assert.doesNotMatch(JSON.stringify(calls.at(-1)),/79000000000/);
     assert.equal(posts.at(-1).site,'same-origin');
     if(!suffix)assert.equal(posts.at(-1).origin,origin);
   }
   assert.equal(calls.length,3);
   console.log('Native Chrome checkout passed: required support phone, unchecked/checked receipt and old no-referrer page; all payments synthetic');
 }finally{
   if(browser)await browser.close();
   await new Promise(resolve=>server.close(resolve));
 }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
