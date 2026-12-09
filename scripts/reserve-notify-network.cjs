'use strict';
// Fixed public provider endpoints. Never accepts a URL or attaches credentials.
// Only DNS/TCP/TLS/HTTP status; no addresses, certificates, bodies or headers.
const dns=require('node:dns').promises;
const net=require('node:net');
const tls=require('node:tls');
const https=require('node:https');
const HOSTS=Object.freeze({telegram:'api.telegram.org',max:'platform-api2.max.ru'});
const TIMEOUT=3500;
const CODES=new Set(['ENOTFOUND','EAI_AGAIN','ENODATA','ETIMEDOUT','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','CERT_HAS_EXPIRED','ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);
function failure(error){return error?.name==='TimeoutError'?'timeout':CODES.has(error?.code)?error.code:'network_error';}
function deadline(p,ms=TIMEOUT){
 let timer;
 return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('Timeout'),{name:'TimeoutError'})),ms);})]).finally(()=>clearTimeout(timer));
}
function socketCheck(address,host,secure){
 return new Promise((resolve,reject)=>{
  const opts={host:address,port:443,family:4};
  let sock,done=false,timer;
  const finish=err=>{if(done)return;done=true;clearTimeout(timer);sock?.destroy();err?reject(err):resolve(true);};
  sock=secure?tls.connect({...opts,servername:host,rejectUnauthorized:true}):net.connect(opts);
  sock.once(secure?'secureConnect':'connect',()=>finish());
  sock.once('error',finish);
  timer=setTimeout(()=>finish(Object.assign(Error('Timeout'),{name:'TimeoutError'})),TIMEOUT);
 });
}
function requestRoot(address,host){
 return new Promise((resolve,reject)=>{
  let done=false,timer,req;
  const finish=(err,status)=>{if(done)return;done=true;clearTimeout(timer);req?.destroy();err?reject(err):resolve(status);};
  req=https.request({hostname:host,port:443,path:'/',method:'GET',servername:host,family:4,rejectUnauthorized:true,agent:false,lookup:(_hostname,opts,cb)=>opts?.all?cb(null,[{address,family:4}]):cb(null,address,4)},res=>{
   // Any HTTP status means the endpoint answered. Never follow redirects.
   finish(null,res.statusCode);
   res.destroy();
  });
  req.once('error',finish);
  timer=setTimeout(()=>finish(Object.assign(Error('Timeout'),{name:'TimeoutError'})),TIMEOUT);
  req.end();
 });
}
async function probe(host,{lookup=host=>dns.lookup(host,{family:4}),connect=socketCheck,http=requestRoot,now=Date.now}={}){
 const result={dns:'not_run',tcp:'not_run',tls:'not_run',http:'not_run'};
 async function stage(key,fn){
  const started=now();
  try{const value=await deadline(Promise.resolve().then(fn));result[key]='ok';result[key+'Ms']=Math.max(0,now()-started);return value;}
  catch(e){result[key]=failure(e);result[key+'Ms']=Math.max(0,now()-started);return null;}
 }
 const ip=await stage('dns',async()=>{const r=await lookup(host);if(net.isIP(r?.address)!==4)throw Error('Missing IPv4');return r.address;});
 if(!ip)return result;
 if(!await stage('tcp',()=>connect(ip,host,false)))return result;
 if(!await stage('tls',()=>connect(ip,host,true)))return result;
 const status=await stage('http',async()=>{const n=await http(ip,host);if(!Number.isInteger(n)||n<100||n>599)throw Error('Invalid HTTP status');return n;});
 if(status!==null)result.httpStatus=status;
 return result;
}
async function diagnose(deps){
 const [telegram,max]=await Promise.all([probe(HOSTS.telegram,deps),probe(HOSTS.max,deps)]);
 return {telegram,max,ipv4Only:true,credentialsSent:false};
}
module.exports={diagnose,probe};
