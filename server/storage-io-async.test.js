'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-salon-snapshot-async-'));
process.env.DATA_DIR=dir;
const db=require('./db');
const {SNAPSHOT_PATH,writeSalonPagesSnapshot}=require('./salon-page-storage');
const code=fs.readFileSync(path.join(__dirname,'routes-products.js'),'utf8');

function setSalon(text){
  db.prepare('UPDATE points SET salon_description=?,salon_page_updated_at=? WHERE id=?')
    .run(text,new Date().toISOString(),'snapshot-async-point');
}
db.prepare("INSERT INTO points(id,name,addr,icon,active,is_hub,salon_tagline,salon_description) VALUES(?,?,?,?,?,0,?,?)")
  .run('snapshot-async-point','Snapshot test salon','Красноярск, тест 1','🐾',1,'Салон','Изначально');

test('insurance snapshots serialize concurrent writes and never block the Node event loop',async()=>{
  const original=fs.promises.writeFile;
  let running=0,peak=0,entered;
  const firstStarted=new Promise(resolve=>entered=resolve);
  fs.promises.writeFile=async function(file,...rest){
    if(String(file).startsWith(SNAPSHOT_PATH)){
      running++;peak=Math.max(peak,running);
      if(running===1)entered();
      await new Promise(resolve=>setTimeout(resolve,30));
      try{return await original.call(this,file,...rest)}
      finally{running--;}
    }
    return original.call(this,file,...rest);
  };
  try {
    setSalon('Версия 1');
    const first=writeSalonPagesSnapshot();
    await firstStarted;
    setSalon('Версия 2');
    const second=writeSalonPagesSnapshot();
    let timerRan=false;
    await new Promise(resolve=>setTimeout(()=>{timerRan=true;resolve();},0));
    assert.equal(timerRan,true,'other requests must keep processing while snapshot is written');
    assert.equal(await first,1);
    assert.equal(await second,1);
    assert.equal(peak,1,'concurrent updates must never write snapshot files simultaneously');
    const json=JSON.parse(await fs.promises.readFile(SNAPSHOT_PATH,'utf8'));
    assert.equal(json.salons.find(s=>s.id==='snapshot-async-point').salon_description,'Версия 2',
      'slow earlier write must not overwrite a newer snapshot');
  }finally {fs.promises.writeFile=original;}
});

test('a failed insurance snapshot does not poison subsequent writes or change SQLite',async()=>{
  const original=fs.promises.writeFile;
  let failOnce=true;
  fs.promises.writeFile=async function(file,...rest){
    if(failOnce && String(file).startsWith(SNAPSHOT_PATH)){
      failOnce=false;throw new Error('Simulated persistent storage hiccup');
    }
    return original.call(this,file,...rest);
  };
  try {
    setSalon('После сбоя');
    await assert.rejects(writeSalonPagesSnapshot(),/Simulated persistent storage hiccup/);
    await writeSalonPagesSnapshot();
    const json=JSON.parse(await fs.promises.readFile(SNAPSHOT_PATH,'utf8'));
    assert.equal(json.salons[0].salon_description,'После сбоя');
    assert.equal(db.prepare('SELECT salon_description FROM points WHERE id=?')
      .get('snapshot-async-point').salon_description,'После сбоя');
  }finally {fs.promises.writeFile=original;}
});

test('upload and salon mutation endpoints contain no blocking filesystem calls',()=>{
  assert.doesNotMatch(code,/fs\.(?:writeFile|readFile|unlink|rename|mkdir|stat|exists)Sync\(/);
  assert.match(code,/router\.put\('\/api\/points\/:id\/salon-page', async/);
  assert.match(code,/await writeSalonPagesSnapshot\(\)/);
  const converter=fs.readFileSync(path.join(__dirname,'image-converter.js'),'utf8');
  assert.equal((code.match(/await storeUploadedImage\(buffer,/g)||[]).length,2,
    'both upload endpoints must delegate to the asynchronous workspace');
  assert.doesNotMatch(converter,/\bfs\.(?:writeFile|readFile|unlink|rename|mkdir|stat|exists|open|copyFile|mkdtemp|rm)Sync\(/);
  assert.match(converter,/await fs\.writeFile\(source,buffer,/);
  assert.match(converter,/await fs\.copyFile\(source,stage,constants\.COPYFILE_EXCL\)/);
  assert.match(converter,/await fs\.rename\(stage,destination\)/);
  assert.match(converter,/await fs\.rm\(workspace,\{recursive:true,force:true\}\)/);
  assert.match(code,/The authoritative DB write succeeded/);
});

test('deployment markers use atomic async filesystem I/O and keep the previous version until rename',async()=>{
  const {readJson,writeNotificationMarker}=require('./deployment-notification');
  const marker=path.join(dir,'test-deploy-marker.json');
  await writeNotificationMarker(marker,{build_id:'before'});
  const original=fs.promises.rename;
  let entered,release;
  const ready=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  fs.promises.rename=async function(from,to){
    if(to===marker){entered();await gate;}
    return original.call(this,from,to);
  };
  let task;
  try{
    task=writeNotificationMarker(marker,{build_id:'after'});
    await ready;
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(await readJson(marker),{build_id:'before'});
    release();
    await task;
    assert.deepEqual(await readJson(marker),{build_id:'after'});
  }finally{release();if(task)await task.catch(()=>{});fs.promises.rename=original;}
  for(const file of ['expense-documents.js','deployment-notification.js']){
    const source=fs.readFileSync(path.join(__dirname,file),'utf8');
    assert.doesNotMatch(source,/fs\.(?:writeFile|readFile|unlink|rename|mkdir|stat|exists|open)Sync\(/,file);
  }
});
