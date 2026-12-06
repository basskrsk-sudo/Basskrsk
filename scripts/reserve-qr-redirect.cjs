'use strict';
// Separate incident-only router: never receives payment credentials or changes
// order state. Deploy and test on the generated gateway URL before any DNS switch.
const target=new URL('https://pay.хвостмаркет.рф').origin;
function reply(statusCode,body='',headers={}){
 return {statusCode,headers:{'Cache-Control':'no-store, max-age=0','Content-Type':'text/plain; charset=utf-8','Referrer-Policy':'no-referrer',...headers},body};
}
const unavailable=()=>reply(503,'Основной сервис временно недоступен. Не повторяйте уже начатую оплату.',{'Retry-After':'60'});
const redirect=path=>reply(302,'',{Location:target+path});
const pointId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
function productId(v){
 return typeof v==='string'&&v.length>0&&v.length<=128&&v!=='.'&&v!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f]/u.test(v);
}
function getPath(event){
 if(typeof event.path!=='string'||event.path.length>1024||!event.path.startsWith('/'))return null;
 const parts=event.path.split('/');
 if(parts.length>2&&parts.at(-1)==='')parts.pop();
 try{return parts.map(decodeURIComponent);}catch{return null;}
}
function route(event,enabled){
 if(!enabled)return unavailable();
 if(!['GET','HEAD'].includes(event?.httpMethod))return unavailable();
 const parts=getPath(event);
 if(!parts)return reply(400,'Некорректный QR-код');
 const q=event.queryStringParameters||{};
 const multi=event.multiValueQueryStringParameters||{};
 // Never forward arbitrary query strings, tokens, personal data or callback parameters.
 if(Object.keys(multi).some(k=>!Array.isArray(multi[k])||multi[k].length!==1||multi[k][0]!==q[k]))return reply(400,'Некорректные параметры');
 const keys=Object.keys(q);
 if(parts.length===2&&parts[1]===''){
   if(!keys.length)return redirect('/');
   if(keys.length===2&&pointId(q.ref)&&productId(q.product)&&keys.includes('ref')&&keys.includes('product'))return redirect('/p/'+encodeURIComponent(q.ref)+'/'+encodeURIComponent(q.product));
   return unavailable();
 }
 if(keys.length)return unavailable();
 if(parts.length===4&&parts[1]==='p'&&pointId(parts[2])&&productId(parts[3]))return redirect('/p/'+encodeURIComponent(parts[2])+'/'+encodeURIComponent(parts[3]));
 if(parts.length===3&&parts[1]==='point'&&pointId(parts[2]))return redirect('/point/'+encodeURIComponent(parts[2]));
 return unavailable();
}
exports.route=route;
exports.handler=async event=>route(event,process.env.RESERVE_QR_REDIRECT_ENABLED==='1');
function gateway(functionId,serviceAccount){
 if(![functionId,serviceAccount].every(x=>typeof x==='string'&&/^[a-z0-9]{20}$/.test(x)))throw Error('Provide verified function and invoker IDs');
 const operation=(pathParam=false)=>({
   ...(pathParam?{parameters:[{name:'rest',in:'path',required:true,schema:{type:'string'}}]}:{}),
   responses:{'302':{description:'Temporary QR redirect'},'400':{description:'Invalid QR'},'503':{description:'Unavailable; do not retry payment'}},
   'x-yc-apigateway-integration':{type:'cloud_functions',function_id:functionId,tag:'qr-redirect',service_account_id:serviceAccount,payload_format_version:'1.0'}
 });
 return {openapi:'3.0.0',info:{title:'HvostMarket incident QR redirect',version:'1.0.0'},paths:{'/':{'x-yc-apigateway-any-method':operation()},'/{rest+}':{'x-yc-apigateway-any-method':operation(true)}}};
}
exports.gateway=gateway;
if(require.main===module){
 if(process.argv[2]!=='--gateway')throw Error('Use --gateway FUNCTION_ID INVOKER_ACCOUNT_ID');
 console.log(JSON.stringify(gateway(process.argv[3],process.argv[4]),null,2));
}
