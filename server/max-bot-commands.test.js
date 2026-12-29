'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-max-bot-commands-'));
process.env.MAX_BOT_TOKEN='mock-max-help-token';
process.env.MAX_BOT_USERNAME='mock-max-help-bot';
process.env.MAX_WEBHOOK_SECRET='mock-max-help-webhook-secret';

const db=require('./db');
const pointStock=require('./max-point-stock');
const bot=require('./max-bot');
const managerId=Number(db.prepare(
  'INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,max_chat_id) VALUES(?,?,?,?,?,?)'
).run('MAX-HELP-01','max-help-manager','test','Тестовый менеджер','79001119999','88001').lastInsertRowid);
db.prepare(
  "INSERT INTO points(id,name,addr,icon,manager_id) VALUES(?,?,?,?,?)"
).run('max-help-point','Тестовая точка','ул. Тестовая, 5','🐾',managerId);
db.prepare(
  "INSERT INTO task_assignees(code,full_name,phone,max_chat_id) VALUES(?,?,?,?)"
).run('max-help-person','Исполнитель','9001119999','88001');

async function recordMax(fn){
  const calls=[];
  const original=global.fetch;
  global.fetch=async(url,options={})=>{
    const body=options.body?JSON.parse(options.body):null;
    calls.push({url:String(url),method:options.method,headers:options.headers,body});
    return {ok:true,status:200,json:async()=>({ok:true,commands:body?.commands||[]})};
  };
  try{await fn(calls);return calls;}finally{global.fetch=original;}
}
function updateMessage(chatId,text){
  return {update_type:'message_created',message:{
    body:{text},recipient:{chat_id:String(chatId)}
  }};
}
function updateCallback(chatId,payload){
  return {update_type:'message_callback',chat_id:String(chatId),
    callback:{payload,callback_id:'menu-test-callback'}};
}
test('MAX official slash-command registration matches the implemented entry points',async()=>{
  const calls=await recordMax(async list=>{
    const result=await bot.configureMaxCommands();
    assert.equal(result.ok,true);
    assert.equal(list.length,1);
  });
  const request=calls[0];
  assert.equal(request.url,'https://platform-api2.max.ru/me/commands');
  assert.equal(request.method,'PATCH');
  assert.equal(request.headers.Authorization,'mock-max-help-token');
  assert.deepEqual(request.body.commands.map(x=>x.name),['start','help','support','tasks','stock','2gis','contact','payouts','debts','app']);
  assert.ok(request.body.commands.every(x=>x.description.length<=128));
});
test('help command lists actual commands with buttons only for permitted roles',async()=>{
  const allowed=await bot.buildMaxHelp('88001');
  assert.match(allowed.text,/\/help/);
  assert.match(allowed.text,/\/tasks/);
  assert.match(allowed.text,/\/stock/);
  assert.deepEqual(allowed.attachments[0].payload.buttons.map(row=>row[0].payload),
    ['support:start','menu:tasks','menu:stock','staff_and_catalog']);
  const appButton=allowed.attachments[0].payload.buttons[3][0];
  assert.equal(appButton.type,'open_app');
  assert.equal(appButton.web_app,'mock-max-help-bot');
  assert.equal(appButton.payload,'staff_and_catalog');
  const guest=await bot.buildMaxHelp('88002');
  assert.match(guest.text,/привязанный MAX-аккаунт/);
  assert.equal(guest.attachments[0].payload.buttons.length,2);
  assert.equal(guest.attachments[0].payload.buttons[0][0].payload,'support:start');
  assert.equal(guest.attachments[0].payload.buttons[1][0].type,'open_app');
});

