'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler,makeSnapshot}=require('./build-emergency-payment.cjs');
const origin='https://example.com';
const cat=makeSnapshot([{id:'salon',name:'Салон',active:1}],[{id:1,name:'Лакомство',variants:[{id:10,weight:'50 г',price:250,active:1}]}],new Date().toISOString());
function fixture(enabled=true,failProvider=false,archiveEmail,contactPhoneRequired=false){
  const calls=[],attempts=[],requests=[],contacts=[];
  const h=createHandler(async()=>({attempt:async(code,data,request,contact)=>{attempts.push({code,data});requests.push(request);contacts.push(contact);return {recorded:true};}}),{
    loadConfig:()=>({origin,key:'a'.repeat(64),enabled:true,test:true,phoneReceiptEnabled:enabled,manualReceiptEmail:archiveEmail,contactPhoneRequired}),
    loadCatalog:async()=>cat,requireDurableAttempt:true,
    callProvider:async(c,path,payload,key)=>{
      assert.equal(path,'/payments');calls.push({payload,key});
      if(failProvider)throw Error('uncertain response');
      return {id:'synthetic-payment-123456',test:true,metadata:payload.metadata,amount:payload.amount,status:'pending',paid:false,confirmation:{confirmation_url:'https://yookassa.ru/checkout/example'}};
    }
  });
  async function get(){
    const r=await h({httpMethod:'GET',path:'/'});
    assert.equal(r.statusCode,200);const token=r.body.match(/name="a" value="([^"]+)"/)[1];
    return {r,token};
  }
  async function post(token,fields,headers={origin,'content-type':'application/x-www-form-urlencoded'}){
    const body=new URLSearchParams({a:token,point:'salon',advisor:'self',item:'10',qty:'1',amount:'',...fields});
    return h({httpMethod:'POST',path:'/pay',headers,body:body.toString()});
  }
  return {get,post,calls,attempts,requests,contacts,h};
}
test('candidate checkbox is unchecked, CSS hides only unselected contact; default deployment keeps old form',async()=>{
  const {r}=await fixture().get();
  assert.match(r.body,/id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"/);
  assert.match(r.body,/id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"><label/);
  assert.match(r.body,/Отправить чек на почту/);
  assert.match(r.body,/#receipt-by-email:not\(:checked\)~\.receipt-email/);
  assert.match(r.body,/#receipt-by-email:checked~\.receipt-phone/);
  const old=await fixture(false).get();
  assert.doesNotMatch(old.r.body,/name="send_receipt_email"/);
  assert.match(old.r.body,/name="email" type="email" maxlength="254" required/);
  assert.match(r.headers['Content-Security-Policy'],/default-src 'none'/);
});
test('unchecked email is not required, only normalized phone is sent to fiscal provider',async()=>{
  const f=fixture(),{token}=await f.get();
  const r=await f.post(token,{email:'',phone:'+7 (900) 000-00-00'});
  assert.equal(r.statusCode,303);
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0].payload.receipt.customer,{phone:'79000000000'});
  assert.equal(f.requests[0],undefined);assert.equal(f.calls[0].payload.metadata.receipt_request,undefined);
  assert.equal(f.calls[0].payload.receipt.items.length,1);
  assert.equal(f.calls[0].payload.amount.value,'250.00');
  assert.doesNotMatch(JSON.stringify(f.calls[0].payload.metadata),/79000000000/);
  assert.doesNotMatch(JSON.stringify(f.attempts),/79000000000/);
  const retry=await f.post(token,{email:'ignored@example.com',phone:'8 900 000 00 00'});
  assert.equal(retry.statusCode,303);
  assert.deepEqual(f.calls[1],f.calls[0]);
});
test('checked email sends only valid email; empty or invalid selected contact fails before journal and provider',async()=>{
  const f=fixture(),{token}=await f.get();
  for(const fields of [
    {email:'',phone:'',send_receipt_email:'1'},
    {email:'invalid',phone:'+7 900 000 00 00',send_receipt_email:'1'},
    {email:'valid@example.com',phone:''},
    {email:'',phone:'garbage'},
    {email:'',phone:'+1 800 555 0100'},
    {email:'valid@example.com',phone:'79000000000',send_receipt_email:'0'},
    {email:'valid@example.com',send_receipt_email:'1'}
  ])assert.equal((await f.post(token,fields)).statusCode,400);
  assert.equal(f.calls.length,0);assert.equal(f.attempts.length,0);
  const ok=await f.post(token,{email:'buyer@example.com',phone:'bad hidden value',send_receipt_email:'1'});
  assert.equal(ok.statusCode,303);
  assert.deepEqual(f.calls[0].payload.receipt.customer,{email:'buyer@example.com'});
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].email,'buyer@example.com');
  assert.match(f.requests[0].proof,/^[a-f0-9]{64}$/);
  assert.equal(f.calls[0].payload.metadata.receipt_request,f.requests[0].proof);
  assert.doesNotMatch(JSON.stringify(f.calls[0].payload.metadata),/buyer@example.com/);
  assert.doesNotMatch(JSON.stringify(f.attempts),/buyer@example.com/);
});
test('flag off rejects phone-only and old forms continue with identical email payload under either flag',async()=>{
  for(const enabled of [false,true]){
    const f=fixture(enabled),{token}=await f.get();
    const r=await f.post(token,{email:'buyer@example.com'});
    assert.equal(r.statusCode,303);
    assert.deepEqual(f.calls[0].payload.receipt.customer,{email:'buyer@example.com'});
    if(!enabled){
      assert.equal((await f.post(token,{email:'',phone:'79000000000'})).statusCode,400);
      assert.equal(f.calls.length,1);
    }
  }
});
test('uncertain provider response preserves same signed attempt and only selected contact in retry',async()=>{
  const f=fixture(true,true),{token}=await f.get();
  const r=await f.post(token,{email:'ignored@example.com',phone:'9000000000'});
  assert.equal(r.statusCode,503);
  assert.doesNotMatch(r.body,/ignored@example.com/);
  assert.match(r.body,/name="phone" value="79000000000"/);
  assert.match(r.body,/Повторить запрос того же платежа/);
  const retry=await f.post(token,{email:'',phone:'79000000000'});
  assert.equal(retry.statusCode,503);
  assert.deepEqual(f.calls[0],f.calls[1]);
});

