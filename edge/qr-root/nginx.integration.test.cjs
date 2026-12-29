'use strict';
// Actual Nginx TLS with local fixtures only. No live orders or cloud calls.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const https=require('node:https'),net=require('node:net');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {makeServer,MAIN,PAY,GATEWAY}=require('./decision.cjs');
const canonical=new URL(MAIN).hostname,originName='tajga-basskrsk.msk1.amvera.tech';
const product='/p/fixture-point/fixture-product',legacy='/?ref=fixture-point&product=fixture-product';
async function listen(s){await new Promise((resolve,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',resolve);});return s.address().port;}
async function unusedPort(){const s=net.createServer(),p=await listen(s);await new Promise(r=>s.close(r));return p;}
function replaceOnce(s,old,value){assert.equal(s.split(old).length,2,'configuration fixture '+old);return s.replace(old,()=>value);}
function request(port,cert,{method='GET',uri=product,headers={},body}={}){
 return new Promise((resolve,reject)=>{
  const req=https.request({hostname:'127.0.0.1',port,servername:canonical,ca:cert,rejectUnauthorized:true,method,path:uri,
   headers:{Host:canonical,...headers},timeout:5000},res=>{
   const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));res.on('error',reject);
  });
  req.on('timeout',()=>req.destroy(new Error('request timeout')));req.on('error',reject);req.end(body);
 });
}
test('real Nginx TLS: legacy and modern QR, outage fallback, no payment replay',{timeout:45000},async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-qr-nginx-'));
 let nginx,sidecar,origin,exited;
 const errors=[];
 t.after(async()=>{
  if(nginx&&nginx.exitCode===null&&nginx.signalCode===null){nginx.kill('SIGTERM');await exited;}
  for(const s of [sidecar,origin])if(s?.listening){s.closeAllConnections?.();await new Promise(resolve=>s.close(resolve));}
  fs.rmSync(dir,{recursive:true,force:true});
 });
 const certPath=path.join(dir,'cert.pem'),keyPath=path.join(dir,'key.pem');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+canonical,
  '-addext','subjectAltName=DNS:'+canonical+',DNS:'+originName,'-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
 const cert=fs.readFileSync(certPath),key=fs.readFileSync(keyPath);
 let status=200,choices=['main'],gatewayCalls=[],originCalls=[];
 origin=https.createServer({cert,key},(req,res)=>{
  const chunks=[];req.on('data',c=>chunks.push(c));req.on('end',()=>{
   originCalls.push({method:req.method,uri:req.url,headers:req.headers,body:Buffer.concat(chunks).toString()});
   res.writeHead(status,{'Content-Type':'text/plain','X-Accel-Redirect':'/_hm_primary_qr'});res.end('origin fixture');
  });
 });
 const originPort=await listen(origin);
 sidecar=makeServer({fetchImpl:async(url,options)=>{
  gatewayCalls.push({url,options});
  const choice=choices.length>1?choices.shift():choices[0];
  if(choice==='offline')throw Error('fixture gateway offline');
  if(choice==='hold')return new Response(null,{status:503});
  return new Response(null,{status:302,headers:{Location:(choice==='reserve'?PAY:MAIN)+product}});
 }});
 const sidecarPort=await listen(sidecar),edgePort=await unusedPort();
 const incPath=path.join(dir,'primary.inc');
 fs.writeFileSync(incPath,replaceOnce(fs.readFileSync(path.join(__dirname,'primary.inc'),'utf8'),'/etc/ssl/certs/ca-certificates.crt',certPath));
 let conf=fs.readFileSync(path.join(__dirname,'nginx.conf'),'utf8');
 conf=replaceOnce(conf,originName+':443;','127.0.0.1:'+originPort+';');
 conf=replaceOnce(conf,'listen 443 ssl;','listen 127.0.0.1:'+edgePort+' ssl;');
 conf=replaceOnce(conf,'/etc/hm-edge/tls/fullchain.pem',certPath);
 conf=replaceOnce(conf,'/etc/hm-edge/tls/privkey.pem',keyPath);
 assert.equal(conf.split('127.0.0.1:8787').length,3);conf=conf.replaceAll('127.0.0.1:8787','127.0.0.1:'+sidecarPort);
 assert.equal(conf.split('/etc/nginx/hm-edge/primary.inc').length,4);conf=conf.replaceAll('/etc/nginx/hm-edge/primary.inc',incPath);
 const configPath=path.join(dir,'nginx.conf');
 fs.writeFileSync(configPath,'worker_processes 1;\nmaster_process off;\ndaemon off;\npid '+dir+'/nginx.pid;\nerror_log stderr warn;\nevents {worker_connections 128;}\nhttp {\n'+
  ['client_body','proxy','fastcgi','uwsgi','scgi'].map(k=>k+'_temp_path '+dir+'/'+k+';').join('\n')+'\n'+conf+'\n}\n');
 execFileSync('nginx',['-p',dir+'/', '-c',configPath,'-t'],{stdio:'pipe'});
 nginx=spawn('nginx',['-p',dir+'/', '-c',configPath],{stdio:['ignore','ignore','pipe']});
 exited=once(nginx,'exit');nginx.stderr.on('data',x=>{if(errors.length<30)errors.push(x.toString());});
 let ready=false;
 for(let i=0;i<60;i++){
  try{const r=await request(edgePort,cert,{uri:'/api/live'});if(r.status===200){ready=true;break;}}catch{}
  if(nginx.exitCode!==null)break;await new Promise(r=>setTimeout(r,50));
 }
 assert.ok(ready,'Nginx failed to start: '+errors.join(''));
 const reset=(next,code=200)=>{choices=next;status=code;originCalls=[];gatewayCalls=[];};
 const call=opts=>request(edgePort,cert,opts);
 reset(['main']);
 let r=await call({uri:product,headers:{Cookie:'fixture_session=abc','X-HM-Original-Uri':'/evil','X-Forwarded-For':'1.2.3.4'}});
 assert.equal(r.status,200);assert.equal(r.body,'origin fixture');assert.equal(originCalls.length,1);
 assert.equal(originCalls[0].uri,product);assert.equal(originCalls[0].headers.cookie,'fixture_session=abc');
 assert.equal(originCalls[0].headers['x-hm-original-uri'],undefined);assert.equal(originCalls[0].headers['x-forwarded-for'],'127.0.0.1');
 assert.equal(gatewayCalls[0].url,GATEWAY+'/q'+product);assert.equal(gatewayCalls[0].options.headers.Cookie,undefined);
 reset(['main']);
 r=await call({uri:legacy+'&utm_source=label'});assert.equal(r.status,200);
 assert.equal(originCalls.length,1);assert.equal(originCalls[0].uri,legacy+'&utm_source=label');
 reset(['reserve'],503);
 for(const uri of [product,legacy]){r=await call({uri});assert.equal(r.status,302);assert.equal(r.headers.location,PAY+product);assert.match(r.headers['cache-control'],/no-store/);}
 assert.equal(originCalls.length,0);
 reset(['main','reserve'],503);
 r=await call({uri:product});assert.equal(r.status,302,errors.join(''));assert.equal(r.headers.location,PAY+product);
 assert.equal(originCalls.length,1);assert.equal(gatewayCalls.length,2);
 reset(['main'],503);
 r=await call({uri:legacy});assert.equal(r.status,503);assert.match(r.body,/Открыть резервную оплату/);
 assert.equal(r.headers.location,undefined);assert.equal(originCalls.length,1);assert.equal(gatewayCalls.length,2);
 reset(['offline']);
 r=await call({uri:product});assert.equal(r.status,200);assert.equal(originCalls.length,1);
 reset(['hold'],503);
 r=await call({uri:product});assert.equal(r.status,503);assert.match(r.body,/Не платите повторно/);assert.equal(originCalls.length,0);
 reset(['reserve'],503);
 const body=JSON.stringify({fixture:'not a real payment'});
 r=await call({method:'POST',uri:'/api/payments?return=1',body,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}});
 assert.equal(r.status,503);assert.equal(r.headers.location,undefined);assert.equal(originCalls.length,1);
 assert.equal(originCalls[0].method,'POST');assert.equal(originCalls[0].body,body);assert.equal(originCalls[0].uri,'/api/payments?return=1');assert.equal(gatewayCalls.length,0);
 reset(['reserve']);
 r=await call({uri:product+'?payment_return=fixture'});assert.equal(r.status,200);
 assert.equal(originCalls.length,1);assert.equal(originCalls[0].uri,product+'?payment_return=fixture');assert.equal(gatewayCalls.length,0);
 reset(['reserve']);
 r=await call({method:'HEAD',uri:product});assert.equal(r.status,302);assert.equal(r.body,'');assert.equal(r.headers.location,PAY+product);
 reset(['reserve']);
 r=await call({uri:'/_hm_primary_qr'});assert.equal(r.status,404);assert.equal(originCalls.length,0);assert.equal(gatewayCalls.length,0);
});