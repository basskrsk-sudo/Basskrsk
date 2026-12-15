'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHandler,makeSnapshot}=require('./build-emergency-payment.cjs');
const origin='https://example.com';
const cat=makeSnapshot([{id:'salon',name:'Салон',active:1}],[{id:1,name:'Лакомство',variants:[{id:10,weight:'50 г',price:250,active:1}]}],new Date().toISOString());
function fixture(enabled=true,failProvider=false){
  const calls=[],attempts=[],requests=[];
  const h=createHandler(async()=>({attempt:async(code,data,request)=>{attempts.push({code,data});requests.push(request);return {recorded:true};}}),{
    loadConfig:()=>({origin,key:'a'.repeat(64),enabled:true,test:true,phoneReceiptEnabled:enabled}),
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
  async function post(token,fields){
    const body=new URLSearchParams({a:token,point:'salon',advisor:'self',item:'10',qty:'1',amount:'',...fields});
    return h({httpMethod:'POST',path:'/pay',headers:{origin,'content-type':'application/x-www-form-urlencoded'},body:body.toString()});
  }
  return {get,post,calls,attempts,requests,h};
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