test('manual checkbox: no customer email or phone needed unless explicitly requested',async()=>{
 const archive='merchant@example.com',f=fixture(false,false,archive),{r,token}=await f.get();
 assert.match(r.body,/name="receipt_mode" value="manual-v1"/);
 assert.match(r.body,/name="send_receipt_email" type="checkbox" value="1"/);
 assert.doesNotMatch(r.body,/name="phone"|name="email"[^>]*required/);
 assert.equal((await f.post(token,{receipt_mode:'manual-v1'})).statusCode,303);
 assert.deepEqual(f.calls[0].payload.receipt.customer,{email:archive});
 assert.equal(f.calls[0].payload.receipt.items.length,1);
 assert.equal(f.requests[0],undefined);
 assert.equal(f.calls[0].payload.metadata.receipt_request,undefined);
 assert.equal((await f.post(token,{receipt_mode:'manual-v1',email:'ignored@example.com'})).statusCode,303);
 assert.deepEqual(f.calls[1],f.calls[0]);assert.equal(f.requests[1],undefined);
});
test('manual request: selected buyer email is only stored in private task',async()=>{
 const archive='merchant@example.com',f=fixture(false,false,archive),{token}=await f.get();
 for(const fields of [{receipt_mode:'manual-v1',send_receipt_email:'1'},{receipt_mode:'manual-v1',send_receipt_email:'1',email:'bad'},{receipt_mode:'manual-v1',email:'buyer@example.com',send_receipt_email:'0'},{receipt_mode:'manual-v1',phone:'79000000000'},{email:'buyer@example.com'}]){
   assert.equal((await f.post(token,fields)).statusCode,400);
 }
 assert.equal(f.calls.length,0);assert.equal(f.requests.length,0);
 const fields={receipt_mode:'manual-v1',send_receipt_email:'1',email:'buyer@example.com'};
 assert.equal((await f.post(token,fields)).statusCode,303);
 assert.equal((await f.post(token,fields)).statusCode,303);
 assert.deepEqual(f.calls[0],f.calls[1]);
 assert.deepEqual(f.calls[0].payload.receipt.customer,{email:archive});
 assert.equal(f.requests[0].email,fields.email);
 assert.equal(f.requests[0].proof,f.calls[0].payload.metadata.receipt_request);
 assert.doesNotMatch(JSON.stringify(f.calls[0]),/buyer@example.com/);
});
test('manual signed forms cannot downgrade or silently switch archives; legacy forms remain valid',async()=>{
 const old=fixture(false),{token:legacy}=await old.get();
 const f=fixture(false,false,'merchant@example.com'),{token}=await f.get();
 assert.equal((await f.post(legacy,{email:'buyer@example.com'})).statusCode,303);
 assert.deepEqual(f.calls[0].payload.receipt.customer,{email:'buyer@example.com'});
 assert.equal((await old.post(token,{receipt_mode:'manual-v1',email:''})).statusCode,400);
 const changed=fixture(false,false,'changed@example.com');
 assert.equal((await changed.post(token,{receipt_mode:'manual-v1',email:''})).statusCode,400);
 assert.equal(changed.calls.length,0);
});
test('manual retry never includes an unselected address',async()=>{
 const f=fixture(false,true,'merchant@example.com'),{token}=await f.get();
 const r=await f.post(token,{receipt_mode:'manual-v1',email:'ignored@example.com'});
 assert.equal(r.statusCode,503);
 assert.doesNotMatch(r.body,/ignored@example.com|merchant@example.com/);
 assert.match(r.body,/name="receipt_mode" value="manual-v1"/);
 assert.equal((await f.post(token,{receipt_mode:'manual-v1',email:''})).statusCode,503);
 assert.deepEqual(f.calls[0],f.calls[1]);
});

