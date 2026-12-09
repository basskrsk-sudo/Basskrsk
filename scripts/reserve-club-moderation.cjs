'use strict';
// Private reserve moderation ledger. No messenger, payment provider, public
// HTTP handler, timers, or replay scan. Durable append-only decisions use
// the reserve_events primary key, separately from payment and notice rows.
const {createHash}=require('node:crypto');
const ORDER=/^EM-[a-f0-9]{32}$/;
const PAYMENT=/^[a-zA-Z0-9-]{10,100}$/;
const ID=/^[A-Za-z0-9_-]{1,80}$/;
const MAX_VERSION=16;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function checkOrder(order){if(typeof order!=='string'||!ORDER.test(order))throw Error('invalid_order');return order;}
function checkPayment(id){if(typeof id!=='string'||!PAYMENT.test(id))throw Error('invalid_payment');return id;}
function ns(test){if(typeof test!=='boolean')throw Error('invalid_namespace');return test?'test:':'';}
function ledgerPrefix(order,test){return ns(test)+'club:moderation:'+checkOrder(order)+':';}
function ledgerKey(order,test,version){
 if(!Number.isSafeInteger(version)||version<0||version>MAX_VERSION)throw Error('invalid_version');
 return ledgerPrefix(order,test)+String(version).padStart(2,'0');
}
function sourceKey(paymentId,test){return ns(test)+'paid:'+checkPayment(paymentId);}
function groupId(v){
 if(typeof v!=='string'||!/^-[1-9]\d{0,18}$/.test(v))throw Error('invalid_group');
 if(BigInt(v)<-(2n**63n))throw Error('invalid_group');
 return v;
}
function targets(value){
 if(!value||Object.keys(value).sort().join(',')!=='max,telegram')throw Error('invalid_targets');
 return {telegram:groupId(value.telegram),max:groupId(value.max)};
}
function message(text){
 if(typeof text!=='string'||text!==text.trim()||!text||text.length>3000||/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text))throw Error('invalid_text');
 return text;
}
function normalizeSource(event,paymentId,test){
 if(!event||event.key!==sourceKey(paymentId,test)||event.paymentId!==paymentId||
    (test?event.test!==true:event.test!==undefined&&event.test!==false)||
    !ORDER.test(event.order||'')||typeof event.pointId!=='string'||!ID.test(event.pointId)||
    typeof event.catalogVersion!=='string'||!/^[a-f0-9]{24}$/.test(event.catalogVersion)||
    typeof event.amount!=='string'||!/^\d{1,5}\.\d{2}$/.test(event.amount)||
    !Array.isArray(event.items)||event.items.length<1||event.items.length>5||
    (event.partnerId!==null&&event.partnerId!==undefined&&(typeof event.partnerId!=='string'||!/^\d{1,20}$/.test(event.partnerId))))throw Error('invalid_paid_event');
 const items=[],seen=new Set();let cents=0;
 for(const item of event.items){
   if(!Array.isArray(item)||item.length!==3||typeof item[0]!=='string'||!ID.test(item[0])||seen.has(item[0])||!Number.isSafeInteger(item[1])||item[1]<1||item[1]>20||!Number.isSafeInteger(item[2])||item[2]<1||item[2]>2000000)throw Error('invalid_paid_items');
   seen.add(item[0]);items.push([...item]);cents+=item[1]*item[2];
 }
 if(cents<100||cents>2000000||(cents/100).toFixed(2)!==event.amount)throw Error('amount_mismatch');
 // Whitelist internal accounting identifiers; never preserve provider objects,
 // customer phone/email, or mutable product names from today's catalog.
 return {paymentId,order:event.order,pointId:event.pointId,partnerId:event.partnerId??null,amount:event.amount,items,catalogVersion:event.catalogVersion};
}
function checkedSource(source,test){
 const s=normalizeSource({...source,key:sourceKey(source?.paymentId,test),test},source?.paymentId,test);
 if(hash(s)!==hash(source))throw Error('invalid_stored_source');
 return s;
}
function revision(record){
 return hash([record.schema,record.test,record.version,record.source,record.targets,record.text,record.state,record.previous]);
}
function recordFor({test,version,source,targets:dest,text,state,previous,at}){
 if(!Number.isSafeInteger(at)||at<1)throw Error('invalid_timestamp');
 const record={schema:1,test,version,source,targets:dest,text:message(text),state,previous,at};
 return {...record,revision:revision(record)};
}
function validateHistory(rows,order,test){
 if(!Array.isArray(rows)||rows.length>MAX_VERSION+1)throw Error('invalid_history');
 let last=null;
 for(let i=0;i<rows.length;i++){
   const row=rows[i],r=row?.record;
   if(row?.key!==ledgerKey(order,test,i)||!r||Object.keys(r).sort().join(',')!=='at,previous,revision,schema,source,state,targets,test,text,version'||
      r.schema!==1||r.test!==test||r.version!==i||r.source?.order!==order||
      !Number.isSafeInteger(r.at)||r.at<1||!['pending','approved','rejected'].includes(r.state)||
      revision(r)!==r.revision||r.previous!==(last?.revision??null))throw Error('invalid_history');
   checkedSource(r.source,test);message(r.text);
   if(hash(targets(r.targets))!==hash(r.targets))throw Error('invalid_history');
   if(!last){if(r.state!=='pending')throw Error('invalid_history');}
   else if(last.state!=='pending'||hash(r.source)!==hash(last.source)||hash(r.targets)!==hash(last.targets)||r.at<last.at||(r.state!=='pending'&&r.text!==last.text))throw Error('invalid_history');
   last=r;
 }
 return last;
}
function createModerationRepository(pool,typed,decode,{testNamespace=false}={}){
 ns(testNamespace);
 if(typeof pool?.withSessionRetry!=='function'||typeof typed?.utf8!=='function'||typeof decode!=='function')throw Error('invalid_repository');
 const query=(sql,params)=>pool.withSessionRetry(session=>session.executeQuery(sql,Object.fromEntries(Object.entries(params).map(([k,v])=>[k,typed.utf8(v)]))));
 function read(result,limit){
   const set=result?.resultSets?.[0];
   if(!Array.isArray(set?.rows)||set.rows.length>limit||set.truncated)throw Error('invalid_read');
   const rows=decode(set);
   if(!Array.isArray(rows)||rows.length!==set.rows.length)throw Error('invalid_decode');
   return rows.map(row=>{
     if(typeof row.k!=='string'||typeof row.v!=='string'||Buffer.byteLength(row.v)>32768)throw Error('invalid_row');
     return {key:row.k,record:JSON.parse(row.v)};
   });
 }
 async function exact(key){
   const rows=read(await query('DECLARE $key AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key=$key;',{'$key':key}),1);
   if(rows.length&&rows[0].key!==key)throw Error('invalid_key');
   return rows[0]?.record??null;
 }
 return {testNamespace,
   getPaid:paymentId=>exact(sourceKey(paymentId,testNamespace)),
   async read(order){
     const start=ledgerPrefix(order,testNamespace),end=start.slice(0,-1)+';';
     return read(await query('DECLARE $start AS Utf8; DECLARE $end AS Utf8; SELECT event_key AS k,payload AS v FROM reserve_events WHERE event_key >= $start AND event_key < $end ORDER BY event_key LIMIT '+(MAX_VERSION+2)+';',{'$start':start,'$end':end}),MAX_VERSION+1);
   },
   async insert(order,version,record){
     const key=ledgerKey(order,testNamespace,version),value=JSON.stringify(record);
     if(Buffer.byteLength(value)>32768)throw Error('record_too_large');
     try{
       await query('DECLARE $key AS Utf8; DECLARE $value AS Utf8; INSERT INTO reserve_events (event_key,payload) VALUES ($key,$value);',{'$key':key,'$value':value});
       return true;
     }catch(e){
       if(![e?.constructor?.status,e?.code,e?.status].includes(400120)||!await exact(key))throw e;
       return false;
     }
   }
 };
}
function createModeration({repository,groups,now=Date.now}){
 const test=repository?.testNamespace;ns(test);
 const dest=targets(groups);
 async function get(order){
   return validateHistory(await repository.read(checkOrder(order)),order,test);
 }
 async function ensureDraft(paymentId){
   const source=normalizeSource(await repository.getPaid(checkPayment(paymentId)),paymentId,test);
   const order=source.order;
   let existing=await get(order);
   if(!existing){
     const text='🐾 Ещё одна покупка в ХвостМаркете!\nСумма покупки: '+source.amount.replace('.',',')+' ₽.\nСпасибо за доверие и сотрудничество!';
     const fresh=recordFor({test,version:0,source,targets:dest,text,state:'pending',previous:null,at:now()});
     if(await repository.insert(order,0,fresh))return {created:true,draft:fresh};
     existing=await get(order);
   }
   if(!existing||hash(existing.source)!==hash(source))throw Error('order_source_conflict');
   if(hash(existing.targets)!==hash(dest))throw Error('destination_changed');
   return {created:false,draft:existing};
 }
 async function decide(order,expected,action,text){
   if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected)||!['edit','approve','reject'].includes(action)||
      (action!=='edit'&&text!==undefined))throw Error('invalid_decision');
   const old=await get(order);
   if(!old)throw Error('draft_not_found');
   if(old.state!=='pending')return {ok:false,reason:'already_decided',draft:old};
   if(old.revision!==expected)return {ok:false,reason:'stale_revision',draft:old};
   if(hash(old.targets)!==hash(dest))throw Error('destination_changed');
   const version=old.version+1;
   if(version>MAX_VERSION||(action==='edit'&&version===MAX_VERSION))throw Error('revision_limit');
   // The journal is a historical confirmation, not evidence that a refund has
   // not happened since. Production dispatch requires separate fresh validation.
   if(action==='approve'){
     const source=normalizeSource(await repository.getPaid(old.source.paymentId),old.source.paymentId,test);
     if(hash(source)!==hash(old.source))throw Error('order_source_conflict');
   }
   const next=recordFor({test,version,source:old.source,targets:old.targets,text:action==='edit'?message(text):old.text,state:action==='edit'?'pending':action==='approve'?'approved':'rejected',previous:old.revision,at:Math.max(now(),old.at)});
   if(!await repository.insert(order,version,next))return {ok:false,reason:'concurrent_change',draft:await get(order)};
   return {ok:true,draft:next};
 }
 return {ensureDraft,get,decide};
}
module.exports={MAX_VERSION,ledgerKey,sourceKey,createModerationRepository,createModeration};
