'use strict';
// A single private message to the verified administrator. No attachment upload,
// no automatic retries, and no caller-selected destination.
function failure(message,statusCode=502){return Object.assign(new Error(message),{statusCode,publicMessage:true});}
async function sendMaxRewardText({userId,token,caption,authorize}, {request=globalThis.fetch}={}){
  if(!token)throw failure('MAX временно не настроен',503);
  if(!/^[1-9]\d{0,19}$/.test(String(userId)))throw failure('Личный MAX администратора не подтверждён',403);
  const text=String(caption||'');
  if(!text.trim()||text.length>3900)throw failure('Сводка слишком объёмная. Сократите период.',413);
  authorize();
  const response=await request('https://platform-api2.max.ru/messages?user_id='+encodeURIComponent(String(userId)),{
    method:'POST',headers:{Authorization:token,'Content-Type':'application/json'},
    body:JSON.stringify({text}),signal:AbortSignal.timeout(12000),redirect:'error',
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.message?.body?.mid)
    throw failure('MAX не подтвердил отправку сводки. Проверьте личный чат с ботом перед повтором.');
  return {messageId:String(result.message.body.mid)};
}
module.exports={sendMaxRewardText};