test('native checkout form and retry expose only origin, not signed URL or query; mobile same-origin null Origin is supported',async()=>{
 const f=fixture(false,false,'merchant@example.com'),{r,token}=await f.get();
 assert.equal(r.headers['Referrer-Policy'],'strict-origin');
 const type={'content-type':'application/x-www-form-urlencoded; charset=UTF-8'};
 const same={'sec-fetch-site':'same-origin','sec-fetch-mode':'navigate','sec-fetch-dest':'document'};
 const fields={receipt_mode:'manual-v1'};
 for(const headers of [{...type,origin},{...type,origin,...same},{...type,origin:'null',...same},{...type,...same}]){
   assert.equal((await f.post(token,fields,headers)).statusCode,303);
 }
 assert.equal(f.calls.length,4);
 assert.ok(f.calls.every(v=>JSON.stringify(v)===JSON.stringify(f.calls[0])));
 const retry=fixture(false,true,'merchant@example.com'),signed=await retry.get();
 const response=await retry.post(signed.token,fields,{...type,origin:'null',...same});
 assert.equal(response.statusCode,503);
 assert.equal(response.headers['Referrer-Policy'],'strict-origin');
 assert.match(response.body,/Повторить запрос того же платежа/);
});
test('foreign, opaque or ambiguous POST without verified same-origin navigation remains rejected before journal/provider',async()=>{
 const f=fixture(false,false,'merchant@example.com'),{token}=await f.get();
 const type={'content-type':'application/x-www-form-urlencoded'};
 const same={'sec-fetch-site':'same-origin','sec-fetch-mode':'navigate','sec-fetch-dest':'document'};
 const fields={receipt_mode:'manual-v1'};
 for(const headers of [
   {...type,origin:'https://evil.example',...same},
   {...type,origin:'https://example.com.evil.example'},
   {...type,origin:'null'},
   {...type},
   {...type,origin:'null',...same,'sec-fetch-site':'cross-site'},
   {...type,origin:'null',...same,'sec-fetch-site':'same-site'},
   {...type,origin:'null',...same,'sec-fetch-mode':'cors'},
   {...type,origin:'null',...same,'sec-fetch-dest':'iframe'},
   {...type,origin,'sec-fetch-site':'cross-site'},
   {...type,origin,'content-type':'application/x-www-form-urlencoded-evil'},
   {...type,origin,'content-type':'text/plain'}
 ]){
   const response=await f.post(token,fields,headers);
   assert.equal(response.statusCode,400);
   assert.match(response.body,/Недопустимый запрос/);
 }
 assert.equal(f.calls.length,0);assert.equal(f.attempts.length,0);
 const tampered=await f.post('bad',fields,{...type,origin:'null',...same});
 assert.equal(tampered.statusCode,400);
 assert.equal(f.calls.length,0);
});

