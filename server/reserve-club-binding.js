'use strict';
// A binding exports only identities and destinations from an already linked
// moderator's own authenticated MAX dialog. No credentials or DB mutation.
function id(value,{positive=false,negative=false}={}){
 if(typeof value==='number'&&!Number.isSafeInteger(value))return null;
 if(!['string','number'].includes(typeof value))return null;
 const s=String(value);
 if(!/^-?[1-9]\d{0,15}$/.test(s)||!Number.isSafeInteger(Number(s))||(positive&&s[0]==='-')||(negative&&s[0]!=='-'))return null;
 return s;
}
function exactKeys(v,keys){return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===keys;}
function validateBinding(v){
 if(!exactKeys(v,'groups,reviewer')||!exactKeys(v.reviewer,'botId,chatId,userId')||!exactKeys(v.groups,'max,telegram'))throw Error('invalid_binding');
 const chatId=id(v.reviewer.chatId),userId=id(v.reviewer.userId,{positive:true}),botId=id(v.reviewer.botId,{positive:true});
 const telegram=id(v.groups.telegram,{negative:true}),max=id(v.groups.max,{negative:true});
 if(!chatId||!userId||!botId||botId===userId||!telegram||!max||chatId===max)throw Error('invalid_binding');
 return {reviewer:{chatId,userId,botId},groups:{telegram,max}};
}
function makeBinding({message,isModerator,settings,maxGroup,bot}){
 if(message?.recipient?.chat_type!=='dialog'||message?.sender?.is_bot!==false||bot?.is_bot!==true)return null;
 const chatId=id(message.recipient.chat_id),userId=id(message.sender.user_id,{positive:true}),botId=id(bot.user_id,{positive:true});
 if(!chatId||!userId||!botId||id(message.recipient.user_id,{positive:true})!==botId||!isModerator(chatId))return null;
 if(!settings?.enabled||!settings.chat_id||!maxGroup?.chat_id)return null;
 try{return validateBinding({reviewer:{chatId,userId,botId},groups:{telegram:settings.chat_id,max:maxGroup.chat_id}});}
 catch{return null;}
}
// Read-only API calls. Do not return subscription URLs or raw membership.
async function inspectBinding({request,binding=null}){
 const dest=binding===null?null:validateBinding(binding);
 const bot=await request('/me');
 const botId=id(bot?.user_id,{positive:true});
 if(bot?.is_bot!==true||!botId||(dest&&dest.reviewer.botId!==botId))throw Error('bot_identity');
 const response=await request('/subscriptions');
 const subscriptions=response?.subscriptions;
 if(!Array.isArray(subscriptions)||subscriptions.length>100)throw Error('subscriptions');
 const required=['message_created','message_callback','bot_started'];
 const matching=subscriptions.filter(s=>{
   try{
     const u=new URL(s.url);
     return u.protocol==='https:'&&u.pathname==='/api/max/webhook'&&!u.username&&!u.password&&!u.search&&!u.hash;
   }catch{return false;}
 });
 const mainWebhook=matching.length===1;
 const types=mainWebhook?matching[0].update_types:undefined;
 const events=mainWebhook&&(types===null||types===undefined||(Array.isArray(types)&&(!types.length||required.every(t=>types.includes(t)))));
 const result={bot:true,subscriptionCount:subscriptions.length,mainWebhook,events,binding:!!dest};
 if(!dest)return result;
 const [dialog,group,member]=await Promise.all([
   request('/chats/'+encodeURIComponent(dest.reviewer.chatId)),
   request('/chats/'+encodeURIComponent(dest.groups.max)),
   request('/chats/'+encodeURIComponent(dest.groups.max)+'/members/me')
 ]);
 result.dialog=dialog?.type==='dialog'&&dialog.status==='active'&&id(dialog.chat_id)===dest.reviewer.chatId&&
   id(dialog.dialog_with_user?.user_id,{positive:true})===dest.reviewer.userId&&dialog.dialog_with_user?.is_bot===false;
 result.group=group?.type==='chat'&&group.status==='active'&&id(group.chat_id)===dest.groups.max;
 result.member=member?.is_bot===true&&id(member.user_id,{positive:true})===botId;
 result.admin=result.member&&member.is_admin===true;
 result.writePermission=result.member&&Array.isArray(member.permissions)&&
   (member.permissions.includes('write')||member.permissions.includes('post_edit_delete_message'));
 // Membership and declared permissions are not evidence of actual delivery.
 return result;
}
module.exports={validateBinding,makeBinding,inspectBinding};
