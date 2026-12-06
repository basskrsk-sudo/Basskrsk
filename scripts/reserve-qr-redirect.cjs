'use strict';
// Separate incident-only router: never receives payment credentials or changes
// order state. Deploy and test on the generated gateway URL before any DNS switch.
const target=new URL('https://pay.хвостмаркет.рф').origin;
function reply(statusCode,body='',headers={}){
 return {statusCode,headers:{'Cache-Control':'no-store, max-age=0','Content-Type':'text/plain; charset=utf-8','Referrer-Policy':'no-referrer',...headers},body};
}
// Diagnostic reasons are fixed strings: never echo request headers, tokens or query values.
const unavailable=reason=>reply(503,'Основной сервис временно недоступен. Не повторяйте уже начатую оплату.\nКод: '+reason,{'Retry-After':'60','X-Reserve-Route-Result':reason});
const redirect=path=>reply(302,'',{Location:target+path});
const pointId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v);
function productId(v){
 return typeof v==='string'&&v.length>0&&v.length<=128&&v!=='.'&&v!=='..'&&!/[\s/\\?#%\u0000-\u001f\u007f]/u.test(v);
}
function getPath(path){
 if(typeof path!=='string'||path.length>1024||!path.startsWith('/')||/[?#\\]/.test(path))return null;
 const parts=path.split('/');
 if(parts.length>2&&parts.at(-1)==='')parts.pop();
 try{return parts.map(decodeURIComponent);}catch{return null;}
}
function route(event,enabled){
 if(!enabled)return unavailable('router-disabled');
 if(!event||typeof event!=='object')return unavailable('event-format');
 // API Gateway v1, legacy v0.1 and v2 have different request shapes.
 // Only the actual request path is used; never the templated resource path.
 const methods=[event.httpMethod,event.requestContext?.httpMethod,event.requestContext?.http?.method].filter(v=>v!=null);
 if(!methods.length||methods.some(m=>m!==methods[0])||!['GET','HEAD'].includes(methods[0]))return unavailable('method');
 const path=event.version==='2.0'?event.rawPath:event.url??event.path??event.rawPath;
 const parts=getPath(path);
 if(!parts)return reply(400,'Некорректный QR-код. Код: path');
 const q=event.queryStringParameters??{};
 const multi=event.multiValueQueryStringParameters??{};
 const dictionary=v=>v&&typeof v==='object'&&!Array.isArray(v);
 if(!dictionary(q)||!dictionary(multi))return reply(400,'Некорректные параметры. Код: query-format');
 if(Object.keys(multi).some(k=>!Array.isArray(multi[k])||multi[k].length!==1||multi[k][0]!==q[k]))return reply(400,'Некорректные параметры. Код: query-duplicate');
 const keys=Object.keys(q);
 if(event.version==='2.0'||event.rawQueryString!=null){
   if(typeof event.rawQueryString!=='string'||event.rawQueryString.length>1024)return reply(400,'Некорректные параметры. Код: raw-query');
   const raw=new URLSearchParams(event.rawQueryString);
   if([...raw.keys()].length!==keys.length||keys.some(k=>raw.getAll(k).length!==1||raw.get(k)!==q[k]))return reply(400,'Некорректные параметры. Код: query-mismatch');
 }
 // Never forward arbitrary query strings, tokens, personal data or callback parameters.
 if(parts.length===2&&parts[1]===''){
   if(!keys.length)return redirect('/');
   if(keys.length===2&&pointId(q.ref)&&productId(q.product)&&keys.includes('ref')&&keys.includes('product'))return redirect('/p/'+encodeURIComponent(q.ref)+'/'+encodeURIComponent(q.product));
   return unavailable('root-query');
 }
 if(keys.length)return unavailable('path-query');
 if(parts.length===4&&parts[1]==='p'&&pointId(parts[2])&&productId(parts[3]))return redirect('/p/'+encodeURIComponent(parts[2])+'/'+encodeURIComponent(parts[3]));
 if(parts.length===3&&parts[1]==='point'&&pointId(parts[2]))return redirect('/point/'+encodeURIComponent(parts[2]));
 return unavailable('route');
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