test('support phone is required for new signed attempts, independently of optional email',async()=>{
 const f=fixture(false,false,'merchant@example.com',true),{r,token}=await f.get();
 assert.match(r.body,/name="contact_phone" type="tel"[^>]*required/);
 assert.match(r.body,/<form[^>]*action="\/pay"[^>]*>[\s\S]*name="contact_phone"[\s\S]*<button>Перейти к оплате через ЮKassa<\/button>[\s\S]*<fieldset><legend>Кассовый чек<\/legend>[\s\S]*name="send_receipt_email"[\s\S]*name="email"[\s\S]*<\/form>/);
 assert.doesNotMatch(r.body,/name="email"[^>]*required/);
 for(const contact_phone of ['', 'bad', '+7 900', '1234567', '+7 99999999999999']){
   const p=await f.post(token,{receipt_mode:'manual-v1',contact_phone});
   assert.equal(p.statusCode,400);
 }
 assert.equal((await f.post(token,{receipt_mode:'manual-v1'})).statusCode,400);
 assert.equal(f.calls.length,0);assert.equal(f.attempts.length,0);
 const fields={receipt_mode:'manual-v1',contact_phone:'8 (900) 000-00-00'};
 assert.equal((await f.post(token,fields)).statusCode,303);
 assert.equal(f.contacts[0].phone,'+79000000000');
 assert.match(f.contacts[0].proof,/^[a-f0-9]{64}$/);
 assert.equal(f.requests[0],undefined);
 assert.deepEqual(f.calls[0].payload.receipt.customer,{email:'merchant@example.com'});
 assert.doesNotMatch(JSON.stringify(f.calls[0]),/79000000000/);
 assert.doesNotMatch(JSON.stringify(f.attempts),/79000000000/);
 assert.equal((await f.post(token,{...fields,contact_phone:'+7 900 000-00-00'})).statusCode,303);
 assert.deepEqual(f.contacts[1],f.contacts[0]);assert.deepEqual(f.calls[1],f.calls[0]);
 const checked=await f.get();
 assert.equal((await f.post(checked.token,{...fields,email:'buyer@example.com',send_receipt_email:'1'})).statusCode,303);
 assert.equal(f.contacts[2].phone,'+79000000000');assert.equal(f.requests[2].email,'buyer@example.com');
});
test('support phone survives same-order retry and legacy signed forms do not change',async()=>{
 const legacy=await fixture(false,false,'merchant@example.com').get();
 const f=fixture(false,true,'merchant@example.com',true),{token}=await f.get();
 const first=await f.post(token,{receipt_mode:'manual-v1',contact_phone:'9000000000'});
 assert.equal(first.statusCode,503);assert.match(first.body,/name="contact_phone" value="\+79000000000"/);
 assert.equal((await f.post(token,{receipt_mode:'manual-v1',contact_phone:'+79000000000'})).statusCode,503);
 assert.deepEqual(f.contacts[0],f.contacts[1]);assert.deepEqual(f.calls[0],f.calls[1]);
 assert.equal((await f.post(legacy.token,{receipt_mode:'manual-v1'})).statusCode,503);
 assert.equal(f.contacts[2],undefined);
});

