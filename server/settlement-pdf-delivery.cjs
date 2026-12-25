'use strict';
const {boundedJson}=require('./settlement-pdf-cloud.cjs');
const {MAX_PDF}=require('./settlement-pdf-contract.cjs');
const API='https://platform-api2.max.ru';
const fail=message=>Object.assign(Error(message),{statusCode:502,publicMessage:true});
async function sendPdfToPrivateMax({userId,token,pdf,filename,caption,authorize},{fetchImpl=globalThis.fetch,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(!/^[1-9]\d{0,19}$/.test(String(userId))||!token||!Buffer.isBuffer(pdf)||pdf.length>MAX_PDF||pdf.length<1000||!/^[a-z0-9-]+\.pdf$/.test(filename))throw fail('Не подтверждены получатель или файл PDF.');
 const auth={Authorization:token};
 try{
  authorize();
  const init=await boundedJson(await fetchImpl(API+'/uploads?type=file',{method:'POST',headers:auth,redirect:'error',signal:AbortSignal.timeout(6000)}),65536);
  const url=new URL(init.url);
  // Signed multipart URL from official MAX API. Never forward the bot token.
  if(url.protocol!=='https:'||url.hostname!=='fu.oneme.ru'||url.port||url.username||url.password||url.pathname!=='/api/upload.do')throw Error('upload_target');
  const form=new FormData();form.append('data',new Blob([pdf],{type:'application/pdf'}),filename);
  authorize();
  const upload=await boundedJson(await fetchImpl(url.href,{method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(10000)}),65536);
  const fileToken=upload.token||upload.payload?.token||upload.retval?.token||(typeof upload.retval==='string'?upload.retval:null)||init.token;
  if(typeof fileToken!=='string'||!fileToken||fileToken.length>4096)throw Error('upload_receipt');
  const body=JSON.stringify({text:caption,attachments:[{type:'file',payload:{token:fileToken}}]});
  for(const wait of [0,1500,3000]){
   if(wait)await sleep(wait);authorize();
   const res=await fetchImpl(API+'/messages?user_id='+encodeURIComponent(String(userId)),{method:'POST',headers:{...auth,'Content-Type':'application/json'},body,redirect:'error',signal:AbortSignal.timeout(6000)});
   // Read only a bounded explicit 400 NOT_READY; ambiguous sends never retry.
   if(res.status===400&&!res.redirected){
    const err=await boundedJson({ok:true,body:res.body},65536);
    if(err.code==='attachment.not.ready')continue;
    throw Error('send');
   }
   const data=await boundedJson(res,65536);
   if(data.message?.body?.mid&&data.message.body.attachments?.some(a=>a.type==='file'))return {messageId:String(data.message.body.mid)};
   throw Error('receipt');
  }
  throw Error('not_ready');
 }catch(e){if(e.publicMessage)throw e;throw fail('MAX не подтвердил доставку PDF. Проверьте личный чат с ботом перед повторным запросом.');}
}
module.exports={sendPdfToPrivateMax};
