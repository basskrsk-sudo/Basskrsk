'use strict';
// Temporary copies for SMTP/download do not need to occupy /data.
// Only fully sent/downloaded snapshots leave this ephemeral workspace;
// the production DB and pre-restore safety backups remain persistent.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pipeline}=require('node:stream/promises');

async function createTemporaryBackupWorkspace({ tempRoot = os.tmpdir() } = {}) {
  const root = path.resolve(tempRoot);
  const persistent = path.resolve(process.env.DATA_DIR ||
    path.join(__dirname, '..', 'data'));
  if (root === persistent || root.startsWith(persistent + path.sep)) {
    throw new Error('Backup temporary directory must be outside persistent storage');
  }
  // mkdtemp creates a private directory (0700), so a temporary customer
  // database is not readable by other users on a shared /tmp filesystem.
  const directory = await fs.promises.mkdtemp(path.join(root, 'hm-backup-'));
  return {
    path: path.join(directory, 'snapshot.db'),
    directory,
    cleanup: () => fs.promises.rm(directory, {recursive:true, force:true, maxRetries:2, retryDelay:100}),
  };
}

// The workspace belongs to the request until both the snapshot and any
// response stream finish, even if the browser disconnects before headers.
async function sendTemporaryBackup(res,{createWorkspace=createTemporaryBackupWorkspace,createSnapshot,stamp,log=console.warn}){
  let workspace;
  const controller=new AbortController();
  const {signal}=controller;
  const onClose=()=>controller.abort();
  res.once('close',onClose);
  try{
    if(res.destroyed)return;
    workspace=await createWorkspace();
    if(res.destroyed||signal.aborted)return;
    try{await createSnapshot(workspace.path,signal);}
    catch(error){if(signal.aborted&&error===signal.reason)return;throw error;}
    if(res.destroyed||signal.aborted)return;
    const stat=await fs.promises.stat(workspace.path);
    if(res.destroyed||signal.aborted)return;
    res.writeHead(200,{
      'Content-Type':'application/octet-stream',
      'Content-Length':stat.size,
      'Content-Disposition':`attachment; filename="taiga-backup-${stamp}.db"`,
    });
    await pipeline(fs.createReadStream(workspace.path),res);
  }finally{
    res.removeListener('close',onClose);
    if(workspace){
      try{await workspace.cleanup();}
      catch(error){log('[backup] temporary cleanup:',error.code||'unknown');}
    }
  }
}

module.exports = { createTemporaryBackupWorkspace, sendTemporaryBackup };
