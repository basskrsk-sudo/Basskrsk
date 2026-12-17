'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const read=file=>fs.readFileSync(path.join(root,file),'utf8');
function harness(){
  const timers=new Map(),docCallbacks=new Map(),pageCallbacks=new Map();
  let tickTime=0,nextId=0;
  const on=(map,key,cb)=>{if(!map.has(key))map.set(key,new Set());map.get(key).add(cb)};
  const off=(map,key,cb)=>map.get(key)?.delete(cb);
  const doc={hidden:false,
    addEventListener:(k,cb)=>on(docCallbacks,k,cb),
    removeEventListener:(k,cb)=>off(docCallbacks,k,cb)};
  const win={addEventListener:(k,cb)=>on(pageCallbacks,k,cb),
    removeEventListener:(k,cb)=>off(pageCallbacks,k,cb)};
  const setTimer=(cb,ms)=>{const id=++nextId;timers.set(id,{cb,ms});return id};
  const clearTimer=id=>timers.delete(id);
  vm.runInNewContext(read('public/telegram-login-polling.js'),{
    window:win,document:doc,setTimeout:setTimer,clearTimeout:clearTimer,
    Date:{now:()=>tickTime},console,
  });
  const flush=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve()};
  return {
    poll:win.HvostTelegramLoginPolling,
    doc,timers,now:()=>tickTime,
    advance:async(ms)=>{
      tickTime+=ms;
      const snapshot=[...timers.entries()].filter(([,t])=>t.ms<=ms);
      for(const [id,t] of snapshot){timers.delete(id);t.cb();}
      await flush();
    },
    show:()=>{doc.hidden=false;for(const cb of docCallbacks.get('visibilitychange')||[])cb()},
    hide:()=>{doc.hidden=true;for(const cb of docCallbacks.get('visibilitychange')||[])cb()},
    pageShow:()=>{for(const cb of pageCallbacks.get('pageshow')||[])cb()},
  };
}
test('shared Telegram polling stops after five minutes even after a hidden tab',async()=>{
  // A fake event loop verifies no network work while the tab is hidden.
  const x=harness();let count=0,expiredCount=0;
  x.poll.start({check:async()=>{count++;return null},onExpired:()=>expiredCount++,
    now:x.now,document:x.doc});
  await x.advance(0);
  assert.equal(count,1);
  x.hide();
  assert.equal(x.timers.size,0,'background tabs must have no polling timer');
  await x.advance(5*60*1000+1000);
  assert.equal(count,1,'hidden tab must not hit the server');
  x.show();
  assert.equal(expiredCount,1);
  assert.equal(x.timers.size,0);
});
test('a verified session cancels timers, no duplicate checks and no stale events',async()=>{
  const h=harness();let count=0,success=0;
  h.poll.start({check:async()=>{count++;return {done:true,data:'session'}},
    onSuccess:data=>{assert.equal(data,'session');success++},now:h.now});
  await h.advance(0);
  assert.equal(count,1);
  assert.equal(success,1);
  assert.equal(h.timers.size,0);
  h.pageShow();
  await h.advance(4000);
  assert.equal(count,1,'resolved login cannot restart after pageshow');
});
test('customer, checkout, groomer and manager share the bounded login poller',()=>{
  for(const file of ['public/index.html','public/taiga-groomer.html','public/taiga-manager.html','public/p.html']){
    const html=read(file);
    assert.match(html,/telegram-login-polling\.js\?v=1/);
    assert.match(html,/HvostTelegramLoginPolling\.start\(/);
  }
  const index=read('public/index.html');
  assert.match(index,/function pollCheckoutTelegramConnection/);
  assert.doesNotMatch(index,/telegramPollTimer = setInterval/);
  assert.doesNotMatch(index,/checkoutTelegramPollTimer = setInterval/);
  assert.doesNotMatch(read('public/taiga-groomer.html'),/partnerTgPollTimer = setInterval/);
  assert.doesNotMatch(read('public/taiga-manager.html'),/mgrTgPollTimer = setInterval/);
  assert.match(read('public/taiga-groomer.html'),/submitTelegramCode/);
  assert.match(read('public/taiga-manager.html'),/submitTelegramCode/);
});

test('repeated QR notification network errors cannot continue beyond the five-minute deadline',async()=>{
  const h=harness();let count=0,expired=0;
  h.poll.start({check:async()=>{count++;throw Error('offline');},onExpired:()=>expired++,now:h.now});
  await h.advance(0);
  for(let i=0;i<15;i++)await h.advance(2000);
  for(let i=0;i<54;i++)await h.advance(5000);
  assert.equal(count,69);
  assert.equal(expired,1);
  assert.equal(h.timers.size,0);
  h.pageShow();
  await h.advance(10000);
  assert.equal(count,69);
});
test('QR success notifications use the bounded poller and cancel previous screen callbacks',()=>{
  const html=read('public/p.html');
  const start=html.indexOf('async function connectSuccessChannel(');
  const end=html.indexOf('var QR_RETURN_CHECK_RUNNING',start);
  assert.ok(start>=0&&end>start);
  const fn=html.slice(start,end);
  assert.match(fn,/HvostTelegramLoginPolling\.start\(/);
  assert.match(fn,/cache:'no-store'/);
  assert.match(fn,/onExpired:function\(\)/);
  assert.doesNotMatch(fn,/setInterval\(/);
  assert.match(html,/successNotificationGeneration\+\+;/);
  assert.match(html,/Object\.values\(successChannelPolls\)\.forEach/);
});

test('adaptive visible polling limits a ten-minute MAX login to 129 requests and resumes immediately after hiding',async()=>{
  const h=harness();let count=0,expired=0;
  h.poll.start({waitMs:600000,check:async()=>{count++;return null},onExpired:()=>expired++,now:h.now});
  await h.advance(0);
  for(let i=0;i<15;i++)await h.advance(2000);
  assert.equal(count,16);
  await h.advance(5000);assert.equal(count,17);
  for(let i=0;i<113;i++)await h.advance(5000);
  assert.equal(count,129);assert.equal(expired,1);assert.equal(h.timers.size,0);

  const v=harness();let visible=0;
  v.poll.start({check:async()=>{visible++;return null},now:v.now});
  await v.advance(0);
  v.hide();await v.advance(60000);assert.equal(visible,1);
  v.show();await v.advance(0);assert.equal(visible,2);
});
test('a slow read never starts another login request while it is outstanding',async()=>{
  const h=harness();let count=0,resolve;
  const handle=h.poll.start({check:()=>{count++;return new Promise(r=>{resolve=r;})},now:h.now});
  await h.advance(0);assert.equal(count,1);
  await h.advance(10000);h.pageShow();h.hide();h.show();
  await h.advance(10000);assert.equal(count,1);
  resolve(null);await h.advance(0);await h.advance(2000);
  assert.equal(count,2);handle.stop();
  resolve({done:true,data:'obsolete'});await h.advance(10000);
  assert.equal(count,2);assert.equal(h.timers.size,0);
});
test('all MAX customer and connection-card reads use the bounded visibility-aware helper',()=>{
  const index=read('public/index.html');
  assert.match(index,/maxPollTimer = window\.HvostTelegramLoginPolling\.start\(/);
  assert.match(index,/checkoutMaxPollTimer = window\.HvostTelegramLoginPolling\.start\(/);
  assert.doesNotMatch(index,/(?:maxPollTimer|checkoutMaxPollTimer)\s*=\s*setInterval/);
  assert.doesNotMatch(index,/clearInterval\((?:maxPollTimer|checkoutMaxPollTimer)\)/);
  for(const name of ['max','telegram']){
    const js=read('public/'+name+'-connect.js');
    assert.match(js,/HvostTelegramLoginPolling\.start\(/);
    assert.match(js,/cache:'no-store', signal/);
    assert.doesNotMatch(js,/setTimeout\(|setInterval\(/);
    assert.match(js,/container\.contains\(button\)/);
  }
  for(const page of ['taiga-admin','taiga-owner','taiga-manager','taiga-groomer']){
    const html=read('public/'+page+'.html');
    assert.match(html,/telegram-login-polling\.js/);
  }
});
