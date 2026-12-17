'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hvost-telegram-command-menu-'));
process.env.TG_TOKEN = 'fake-token-for-menu-checks';
const db = require('./db');
const poller = require('./telegram-login-poller');

const scopes = [
  { scope: { type: 'default' } },
  { scope: { type: 'all_private_chats' } },
  { scope: { type: 'all_private_chats' }, language_code: 'ru' },
];
const menuKey = body => JSON.stringify([body.scope || {type:'default'}, body.language_code || '']);
const stored = new Map();
const requests = [];
let brokenScope = '';
const originalFetch = global.fetch;

global.fetch = async (url, init = {}) => {
  const method = String(url).split('/').pop();
  const body = init.body ? JSON.parse(init.body) : {};
  requests.push({method,body});
  if (method === 'setMyCommands') {
    stored.set(menuKey(body), body.commands);
  }
  const result = method === 'getMyCommands'
    ? (menuKey(body) === brokenScope ? [{command:'2gis',description:'Old cached menu'}] :
        stored.get(menuKey(body)) || [])
    : true;
  return {ok:true,status:200,json:async()=>({ok:true,result})};
};

test('command menu is published and verified for default, all private, and Russian private scopes',async()=>{
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='contact'));
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='support'));
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='ownerpdf'));
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='taskpdf'));
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='edit'));
  assert.equal(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command.startsWith('news')),false);
  assert.ok(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='2gis'));
  assert.equal(poller.TELEGRAM_BOT_COMMANDS.some(c=>c.command==='syncmenu'),false,
    'the admin-only diagnostic command should remain hidden');
  const result=await poller.configureBotProfile();
  assert.equal(result.ok,true,JSON.stringify(result));
  const sets=requests.filter(x=>x.method==='setMyCommands');
  const gets=requests.filter(x=>x.method==='getMyCommands');
  assert.equal(sets.length,3);
  assert.equal(gets.length,3);
  for(const spec of scopes) {
    const key=menuKey(spec);
    const posted=sets.find(x=>menuKey(x.body)===key);
    const verified=gets.find(x=>menuKey(x.body)===key);
    assert.ok(posted,'missing setMyCommands '+key);
    assert.ok(verified,'missing getMyCommands '+key);
    const names=posted.body.commands.map(c=>c.command);
    assert.ok(names.includes('contact'),key);
    assert.ok(names.includes('ownerpdf'),key);
    assert.equal(names.indexOf('ownerpdf'),names.indexOf('taskpdf')+1);
    assert.equal(names.indexOf('contact'),names.indexOf('2gis')+1);
    assert.deepEqual(stored.get(key),poller.TELEGRAM_BOT_COMMANDS);
  }
});

test('a stale Russian-private menu is reported rather than silently marked as updated',async()=>{
  brokenScope=menuKey(scopes[2]);
  const result=await poller.syncTelegramBotCommands();
  assert.equal(result.ok,false);
  assert.deepEqual(result.failed,['private_ru']);
  brokenScope='';
  const fixed=await poller.syncTelegramBotCommands();
  assert.equal(fixed.ok,true);
});

test('linked administrator can use hidden /syncmenu and receives verified result',async()=>{
  db.prepare("INSERT INTO admins (login,password_hash,role,active,telegram_chat_id) VALUES (?,?,?,?,?)")
    .run('telegram-menu-admin','hash','super',1,'9188801');
  const countBefore=requests.filter(x=>x.method==='setMyCommands').length;
  await poller.processUpdate({message:{
    chat:{type:'private',id:9188801},
    from:{id:9188801},
    text:'/syncmenu',
  }});
  assert.equal(requests.filter(x=>x.method==='setMyCommands').length-countBefore,3);
  const reply=requests.findLast(x=>x.method==='sendMessage');
  assert.match(reply.body.text,/Меню команд Telegram обновлено/);
  assert.match(reply.body.text,/\/contact/);
  assert.match(reply.body.text,/\/ownerpdf/);
});

test('unknown account and spoofed sender cannot resync Telegram menu',async()=>{
  for(const info of [
    {chat:9188811,from:9188811},
    {chat:9188801,from:9188811},
  ]) {
    const before=requests.filter(x=>x.method==='setMyCommands').length;
    await poller.processUpdate({message:{
      chat:{type:'private',id:info.chat},from:{id:info.from},text:'/syncmenu',
    }});
    const reply=requests.findLast(x=>x.method==='sendMessage');
    assert.match(reply.body.text,/только привязанный администратор/);
    assert.equal(requests.filter(x=>x.method==='setMyCommands').length,before);
  }
});

test('public /start app link opens Telegram Mini App, not website login token processing', async () => {
  const before = requests.length;
  await poller.processUpdate({ message: {
    chat: { type: 'private', id: 9188833 },
    from: { id: 9188833 },
    text: '/start app',
  }});
  const replies = requests.slice(before).filter(x => x.method === 'sendMessage');
  assert.equal(replies.length, 1);
  const action = replies[0].body.reply_markup.inline_keyboard[0][0];
  assert.equal(action.text, '🐾 Открыть ХвостМаркет');
  const launch = new URL(action.web_app.url);
  assert.equal(launch.origin, new URL('https://хвостмаркет.рф').origin);
  assert.equal(launch.pathname, '/miniapp.html');
  assert.match(launch.searchParams.get('launch'), /^[0-9a-f]{24}$/);
  assert.equal(action.web_app.url.startsWith('https://хвостмаркет.рф/'), true);
  assert.match(replies[0].body.text, /кабинет грумера/);
});

