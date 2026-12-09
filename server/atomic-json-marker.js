'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');

// Use the existing directory on the normal path. Only repair a missing
// directory after ENOENT. Rename consumes the temporary file, so a successful
// write needs no subsequent unlink against persistent storage.
async function writeAtomicJson(file,record,{io=fs}={}){
  const payload=JSON.stringify(record);
  const temporary=file+'.tmp-'+process.pid+'-'+randomUUID();
  let renamed=false,mayOwnTemporary=true;
  const write=()=>io.writeFile(temporary,payload,{flag:'wx',mode:0o600});
  try{
    try{await write();}
    catch(error){
      if(error.code!=='ENOENT')throw error;
      await io.mkdir(path.dirname(file),{recursive:true});
      await write();
    }
    await io.rename(temporary,file);
    renamed=true;
  }catch(error){
    if(error.code==='EEXIST')mayOwnTemporary=false;
    throw error;
  }finally{
    if(!renamed&&mayOwnTemporary){
      try{await io.unlink(temporary);}
      catch(error){if(error.code!=='ENOENT')console.warn('Service marker cleanup:',error.code||'error');}
    }
  }
}
module.exports={writeAtomicJson};
