'use strict';
// On-demand delivery of one representative of the exact four-JPEG group.
// No public URL, cloud-storage write, conversion, filesystem mutation or
// arbitrary filename/recipient input. MAX receives one original attachment.
const {boundedJson}=require('./settlement-pdf-cloud.cjs');
const {selectGroup}=require('./persistent-disk-duplicate-archive.cjs');
const API='https://platform-api2.max.ru',MAX_FILE=2*1024*1024;
const validId=id=>typeof id==='string'&&/^[1-9]\d{0,19}$/.test(id);
function validJpeg(raw){
 return Buffer.isBuffer(raw)&&raw.length>=3&&raw.length<=MAX_FILE&&raw[0]===255&&raw[1]===216&&raw[2]===255;
}
async function sendPrivateJpeg({chatId,token,raw,live,signal},{fetchImpl=(...a)=>globalThis.fetch(...a),sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 if(!validId(chatId)||!token||!validJpeg(raw)||typeof live!=='function'||!live()||signal?.aborted)return false;
 const options=(timeout)=>({redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)});
 const auth={Authorization:token};
 const allowed=()=>live()&&!signal?.aborted;
 try{
  // Resolve the exact private dialog before requesting any upload URL.
  const chat=await boundedJson(await fetchImpl(API+'/chats/'+encodeURIComponent(chatId),{...options(6000),method:'GET',headers:auth}),65536);
  if(chat?.type!=='dialog'||chat.status!=='active'||String(chat.chat_id)!==chatId||!allowed())return false;
  const init=await boundedJson(await fetchImpl(API+'/uploads?type=file',{...options(6000),method:'POST',headers:auth}),65536);
  const url=new URL(init.url);
  // Same allowlisted signed file-upload endpoint used for private PDF.
  if(url.protocol!=='https:'||url.hostname!=='fu.oneme.ru'||url.port||url.username||url.password||url.pathname!=='/api/upload.do'||!allowed())return false;
  const form=new FormData();form.append('data',new Blob([raw],{type:'image/jpeg'}),'hvostmarket-duplicate.jpg');
  const upload=await boundedJson(await fetchImpl(url.href,{...options(10000),method:'POST',body:form}),65536);
  const fileToken=upload.token||upload.payload?.token||upload.retval?.token||(typeof upload.retval==='string'?upload.retval:null)||init.token;
  if(typeof fileToken!=='string'||!fileToken||fileToken.length>4096||!allowed())return false;
  const body=JSON.stringify({
   text:'ХвостМаркет — один исходный JPEG из четырёх одинаковых файлов. Отправлено по вашему запросу в личный чат. Файл не изменён; исходные метаданные могут присутствовать. Назначение фотографии не установлено. Ничего не удалено и не уплотнено.\nС уважением, команда ХвостМаркет',
   attachments:[{type:'file',payload:{token:fileToken}}]});
  for(const wait of [0,1500,3000]){
   if(wait)await sleep(wait);
   if(!allowed())return false;
   const res=await fetchImpl(API+'/messages?chat_id='+encodeURIComponent(chatId),{...options(6000),method:'POST',headers:{...auth,'Content-Type':'application/json'},body});
   // Only retry an explicit not-ready response; never retry an uncertain send.
   if(res.status===400&&!res.redirected){
    const err=await boundedJson({ok:true,body:res.body},65536);
    if(err.code==='attachment.not.ready')continue;
    return false;
   }
   const data=await boundedJson(res,65536),m=data.message;
   return !!(m?.body?.mid&&m.recipient?.chat_type==='dialog'&&String(m.recipient.chat_id)===chatId&&
    m.body.attachments?.some(a=>a.type==='file'));
  }
  return false;
 }catch{return false;}
}
async function previewDuplicateJpeg(root,{source,chatId,token=process.env.MAX_BOT_TOKEN,allow,authorize,select=selectGroup,deliver=sendPrivateJpeg}={}){
 const signal=AbortSignal.timeout(25000),live=()=>!signal.aborted&&allow()&&authorize();
 if(!live()||!validId(chatId)||!token)return {state:'blocked'};
 try{
  const group=await select(root,source,live);
  if(!group||!validJpeg(group.archive?.raw)||!live())return {state:'group_unconfirmed'};
  // The selector rechecks all four identical JPEGs and known references.
  // Never send a caller-supplied path, and do not require a Yandex key.
  const sent=await deliver({chatId,token,raw:group.archive.raw,live,signal});
  return {state:sent?'sent':'delivery_unconfirmed'};
 }catch{return {state:'unconfirmed'};}
}
module.exports={sendPrivateJpeg,previewDuplicateJpeg};