test('linked admin can issue and inspect launch diagnostics; unknown users cannot',async()=>{
  for(const chat of [9188811,9188801]){
    await poller.processUpdate({message:{chat:{type:'private',id:chat},from:{id:chat},text:'/appdiag'}});
    const reply=requests.findLast(x=>x.method==='sendMessage');
    if(chat===9188811){
      assert.match(reply.body.text,/только привязанному администратору/);
      assert.equal(reply.body.reply_markup,undefined);
    }else{
      const buttons=reply.body.reply_markup.inline_keyboard;
      const a=new URL(buttons[0][0].web_app.url);
      const b=new URL(buttons[1][0].web_app.url);
      assert.match(a.pathname,/^\/miniapp-probe\/[a-f0-9]{24}$/);
      const code=a.pathname.split('/').pop();
      assert.equal(b.searchParams.get('probe'),code);
      const c=new URL(buttons[2][0].web_app.url);
      assert.equal(c.origin,'https://tajga-basskrsk.msk1.amvera.tech');
      assert.equal(c.pathname,a.pathname+'/alternate');
      assert.equal(buttons.length,5);
      assert.equal(buttons[3][0].web_app.url,'https://basskrsk-sudo.github.io/Basskrsk/');
      assert.equal(buttons[4][0].url,buttons[3][0].web_app.url);
      assert.equal(buttons[4][0].web_app,undefined);
      await poller.processUpdate({message:{chat:{type:'private',id:chat},from:{id:chat},text:'/appdiag '+code}});
      assert.match(requests.findLast(x=>x.method==='sendMessage').body.text,/▫️ Тестовый HTML: запрос дошёл/);
    }
  }
});
test.after(()=>{global.fetch=originalFetch});


test('server Telegram polling slows only unusually fast empty replies and backs off on errors',async()=>{
  const {nextTelegramPollDelay,runTelegramPollLoop}=poller;
  assert.deepEqual(nextTelegramPollDelay({ok:true,empty:true},25),{failures:0,delayMs:975});
  assert.deepEqual(nextTelegramPollDelay({ok:true,empty:true},25000,4),{failures:0,delayMs:0});
  assert.deepEqual(nextTelegramPollDelay({ok:true,empty:false},10,4),{failures:0,delayMs:0});
  let time=0,calls=0,running=true;
  const outcomes=[
    [false,10],[false,10],[false,10],[false,10],[false,10],[false,10],
    [{ok:true,empty:true},10],[{ok:true,empty:true},25000],
    [{ok:true,empty:false},10],[false,10],[{ok:true,empty:false},1]
  ];
  const waits=[];
  await runTelegramPollLoop({
    now:()=>time,isRunning:()=>running,
    poll:async()=>{
      const [result,elapsed]=outcomes[calls++];
      time+=elapsed;
      if(calls===outcomes.length)running=false;
      return result;
    },
    sleep:async ms=>{waits.push(ms);time+=ms;}
  });
  assert.equal(calls,outcomes.length);
  assert.deepEqual(waits,[2000,4000,8000,16000,30000,30000,990,2000]);
  // Once shutdown begins no new timeout or request is created.
  running=true;let stoppedCalls=0;
  await runTelegramPollLoop({
    now:()=>0,isRunning:()=>running,
    poll:async()=>{stoppedCalls++;running=false;return false;},
    sleep:async()=>assert.fail('shutdown must not schedule a retry')
  });
  assert.equal(stoppedCalls,1);
});


test('idle Telegram long poll uses 45 seconds, falls back on a delayed failure, and honors rate limits',async()=>{
  const {nextTelegramPollDelay,runTelegramPollLoop,pollOnce}=poller;
  let time=0,calls=0,running=true;
  const waits=[],timeouts=[];
  const outcomes=[
    [{ok:true,empty:true},45000],
    [{ok:true,empty:false},2],
    [{ok:false,retryAfterMs:90000},5],
    [{ok:true,empty:true},45000],
    [false,30000],
    [{ok:true,empty:true},25000],
    [{ok:true,empty:false},1]
  ];
  await runTelegramPollLoop({
    now:()=>time,isRunning:()=>running,
    poll:async seconds=>{
      timeouts.push(seconds);
      const [result,elapsed]=outcomes[calls++];time+=elapsed;
      if(calls===outcomes.length)running=false;
      return result;
    },
    sleep:async ms=>{waits.push(ms);time+=ms;}
  });
  assert.deepEqual(timeouts,[45,45,45,45,45,25,25]);
  assert.deepEqual(waits,[90000,2000]);
  assert.equal(nextTelegramPollDelay({ok:false,retryAfterMs:120000},1,4).delayMs,120000);
  assert.equal(nextTelegramPollDelay({ok:false,retryAfterMs:Infinity},1).delayMs,2000);
  assert.equal(nextTelegramPollDelay({ok:true,empty:false},1,4).delayMs,0);
  const old=global.fetch;
  try{
    const urls=[];
    let limited=false;
    global.fetch=async (url,options)=>{
      urls.push(new URL(url));
      assert.ok(options.signal instanceof AbortSignal);
      return limited?{ok:false,status:429,json:async()=>({ok:false,error_code:429,parameters:{retry_after:120}})}:
        {ok:true,status:200,json:async()=>({ok:true,result:[]})};
    };
    assert.deepEqual(await pollOnce(),{ok:true,empty:true});
    limited=true;
    assert.deepEqual(await pollOnce(25),{ok:false,retryAfterMs:120000});
    assert.deepEqual(urls.map(url=>url.searchParams.get('timeout')),['45','25']);
  }finally{global.fetch=old;}
});