test('/app sends an open_app button to any private MAX user, no staff role required',async()=>{
  const calls=await recordMax(async()=>{
    await bot.processUpdate(updateMessage('88002','/app'));
    await bot.processUpdate(updateMessage('88002','/shop'));
  });
  assert.equal(calls.length,2);
  for(const call of calls) {
    const btn=call.body.attachments?.[0]?.payload?.buttons?.[0]?.[0];
    assert.equal(btn?.type,'open_app');
    assert.equal(btn?.web_app,'mock-max-help-bot');
    assert.equal(btn?.payload,'staff_and_catalog');
    assert.match(call.body.text,/каталог и рабочие кабинеты/i);
  }
});
test('MAX /chatid shows a group ID only in that group',async()=>{
  const calls=await recordMax(async()=>{
    const update=updateMessage('-70012345','/chatid');
    update.message.recipient.chat_type='chat';
    await bot.processUpdate(update);
    await bot.processUpdate(updateMessage('88002','/chatid'));
  });
  assert.equal(calls.length,1);
  assert.match(calls[0].body.text,/-70012345/);
  assert.match(calls[0].url,/chat_id=-70012345/);
});
test('start without token, /help, /commands and /menu return usable help',async()=>{
  const calls=await recordMax(async()=>{
    for(const cmd of ['/start','/help','/commands','/menu','команды']){
      await bot.processUpdate(updateMessage('88001',cmd));
    }
  });
  const messages=calls.filter(x=>x.url.includes('/messages?'));
  assert.equal(messages.length,5);
  assert.ok(messages.every(m=>m.body.text.includes('ХвостМаркет · команды MAX')));
  assert.ok(messages.every(m=>m.body.attachments?.[0]?.type==='inline_keyboard'));
});
test('the menu buttons reuse existing /tasks and /stock flows with stock confirmation',async()=>{
  const calls=await recordMax(async()=>{
    await bot.processUpdate(updateCallback('88001','menu:tasks'));
    await bot.processUpdate(updateCallback('88001','menu:stock'));
  });
  const answered=calls.filter(x=>x.url.includes('/answers?'));
  const messages=calls.filter(x=>x.url.includes('/messages?'));
  assert.equal(answered.length,2);
  assert.ok(answered.every(call=>call.body.message?.text));
  assert.ok(messages.some(m=>m.body.text.includes('Активных поручений')||
    m.body.text.includes('нет активных поручений')||
    m.body.text.includes('Активные поручения')));
  const stockPrompt=messages.find(m=>m.body.text.includes('Сформировать отчёт'));
  assert.ok(stockPrompt);
  assert.match(stockPrompt.body.attachments[0].payload.buttons[0][0].payload,/^stk:yes:/);
  const pending=db.prepare(
    "SELECT status FROM max_point_stock_approvals WHERE chat_id=? ORDER BY id DESC LIMIT 1"
  ).get('88001');
  assert.equal(pending.status,'pending','menu must not run stock aggregation');
});
test('unlinked user cannot receive working stock or task buttons',async()=>{
  const calls=await recordMax(async()=>{
    await bot.processUpdate(updateMessage('88002','/help'));
    await bot.processUpdate(updateMessage('88002','/stock'));
  });
  assert.equal(calls.length,2);
  assert.equal(calls[0].body.attachments[0].payload.buttons[1][0].type,'open_app');
  assert.match(calls[1].body.text,/доступен только сотрудникам/);
});

test('main MAX bot ignores reserve-only commands and callbacks without replying',async()=>{
  const calls=await recordMax(async()=>{
    await bot.processUpdate(updateMessage('88001','/rclub EM-'+'a'.repeat(32)));
    await bot.processUpdate(updateMessage('88001','/rclubtext EM-'+'a'.repeat(32)+' '+'b'.repeat(64)+' Test'));
    await bot.processUpdate(updateCallback('88001','rclub:approve:EM-'+'a'.repeat(32)+':'+'b'.repeat(64)));
  });
  assert.equal(calls.length,0);
});

