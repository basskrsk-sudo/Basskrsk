'use strict';
// Keep the common authentication/notification paths resident. Cold optional
// features load on an explicit command/callback, or on an existing SQLite
// draft (including one saved before a restart). No new cache or timer.
const db=require('./db');
const {COMMAND,extractAnyLink}=require('./bot-map-input');
const {ensureMapDraftSchema,ensureEditDraftSchema}=require('./bot-draft-schema');
ensureMapDraftSchema(db);
const queries={
  task_due:'SELECT 1 FROM task_bot_due_drafts WHERE channel=? AND chat_id=?',
  task_create:'SELECT 1 FROM task_bot_create_drafts WHERE channel=? AND chat_id=?',
  expense:'SELECT 1 FROM expense_bot_drafts WHERE channel=? AND chat_id=?',
};
function hasDraft(kind,channel,chatId){
  // Include expired rows: the original handler retains its cleanup policy.
  return Boolean(db.prepare(queries[kind]).get(channel,String(chatId)));
}
function hasMapDraft(channel,chatId){
  return Boolean(db.prepare("SELECT 1 FROM dgis_bot_pending WHERE channel=? AND chat_id=? "+
    "AND created_at > datetime('now','-15 minutes')").get(channel,String(chatId)));
}
function hasEditDraft(chatId){
  ensureEditDraftSchema(db);
  return Boolean(db.prepare('SELECT 1 FROM telegram_message_edit_drafts WHERE editor_chat_id=?').get(String(chatId)));
}
const lazy=(file,name)=>(...args)=>require(file)[name](...args);
const draftCall=(kind,file,name,otherwise=null)=>(channel,chatId,...args)=>
  hasDraft(kind,channel,chatId)?require(file)[name](channel,chatId,...args):otherwise;
const callbackCall=(prefix,file,name)=>(channel,chatId,payload,...args)=>
  String(payload||'').startsWith(prefix)?require(file)[name](channel,chatId,payload,...args):null;
const mapImport={
  handle2gisText(channel,chatId,text){
    const value=String(text||'').trim();
    // Unrelated slash commands were already ignored by the importer, even
    // with an active draft. Keep /cancel and mixed/invalid links identical.
    if(!COMMAND.test(value)){
      if(value.startsWith('/')&&!/^\/cancel(?:@\w+)?$/i.test(value))return null;
      if(!( !value.startsWith('/')&&extractAnyLink(value) )&&!hasMapDraft(channel,chatId))return null;
    }
    return require('./2gis-lead-bot').handle2gisText(channel,chatId,text);
  },
  handle2gisCallback:callbackCall('dgis:','./2gis-lead-bot','handle2gisCallback'),
};
const taskDue={
  handleTaskDueCallback:callbackCall('tsk:due:','./task-bot-due','handleTaskDueCallback'),
  handleTaskDueMessage:draftCall('task_due','./task-bot-due','handleTaskDueMessage'),
  cancelTaskDueInput:draftCall('task_due','./task-bot-due','cancelTaskDueInput',false),
};
const taskCreate={
  startTaskCreation:lazy('./task-bot-create','startTaskCreation'),
  cancelTaskCreation:draftCall('task_create','./task-bot-create','cancelTaskCreation',false),
  handleTaskCreateCallback:callbackCall('newtsk:','./task-bot-create','handleTaskCreateCallback'),
  handleTaskCreateMessage:draftCall('task_create','./task-bot-create','handleTaskCreateMessage'),
};
const expense={
  startExpenseCreation:lazy('./expense-bot-create','startExpenseCreation'),
  cancelExpenseCreation:draftCall('expense','./expense-bot-create','cancelExpenseCreation',false),
  handleExpenseCallback:callbackCall('expense:','./expense-bot-create','handleExpenseCallback'),
  handleExpenseMessage:draftCall('expense','./expense-bot-create','handleExpenseMessage'),
};
const expenseFiles={
  handleExpenseAttachmentMessage:draftCall('expense','./expense-bot-files','handleExpenseAttachmentMessage'),
  processPendingExpenseAttachments:draftCall('expense','./expense-bot-files','processPendingExpenseAttachments'),
};
const messageEdits={
  startGroupEdit:lazy('./telegram-message-edit','startGroupEdit'),
  isLinkedAdmin:lazy('./telegram-message-edit','isLinkedAdmin'),
  handlePrivateMessage(message,botApi){
    if(!hasEditDraft(message?.chat?.id))return null;
    return require('./telegram-message-edit').handlePrivateMessage(message,botApi);
  },
  cancelEdit(chatId){
    return hasEditDraft(chatId)?require('./telegram-message-edit').cancelEdit(chatId):false;
  },
};
module.exports={mapImport,taskDue,taskCreate,expense,expenseFiles,messageEdits};
