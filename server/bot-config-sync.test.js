'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REFRESH_MS, createBotConfigSync, configFingerprint, retryAfterSeconds,
  planConfigSync } = require('./bot-config-sync');

test('unchanged configuration is not resent on each restart but refreshes after a day', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bot-cache-'));
  let now = 1000;
  const gate = () => createBotConfigSync('telegram-profile', { name: 'ХвостМаркет', commands: ['start'] },
    { dataDir: dir, now: () => now });
  assert.equal((await gate().check()).sync, true);
  assert.equal(await gate().succeeded(), true);
  assert.equal((await gate().check()).reason, 'unchanged');
  now += 10000;
  assert.equal((await gate().check()).sync, false);
  now += REFRESH_MS;
  assert.equal((await gate().check()).sync, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('changed configuration is sent even within cache TTL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bot-change-'));
  const opts = { dataDir: dir, now: () => 100000 };
  await createBotConfigSync('max-commands', ['start'], opts).succeeded();
  assert.equal((await createBotConfigSync('max-commands', ['start'], opts).check()).sync, false);
  assert.equal((await createBotConfigSync('max-commands', ['start', 'stock'], opts).check()).sync, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('Telegram 429 retry_after is preserved across restarts and overrides transient retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bot-429-'));
  let now = 100000;
  const gate = () => createBotConfigSync('telegram-profile', { menu: ['help'] },
    { dataDir: dir, now: () => now });
  assert.equal(await gate().failed([{ message: 'Too Many Requests: retry after 82631' }]), 82631000);
  now += 60 * 60 * 1000;
  assert.equal((await gate().check()).reason, 'cooldown');
  assert.equal((await gate().check()).sync, false);
  now += 82631000;
  assert.equal((await gate().check()).sync, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('cache fingerprints are stable without including token details', () => {
  assert.equal(configFingerprint({ a: 1 }), configFingerprint({ a: 1 }));
  assert.notEqual(configFingerprint({ a: 1 }), configFingerprint({ a: 2 }));
  assert.equal(retryAfterSeconds({ parameters: { retry_after: 12 } }), 12);
  assert.equal(planConfigSync({ fingerprint: 'a', success_at: 100 }, 'a', 200).reason, 'unchanged');
});


test('atomic marker uses only write and rename on the normal path, creates directories only if missing',async()=>{
  const {writeAtomicJson}=require('./atomic-json-marker');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-atomic-marker-'));
  const calls=[];
  const io=Object.fromEntries(['writeFile','rename','mkdir','unlink'].map(method=>[method,async(...args)=>{
    calls.push(method);
    return fs.promises[method](...args);
  }]));
  try{
    const file=path.join(dir,'marker.json');
    await writeAtomicJson(file,{state:'first'},{io});
    assert.deepEqual(calls,['writeFile','rename']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{state:'first'});
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    calls.length=0;
    await writeAtomicJson(file,{state:'second'},{io});
    assert.deepEqual(calls,['writeFile','rename']);
    assert.deepEqual(fs.readdirSync(dir),['marker.json']);
    calls.length=0;
    const nested=path.join(dir,'new','marker.json');
    await writeAtomicJson(nested,{ok:true},{io});
    assert.deepEqual(calls,['writeFile','mkdir','writeFile','rename']);
    assert.deepEqual(JSON.parse(fs.readFileSync(nested,'utf8')),{ok:true});
    const broken={...io,rename:async()=>{throw Object.assign(Error('rename failed'),{code:'EIO'});}};
    calls.length=0;
    await assert.rejects(writeAtomicJson(file,{state:'broken'},{io:broken}),/rename failed/);
    assert.deepEqual(calls,['writeFile','unlink']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{state:'second'});
    assert.deepEqual(fs.readdirSync(dir).sort(),['marker.json','new']);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('bot configuration reads are asynchronous, concurrent checks share one read and subsequent checks stay fresh',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-async-bot-marker-'));
  let release,reads=0;
  try{
    const io={
      readFile:async(...args)=>{
        reads++;
        if(reads===1)await new Promise(resolve=>{release=resolve;});
        return fs.promises.readFile(...args);
      },
      writeFile:fs.promises.writeFile,rename:fs.promises.rename,
      mkdir:fs.promises.mkdir,unlink:fs.promises.unlink
    };
    const sync=createBotConfigSync('telegram-profile',{name:'test'},{dataDir:dir,now:()=>1000,io});
    let finished=false;
    const first=sync.check().then(result=>{finished=true;return result;});
    const second=sync.check();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,1);
    assert.equal(finished,false);
    release();
    const [a,b]=await Promise.all([first,second]);
    assert.deepEqual(a,b);assert.equal(a.sync,true);
    assert.equal(await sync.succeeded(),true);
    assert.equal((await sync.check()).reason,'unchanged');
    assert.equal(reads,2);
    const file=path.join(dir,'bot-config-telegram-profile.json');
    assert.ok(!fs.readFileSync(file,'utf8').includes('test'));
    fs.unlinkSync(file);
    assert.equal((await sync.check()).sync,true,'a removed or replaced marker must not be cached indefinitely');
    assert.equal(reads,3);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('Telegram menu retries reuse the known cooldown and both bots await marker persistence',()=>{
  const telegram=fs.readFileSync(path.join(__dirname,'telegram-login-poller.js'),'utf8');
  const max=fs.readFileSync(path.join(__dirname,'max-bot.js'),'utf8');
  assert.match(telegram,/if \(plan.reason === 'cooldown'\) await scheduleBotMenuRetry\(plan.waitMs\)/);
  assert.match(telegram,/const waitMs=await botProfileSync.failed\(/);
  assert.match(telegram,/await scheduleBotMenuRetry\(waitMs\)/);
  assert.match(telegram,/await botProfileSync.succeeded\(\)/);
  assert.match(max,/const plan = await maxCommandSync.check\(\)/);
  assert.match(max,/await maxCommandSync.succeeded\(\)/);
  assert.match(max,/await maxCommandSync.failed\(\[error\]\)/);
});