test('live manual receipt checkbox contains only its label and conditional email field',async()=>{
 const {r}=await fixture(false,false,'merchant@example.com',true).get();
 const receipt=r.body.match(/<fieldset><legend>Кассовый чек<\/legend>[\s\S]*?<\/fieldset>/)?.[0];
 assert.ok(receipt,'receipt fieldset exists');
 assert.match(receipt,/<input id="receipt-by-email" name="send_receipt_email" type="checkbox" value="1"><label for="receipt-by-email">Отправить чек на почту<\/label>/);
 assert.match(receipt,/<div class="receipt-email"><label for="receipt-email">Электронная почта<\/label><input id="receipt-email" name="email"/);
 assert.doesNotMatch(receipt,/<small\b|Кассовый чек оформляется независимо|После оплаты администратор/);
 assert.match(r.body,/#receipt-by-email:not\(:checked\)~\.receipt-email/);
});

test('direct reserve gateway uses its own signed session, exact origin, return and idempotent retry',async()=>{
 const canonical=new URL('https://pay.хвостмаркет.рф').origin;
 const direct='https://d5d5naouddt051botnm9.kocrdvxt.apigw.yandexcloud.net';
 const host=new URL(direct).host;
 const calls=[],attempts=[];
 const c={origin:canonical,key:'a'.repeat(64),enabled:true,test:true,manualReceiptEmail:'merchant@example.com'};
 const h=createHandler(async()=>({attempt:async(...a)=>{attempts.push(a);return {recorded:true};},confirm:async()=>({confirmed:true,recorded:true})}),{
  loadConfig:()=>c,loadCatalog:async()=>cat,requireDurableAttempt:true,
  callProvider:async(config,path,payload,key)=>{
   if(path==='/payments'){calls.push({payload,key});return {id:'synthetic-payment-123456',test:true,metadata:payload.metadata,amount:payload.amount,status:'pending',paid:false,confirmation:{confirmation_url:'https://yookassa.ru/checkout/example'}};}
   assert.equal(path,'/payments/synthetic-payment-123456');
   return {id:'synthetic-payment-123456',test:true,metadata:calls[0].payload.metadata,amount:calls[0].payload.amount,status:'succeeded',paid:true};
  }
 });
 async function token(headers){const r=await h({httpMethod:'GET',path:'/',headers});assert.equal(r.statusCode,200);return r.body.match(/name="a" value="([^"]+)"/)[1];}
 const directToken=await token({host}),canonicalToken=await token({host:new URL(canonical).host});
 const type={'content-type':'application/x-www-form-urlencoded'};
 const same={'sec-fetch-site':'same-origin','sec-fetch-mode':'navigate','sec-fetch-dest':'document'};
 const post=(a,headers)=>h({httpMethod:'POST',path:'/pay',headers:{...type,...headers},body:new URLSearchParams({a,point:'salon',advisor:'self',item:'10',qty:'1',amount:'',receipt_mode:'manual-v1'}).toString()});
 for(const headers of [
   {host,origin:direct,...same},
   {host,origin:'null',...same},
   {host:host+':443',origin:direct}
 ]){
  const r=await post(directToken,headers);assert.equal(r.statusCode,303);
  assert.equal(r.headers.Location,'https://yookassa.ru/checkout/example');
  const expected=direct+'/return?a='+encodeURIComponent(directToken);
  assert.equal(calls.at(-1).payload.confirmation.return_url,expected);
  assert.deepEqual(calls.at(-1),calls[0]);
  const cookie=r.headers['Set-Cookie'].split(';')[0];
  const returned=await h({httpMethod:'GET',path:'/return',headers:{host,cookie},queryStringParameters:{a:directToken}});
  assert.equal(returned.statusCode,200);assert.match(returned.body,/Тестовый платёж подтверждён/);
  const wrongReturn=await h({httpMethod:'GET',path:'/return',headers:{host:new URL(canonical).host,cookie},queryStringParameters:{a:directToken}});
  assert.equal(wrongReturn.statusCode,503);
 }
 const n=calls.length;
 for(const [a,headers] of [
  [directToken,{host,origin:canonical}],
  [directToken,{host,origin:direct+'.evil.example',...same}],
  [directToken,{host,origin:direct,'sec-fetch-site':'cross-site'}],
  [directToken,{host:'evil.example',origin:direct}],
  [directToken,{host:new URL(canonical).host,origin:direct}],
  [directToken,{host:new URL(canonical).host,origin:canonical}],
  [canonicalToken,{host,origin:direct}],
  [directToken,{host:new URL(canonical).host,'x-forwarded-host':host,origin:direct}],
  [directToken,{host:'other.apigw.yandexcloud.net',origin:'https://other.apigw.yandexcloud.net'}]
 ])assert.equal((await post(a,headers)).statusCode,400);
 assert.equal(calls.length,n);assert.equal(attempts.length,n);
 assert.equal((await post(canonicalToken,{host:new URL(canonical).host,origin:canonical})).statusCode,303);
 assert.equal(calls.at(-1).payload.confirmation.return_url,canonical+'/return?a='+encodeURIComponent(canonicalToken));
 assert.notEqual(calls.at(-1).key,calls[0].key);
});
