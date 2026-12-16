'use strict';
// A message is not proof that a Node isolate has exited. Keep its owner slot
// until actual exit or confirmed termination, including errors and timeouts.
// No extra background timer: the caller's existing deadline owns termination.
function waitForWorkerResult(worker,{timeoutMs,decode,timeoutError,exitError,errorMessage}){
  return new Promise((resolve,reject)=>{
    let settled=false,received=false,value,failure=null;
    const finish=(error)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);
      if(error)reject(error);else resolve(value);
    };
    const timer=setTimeout(()=>{
      failure=failure||timeoutError();
      // A rejected terminate() is not evidence that native I/O has stopped.
      // Keep listening for exit rather than allowing a second isolate.
      Promise.resolve().then(()=>worker.terminate()).then(
        ()=>finish(failure),()=>{}
      );
    },timeoutMs);
    worker.once('message',message=>{
      received=true;
      try{value=decode(message);}catch(error){failure=failure||error;}
    });
    worker.once('error',error=>{
      failure=failure||(errorMessage?errorMessage(error):error);
    });
    worker.once('exit',code=>{
      finish(failure||(!received||code!==0?exitError(code):null));
    });
  });
}
module.exports={waitForWorkerResult};
