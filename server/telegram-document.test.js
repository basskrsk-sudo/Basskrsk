'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');

// The module captures its destination at import time. Use only a fake
// credential and mock every outbound request; no production API is called.
process.env.TG_TOKEN='document-test-token';
process.env.TG_CHAT_ID='-100123';
const {sendTelegramDocument}=require('./telegram');

async function fixture(t){
  const dir=await fs.promises.mkdtemp(path.join(os.tmpdir(),'hm-telegram-document-'));
  t.after(()=>fs.promises.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'HvostMarket_report_123.pdf');
  const bytes=Buffer.concat([Buffer.from('%PDF-1.4\n'),crypto.randomBytes(1024*1024+17)]);
  await fs.promises.writeFile(file,bytes);
  return {file,bytes};
}
const response=(status,body)=>new Response(JSON.stringify(body),{status});

test('file-backed Telegram document preserves exact bytes, name, caption and configured chat',async t=>{
  const {file,bytes}=await fixture(t);
  const oldReadFile=fs.promises.readFile;
  t.mock.method(fs.promises,'readFile',function(name,...args){
    assert.notEqual(name,file,'must not load the full attachment into memory');
    return oldReadFile.call(this,name,...args);
  });
  const oldOpenAsBlob=fs.openAsBlob;
  const opened=t.mock.method(fs,'openAsBlob',function(name,...args){
    return oldOpenAsBlob.call(this,name,...args);
  });
  const caption='Отчёт ХвостМаркет '+ 'x'.repeat(1100);
  const send=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://api.telegram.org/botdocument-test-token/sendDocument');
    assert.equal(options.method,'POST');
    assert.equal(options.signal.aborted,false);
    // Exercise the real multipart encoder and parser, not just form.get().
    const req=new Request(url,options);
    assert.match(req.headers.get('content-type'),/^multipart\/form-data; boundary=/);
    const form=await req.formData();
    assert.equal(form.get('chat_id'),'-100123');
    assert.equal(form.get('caption'),caption.slice(0,1024));
    const document=form.get('document');
    assert.equal(document.name,path.basename(file));
    assert.equal(document.size,bytes.length);
    assert.deepEqual(Buffer.from(await document.arrayBuffer()),bytes);
    return response(200,{ok:true,result:{message_id:123}});
  });
  assert.deepEqual(await sendTelegramDocument(file,caption),
    {ok:true,status:200,data:{ok:true,result:{message_id:123}}});
  assert.equal(opened.mock.callCount(),1);
  assert.equal(opened.mock.calls[0].arguments[0],file);
  assert.equal(send.mock.callCount(),1);
});

test('provider rejection returns original status without a duplicate upload',async t=>{
  const {file}=await fixture(t);
  const send=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.body.has('caption'),false);
    // Consume the file so the mocked provider behaves like a real upload.
    await new Request(url,options).arrayBuffer();
    return response(403,{ok:false,description:'Forbidden'});
  });
  assert.deepEqual(await sendTelegramDocument(file,''),
    {ok:false,status:403,data:{ok:false,description:'Forbidden'}});
  assert.equal(send.mock.callCount(),1);
});

test('ambiguous network error never retries a document delivery',async t=>{
  const {file}=await fixture(t);
  const send=t.mock.method(globalThis,'fetch',async()=>{throw new Error('test network timeout');});
  assert.deepEqual(await sendTelegramDocument(file,'test'),{ok:false,error:'test network timeout'});
  assert.equal(send.mock.callCount(),1);
});

test('missing attachment never contacts Telegram',async t=>{
  const {file}=await fixture(t);
  await fs.promises.unlink(file);
  const send=t.mock.method(globalThis,'fetch',async()=>{assert.fail('unexpected upload');});
  const result=await sendTelegramDocument(file,'test');
  assert.equal(result.ok,false);
  assert.equal(typeof result.error,'string');
  assert.equal(send.mock.callCount(),0);
});

test('paid sale HTML escapes customer, product, salon and comments without breaking Telegram markup',()=>{
 const {buildOrderMessage}=require('./telegram');
 const order={id:7,order_code:'SALE-7',customer_name:'A & B <test>',customer_lname:'<name>',customer_phone:'123&',pickup_point:'Salon <3',comment:'<script> & text',promo_code:'X&Y',total:250,status:'paid',payment_method:'sbp'};
 const items=[{name:'Treat < beef & fish',weight:'20&g',qty:1,price:250}];
 const text=buildOrderMessage(order,items);
 assert.match(text,/A &amp; B &lt;test&gt;/);
 assert.match(text,/Treat &lt; beef &amp; fish/);
 assert.match(text,/Salon &lt;3/);
 assert.match(text,/&lt;script&gt; &amp; text/);
 assert.match(text,/X&amp;Y/);
 assert.doesNotMatch(text,/<script>|<test>|<name>/);
 assert.match(text,/<b>Новая продажа/);
 const large=buildOrderMessage({...order,comment:'&'.repeat(5000)},items);
 assert.ok(large.length<=3500);assert.match(large,/SALE-7/);assert.match(large,/250 ₽/);
 assert.match(large,/Полный состав/);
});
test('Telegram message delivery requires positive API confirmation',async t=>{
 const {sendToChat}=require('./telegram');
 const mock=t.mock.method(globalThis,'fetch',async(url,options)=>{
   assert.equal(options.redirect,'error');
   return response(200,{ok:false,description:'synthetic rejection'});
 });
 const result=await sendToChat('123','synthetic',{noRetry:true});
 assert.equal(result.ok,false);assert.equal(mock.mock.callCount(),1);
});