test('MAX retired monthly and operational PDF commands never invoke report builders',async()=>{
  const id=db.prepare('INSERT INTO admins(login,password_hash,role,active,max_chat_id) VALUES(?,?,?,?,?)').run('max-retired-pdfs','hash','super',1,'88111').lastInsertRowid;
  assert.throws(()=>require.resolve('./max-owner-month-report'),{code:'MODULE_NOT_FOUND'});
  assert.throws(()=>require.resolve('./max-owner-operational-report.cjs'),{code:'MODULE_NOT_FOUND'});
  const command=(text,chat_id='88111',chat_type='dialog')=>({update_type:'message_created',message:{body:{text},recipient:{chat_id,chat_type},sender:{user_id:'99111',is_bot:false}}});
  try{
    const calls=await recordMax(async()=>{
      for(const text of ['/ownerpdf','/ownerpdf labels','/ownerpdf 2026-11','/ownerpdf_archive','/ownerops','/ownerops full','/ownerops labels'])await bot.processUpdate(command(text));
      await bot.processUpdate(command('/ownerops','88001'));
      await bot.processUpdate(command('/ownerpdf','88111','chat'));
    });
    assert.equal(calls.length,7);
    assert.ok(calls.every(x=>x.url==='https://platform-api2.max.ru/messages?chat_id=88111'&&/удалены/.test(x.body.text)));
  }finally{db.prepare('DELETE FROM admins WHERE id=?').run(id);}
});
test('MAX owner help uses only the linked active super-admin, without a Telegram link',async()=>{
  const id=db.prepare('INSERT INTO admins(login,password_hash,role,active,max_chat_id) VALUES(?,?,?,?,?)').run('max-owner-help','hash','super',1,'88111').lastInsertRowid;
  try{
    const owner=await bot.buildMaxHelp('88111'),staff=await bot.buildMaxHelp('88001');
    assert.doesNotMatch(owner.text,/\/ownerpdf/);
    assert.doesNotMatch(owner.text,/\/ownerpdf gdlabels/);
    assert.doesNotMatch(staff.text,/\/ownerpdf/);
    assert.doesNotMatch(owner.text,/\/ownerops/);
    assert.doesNotMatch(staff.text,/\/ownerops/);
    assert.match(owner.text,/\/diskplan/);
    assert.match(owner.text,/\/expensecloud status/);
    assert.match(owner.text,/\/cloudstatus/);
    assert.doesNotMatch(staff.text,/\/cloudstatus/);
    assert.doesNotMatch(staff.text,/\/expensecloud/);
    assert.match(owner.text,/\/payouts/);
    assert.match(owner.text,/\/debts/);
    assert.doesNotMatch(staff.text,/\/payouts|\/debts/);
    assert.doesNotMatch(owner.text,/\/archivecleanup/);
    assert.doesNotMatch(staff.text,/\/archivecleanup/);
    assert.doesNotMatch(staff.text,/\/diskplan/);
    db.prepare('UPDATE admins SET active=0 WHERE id=?').run(id);
    const revoked=await bot.buildMaxHelp('88111');
    assert.doesNotMatch(revoked.text,/\/diskplan|\/payouts|\/cloudstatus/);
  }finally{db.prepare('DELETE FROM admins WHERE id=?').run(id);}
});

test('MAX routes disk inventory only to the private owner handler',async()=>{
  const mod=require('./max-owner-disk-inventory.cjs'),original=mod.handleMaxOwnerDiskInventory,commands=[];
  mod.handleMaxOwnerDiskInventory=async(message,arg,reply)=>{commands.push(arg);await reply(message.recipient.chat_id,'disk inventory test');};
  try{
    const calls=await recordMax(async()=>bot.processUpdate({update_type:'message_created',message:{body:{text:'/diskplan'},recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}}}));
    assert.deepEqual(commands,['/diskplan']);assert.equal(calls.length,1);
  }finally{mod.handleMaxOwnerDiskInventory=original;}
});

test('completed one-time archive cleanup has no runtime entrypoint',()=>{
  const fs=require('node:fs');
  assert.doesNotMatch(fs.readFileSync(require.resolve('./max-bot'),'utf8'),/archivecleanup|archive-cleanup/);
  assert.throws(()=>require.resolve('./max-owner-archive-cleanup.cjs'),{code:'MODULE_NOT_FOUND'});
  assert.throws(()=>require.resolve('./retired-archive-cleanup.cjs'),{code:'MODULE_NOT_FOUND'});
});

