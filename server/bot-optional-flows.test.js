'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-lazy-bot-'));
process.env.DATA_DIR=directory;
const db=require('./db');
const flows=require('./bot-optional-flows');
require('./telegram-login-poller');
require('./max-bot');
const cold=['2gis-lead-bot','task-bot-due','task-bot-create','expense-bot-create',
  'expense-bot-files','telegram-message-edit','max-point-stock'];
const loaded=name=>Boolean(require.cache[path.join(__dirname,name+'.js')]);
const initialLoaded=cold.filter(loaded);
test('bot startup and unrelated messages leave optional handlers cold',async()=>{
  assert.deepEqual(initialLoaded,[]);
  const chat='99999001',text='Обычное сообщение';
  const before=db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(await flows.mapImport.handle2gisText('telegram',chat,text),null);
  assert.equal(await flows.mapImport.handle2gisText('max',chat,'/start token'),null);
  assert.equal(flows.taskDue.handleTaskDueMessage('telegram',chat,text),null);
  assert.equal(flows.taskCreate.handleTaskCreateMessage('telegram',chat,text),null);
  assert.equal(flows.expense.handleExpenseMessage('telegram',chat,text),null);
  assert.equal(flows.expense.handleExpenseCallback('telegram',chat,'unrelated'),null);
  assert.equal(flows.taskCreate.handleTaskCreateCallback('telegram',chat,'unrelated'),null);
  assert.equal(await flows.expenseFiles.handleExpenseAttachmentMessage('telegram',chat,{photo:[{}]}),null);
  assert.equal(await flows.messageEdits.handlePrivateMessage({chat:{id:chat,type:'private'},text}),null);
  assert.deepEqual(cold.filter(loaded),[]);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
});
test('persisted map draft triggers lazy import and cancellation',async()=>{
  db.prepare("INSERT INTO dgis_bot_pending(channel,chat_id,stage) VALUES('telegram',?,'link')").run('99999002');
  assert.equal(loaded('2gis-lead-bot'),false);
  assert.equal(await flows.mapImport.handle2gisText('telegram','99999002','/tasks'),null);
  assert.equal(loaded('2gis-lead-bot'),false);
  const result=await flows.mapImport.handle2gisText('telegram','99999002','/cancel');
  assert.equal(result.cancelled,true);
  assert.equal(loaded('2gis-lead-bot'),true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM dgis_bot_pending WHERE chat_id='99999002'").get().n,0);
});
test('old map draft schema is migrated only once on each connection',()=>{
  const {DatabaseSync}=require('node:sqlite');
  const {ensureMapDraftSchema}=require('./bot-draft-schema');
  const native=new DatabaseSync(':memory:');
  try{
    native.exec("CREATE TABLE dgis_bot_pending(channel TEXT,chat_id TEXT,stage TEXT,url TEXT,firm_id TEXT,city_alias TEXT,category TEXT,created_at TEXT,PRIMARY KEY(channel,chat_id))");
    let prepares=0,execs=0;
    const wrapped={prepare(sql){prepares++;return native.prepare(sql);},exec(sql){execs++;native.exec(sql);}};
    ensureMapDraftSchema(wrapped);
    assert.ok(native.prepare("PRAGMA table_info('dgis_bot_pending')").all().some(x=>x.name==='nonce'));
    const first=[prepares,execs];
    ensureMapDraftSchema(wrapped);
    assert.deepEqual([prepares,execs],first);
  }finally{native.close();}
});
test('persisted expense and task drafts resume without loading file handling',()=>{
  db.prepare("INSERT INTO expense_bot_drafts(channel,chat_id,creator_role,creator_id,creator_name,step,expires_at) VALUES('telegram','99999003','admin',1,'Test','amount','2999-01-01')").run();
  assert.equal(loaded('expense-bot-create'),false);
  assert.equal(flows.expense.handleExpenseMessage('telegram','99999003','1250').ok,true);
  assert.equal(db.prepare("SELECT amount FROM expense_bot_drafts WHERE chat_id='99999003'").get().amount,1250);
  assert.equal(loaded('expense-bot-create'),true);
  assert.equal(loaded('expense-bot-files'),false);
  const member=Number(db.prepare("INSERT INTO task_assignees(code,full_name) VALUES('lazy-test','Test')").run().lastInsertRowid);
  db.prepare("INSERT INTO task_bot_create_drafts(channel,chat_id,creator_assignee_id,step,expires_at) VALUES('telegram','99999004',?,'title','2999-01-01')").run(member);
  assert.equal(loaded('task-bot-create'),false);
  const result=flows.taskCreate.handleTaskCreateMessage('telegram','99999004','Test task');
  assert.equal(result.ok,true);
  assert.equal(db.prepare("SELECT title FROM task_bot_create_drafts WHERE chat_id='99999004'").get().title,'Test task');
  assert.equal(loaded('task-bot-create'),true);
  assert.equal(loaded('task-bot-due'),false);
});
test('persisted publication edit is cancelled by an unrelated slash command as before',async()=>{
  db.prepare("INSERT INTO telegram_message_edit_drafts(editor_chat_id,target_chat_id,target_message_id,target_kind) VALUES('99999005','-123',1,'text')").run();
  assert.equal(loaded('telegram-message-edit'),false);
  assert.equal(await flows.messageEdits.handlePrivateMessage({chat:{id:99999005,type:'private'},from:{id:99999005},text:'/start'},()=>{throw Error('no network expected');}),null);
  assert.equal(loaded('telegram-message-edit'),true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_message_edit_drafts WHERE editor_chat_id='99999005'").get().n,0);
});
test.after(()=>{try{db.close();}catch(_){}fs.rmSync(directory,{recursive:true,force:true});});
