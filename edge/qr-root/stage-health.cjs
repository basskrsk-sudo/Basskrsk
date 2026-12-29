'use strict';
// Process liveness ONLY. No production network, payments, or database reads.
// Public TLS validity and origin/routing readiness require staging-check.sh.
const net=require('node:net');
function check(port){
 return new Promise((resolve,reject)=>{
  const socket=net.connect({host:'127.0.0.1',port});
  socket.setTimeout(800);
  socket.once('connect',()=>{socket.destroy();resolve();});
  socket.once('error',reject);
  socket.once('timeout',()=>{socket.destroy();reject(Error('timeout'));});
 });
}
Promise.all([check(8443),check(8787)]).catch(()=>{process.exitCode=1;});