test('retired GD command cannot initiate a report, only tells a linked super-admin',async()=>{
  const id=db.prepare('INSERT INTO admins(login,password_hash,role,active,max_chat_id) VALUES(?,?,?,?,?)').run('max-retired-gd','hash','super',1,'88111').lastInsertRowid;
  assert.throws(()=>require.resolve('./max-owner-month-report'),{code:'MODULE_NOT_FOUND'});
  const command=(chat_id,chat_type='dialog')=>({update_type:'message_created',message:{body:{text:'/ownerpdf gdlabels'},recipient:{chat_id,chat_type},sender:{user_id:'99111',is_bot:false}}});
  try{
    const calls=await recordMax(async()=>{
      await bot.processUpdate(command('88111'));
      await bot.processUpdate(command('88001'));
      await bot.processUpdate(command('88111','chat'));
    });
    assert.equal(calls.length,1);
    assert.match(calls[0].body.text,/Отчёт ГД удалён/);
    assert.match(calls[0].url,/chat_id=88111$/);
  }finally{db.prepare('DELETE FROM admins WHERE id=?').run(id);}
});

test('MAX expense-cloud command routes only to its dedicated owner handler',async()=>{
  const mod=require('./max-owner-expense-cloud.cjs'),original=mod.handleMaxOwnerExpenseCloud,commands=[];
  mod.handleMaxOwnerExpenseCloud=async(message,arg,reply)=>{commands.push(arg);await reply(message.recipient.chat_id,'private cloud status test');};
  try{
    const calls=await recordMax(async()=>bot.processUpdate({update_type:'message_created',message:{body:{text:'/expensecloud status'},recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}}}));
    assert.deepEqual(commands,['/expensecloud status']);assert.equal(calls.length,1);
  }finally{mod.handleMaxOwnerExpenseCloud=original;}
});

test('MAX cloud status routes only to its private owner handler',async()=>{
 const mod=require('./max-owner-cloud-status.cjs'),original=mod.handleMaxOwnerCloudStatus,commands=[];
 mod.handleMaxOwnerCloudStatus=async(message,arg,reply)=>{commands.push(arg);await reply(message.recipient.chat_id,'private status test');};
 try{
  const calls=await recordMax(async()=>bot.processUpdate({update_type:'message_created',message:{body:{text:'/cloudstatus'},recipient:{chat_id:'88111',chat_type:'dialog'},sender:{user_id:'99111',is_bot:false}}}));
  assert.deepEqual(commands,['/cloudstatus']);assert.equal(calls.length,1);
 }finally{mod.handleMaxOwnerCloudStatus=original;}
});

test('unavailable menu permission read shows only generic controls, never stale privileged flags',async()=>{
 const denied=await bot.buildMaxHelp('88111',{read:async()=>null});
 assert.match(denied.text,/Проверка прав сейчас недоступна/);
 assert.doesNotMatch(denied.text,/\/diskplan|\/payouts|\/cloudstatus/);
 assert.deepEqual(denied.attachments[0].payload.buttons.map(row=>row[0].payload),['support:start','staff_and_catalog']);
 const failed=await bot.buildMaxHelp('88111',{read:async()=>{throw Error('synthetic timeout');}});
 assert.deepEqual(failed,denied);
});

test('awaited menu snapshot closes its reader before the next database mutation, including the rollback-journal fixture',async()=>{
 const menu=await bot.buildMaxHelp('88001');
 assert.ok(menu.attachments[0].payload.buttons.some(row=>row[0].payload==='menu:stock'));
 // A fresh fixture also supports SQLite's default DELETE journal.
 // Do not switch a live database or weaken busy/locking policy for a test.
 const before=db.prepare('SELECT full_name FROM managers WHERE id=?').get(managerId).full_name;
 try{
  db.prepare('UPDATE managers SET full_name=? WHERE id=?').run('Updated test manager',managerId);
  assert.equal(db.prepare('SELECT full_name FROM managers WHERE id=?').get(managerId).full_name,'Updated test manager');
 }finally{db.prepare('UPDATE managers SET full_name=? WHERE id=?').run(before,managerId);}
});
