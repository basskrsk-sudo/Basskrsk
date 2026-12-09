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
module.exports={validateBinding,makeBinding};
