'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
process.env.DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'hm-report-approval-'));
delete process.env.TG_CHAT_ID;
const db=require('./db');
const approvals=require('./report-approvals');
function admin(login,chat,role='admin'){
  db.prepare('INSERT INTO admins(login,password_hash,telegram_chat_id,role,active) VALUES(?,?,?,?,1)')
    .run(login,'test',chat,role);
}
admin('report-admin-1','70001');
admin('report-super-1','70002','super');
const prompts=[];
const send=async(chat,text,options)=>{
  prompts.push({chat,text,buttons:options.reply_markup});
  return {ok:true,data:{ok:true}};
};
test('ordinary bot menus and unapproved report requests keep report builders out of the module cache',async()=>{
  const unloaded=[
    './sales-week-report','./owner-report-20261116','./owner-month-report',
    './owner-month-report-data','./task-daily-digest','./task-daily-digest-pdf',
    './payout-report-compact'
  ];
  function checkUnloaded(){
    for(const name of unloaded)assert.equal(require.cache[require.resolve(name)],undefined,name+' must remain unloaded');
  }
  checkUnloaded();
  const poller=require('./telegram-login-poller');
  const account=70002;
  const oldFetch=global.fetch;
  try{
    global.fetch=async()=>({ok:true,status:200,json:async()=>({ok:true,result:{message_id:123}})});
    await poller.processUpdate({message:{chat:{type:'private',id:account},from:{id:account},text:'/start'}});
    assert.match(approvals.menu(String(account)).message,/Выберите раздел/);
    assert.ok(approvals.groupMenu(String(account),'management').reply_markup.inline_keyboard.some(
      row=>row[0].callback_data==='report:new:ownerpdf'));
    assert.equal(approvals.canRequest('73333','ownerpdf'),false);
    assert.equal(approvals.canRequest('70001','ownerpdf'),false);
    assert.equal(approvals.canRequest(String(account),'ownerpdf'),true);
    assert.equal(approvals.canRequest(String(account),'taskpdf'),false);
    const requested=await approvals.requestReport(String(account),'ownerpdf',{},async()=>({ok:true,data:{ok:true}}));
    assert.equal(requested.ok,true);
    assert.equal(approvals.decideReport(String(account),'no',requested.id).cancelled,true);
    checkUnloaded();
  }finally{global.fetch=oldFetch;}
});

test('no PDF/CSV is generated until matching authenticated Telegram approval',async()=>{
  const approval=await approvals.requestReport('70001','salesweek',{},send);
  assert.equal(approval.ok,true);
  assert.equal(prompts.length,1);
  assert.equal(prompts[0].buttons.inline_keyboard[0][0].callback_data,'report:yes:'+approval.id);
  assert.equal(db.prepare('SELECT status FROM report_approval_requests WHERE id=?').get(approval.id).status,'pending');
  assert.equal(approvals.decideReport('70002','yes',approval.id).ok,false);
  const claimed=approvals.decideReport('70001','yes',approval.id);
  assert.equal(claimed.ok,true);
  assert.equal(claimed.request.type,'salesweek');
  assert.equal(approvals.decideReport('70001','yes',approval.id).ok,false);
  approvals.finishReport(approval.id,true);
  assert.equal(db.prepare('SELECT status FROM report_approval_requests WHERE id=?').get(approval.id).status,'done');
});
test('reject/expired/disabled accounts cannot start report generation',async()=>{
  assert.equal((await approvals.requestReport('73333','salesweek',{},send)).ok,false);
  assert.equal((await approvals.requestReport('70001','qrweek',{},send)).ok,false);
  const superQr=await approvals.requestReport('70002','qrweek',{},send);
  assert.equal(superQr.ok,true);
  assert.equal(approvals.decideReport('70002','no',superQr.id).cancelled,true);
  assert.equal(approvals.decideReport('70002','yes',superQr.id).ok,false);
  const expired=await approvals.requestReport('70001','payouts',{},send);
  db.prepare("UPDATE report_approval_requests SET expires_at=datetime('now','-1 minute') WHERE id=?")
    .run(expired.id);
  assert.equal(approvals.decideReport('70001','yes',expired.id).ok,false);
  const pending=await approvals.requestReport('70001','business',{},send);
  db.prepare('UPDATE admins SET active=0 WHERE telegram_chat_id=?').run('70001');
  assert.equal(approvals.decideReport('70001','yes',pending.id).ok,false);
});
test('unapproved work is cancelable, with per-chat isolation',async()=>{
  const one=await approvals.requestReport('70002','salesweek',{},send);
  assert.equal(one.ok,true);
  assert.equal(approvals.cancelPendingReports('77777'),false);
  assert.equal(approvals.cancelPendingReports('70002'),true);
  assert.equal(approvals.decideReport('70002','yes',one.id).ok,false);
});

test('consolidated Telegram report menu has seven groups while preserving every legacy report',()=>{
  assert.equal(approvals.REPORT_GROUPS.length,7);
  const covered=approvals.REPORT_GROUPS.flatMap(g=>g.types);
  assert.equal(new Set(covered).size,covered.length,'report types cannot appear in multiple groups');
  assert.deepEqual(covered.toSorted(),Object.keys(approvals.REPORTS)
    .filter(type=>type!=='taskpdf'&&type!=='payoutpdf').toSorted());
  const superMenu=approvals.menu('70002');
  assert.match(superMenu.message,/Выберите раздел/);
  const choices=superMenu.reply_markup.inline_keyboard.flat().map(x=>x.callback_data);
  assert.ok(choices.includes('report:group:sales'));
  assert.ok(choices.includes('report:group:finance'));
  assert.equal(choices.some(x=>x.startsWith('report:new:')),false,
    'legacy subreports must not clutter the main menu');
  const finance=approvals.groupMenu('70002','finance');
  assert.ok(finance.reply_markup.inline_keyboard.some(row=>row[0].callback_data==='report:new:business'));
  assert.ok(finance.reply_markup.inline_keyboard.some(row=>row[0].callback_data==='report:new:payouts'));
  assert.ok(finance.reply_markup.inline_keyboard.some(row=>row[0].callback_data==='report:new:debts'));
  assert.equal(approvals.canRequest('70002','debts'),true);
  assert.equal(approvals.canRequest('73333','debts'),false);
  assert.ok(finance.reply_markup.inline_keyboard.some(row=>row[0].callback_data==='report:menu'));
  const denied=approvals.groupMenu('70001','finance');
  assert.match(denied.message,/Нет доступа/,'disabled admin cannot navigate secured reports');
  const task=approvals.groupMenu('70002','taskpdf');
  assert.match(task.message,/Нет доступа/,'task PDF is available only in the task workspace');
});

test('admin report center exposes seven primary sections, keeping approved report types',()=>{
  const code=fs.readFileSync(path.join(__dirname,'..','public','admin-report-center.js'),'utf8');
  const choices=[...code.matchAll(/\{name:'([^']+)',detail:/g)].map(x=>x[1]);
  assert.deepEqual(choices,[
    'Продажи','Финансы','Сеть','Остатки','QR и маркетинг',
    'Выплаты','Клуб партнёров',
  ]);
  assert.match(code,/function renderReportCenterGroups\(/);
  assert.match(code,/const members=visibleReportCatalog\(\)\.filter/);
  for(const type of ['salesweek','nogroomer','business','payouts','debts','qrweek','businesspoints']){
    assert.match(code,new RegExp("type:'"+type+"'"),'legacy report '+type+' missing');
  }
  const bot=fs.readFileSync(path.join(__dirname,'telegram-login-poller.js'),'utf8');
  assert.match(bot,/report:group:/);
  assert.match(bot,/reportApprovals\.groupMenu\(/);
  assert.ok(!bot.includes("command: 'salesweek'"),'legacy menu items should be hidden, not removed');
  assert.match(bot,/\/salesweek/,'old commands should remain supported by the bot');
});

test('individual payout PDF remains hidden until separate one-use Telegram approval',async()=>{
  const recipientKey='e123456789abcdef';
  assert.equal(approvals.REPORT_GROUPS.some(g=>g.types.includes('payoutpdf')),false);
  const req=await approvals.requestReport('70002','payoutpdf',
    {recipientKey,recipientName:'Иван Петров',expectedTotal:1250},send);
  assert.equal(req.ok,true);
  const message=prompts.findLast(p=>p.buttons.inline_keyboard[0][0].callback_data==='report:yes:'+req.id);
  assert.match(message.text,/Иван Петров/);
  assert.match(message.text,/1250/);
  const click=approvals.decideReport('70002','yes',req.id);
  assert.equal(click.ok,true);
  assert.equal(click.request.type,'payoutpdf');
  assert.equal(click.request.params.recipientKey,recipientKey);
  assert.equal(approvals.decideReport('70002','yes',req.id).ok,false,
    'personal PDF confirmation must not be repeatable');
  approvals.finishReport(req.id,true);
});


test('shared access checks use the live database and preserve existing report module exports',()=>{
  const access=require('./report-access');
  const sales=require('./sales-week-report');
  const monthly=require('./owner-month-report');
  const historical=require('./owner-report-20261116');
  const task=require('./task-daily-digest');
  assert.equal(sales.adminCanReadSales,access.adminCanReadSales);
  assert.equal(monthly.mayReadOwnerReport,access.mayReadOwnerReport);
  assert.equal(historical.mayReadOwnerReport,access.mayReadOwnerReport);
  assert.equal(task.assigneeByTelegram,access.assigneeByTelegram);
  assert.equal(require.cache[require.resolve('./task-daily-digest-pdf')],undefined);
  assert.equal(access.mayReadOwnerReport('70002','70002'),true);
  assert.equal(access.mayReadOwnerReport('70002','70001'),false);
  assert.equal(access.mayReadOwnerReport('-70002','-70002'),false);
  db.prepare('UPDATE admins SET active=0 WHERE telegram_chat_id=?').run('70002');
  try{
    assert.equal(access.mayReadOwnerReport('70002','70002'),false);
    assert.equal(access.adminCanReadSales('70002'),false);
  }finally{db.prepare('UPDATE admins SET active=1 WHERE telegram_chat_id=?').run('70002');}
});

test('retired GD request and previously issued approval never launch a report',async()=>{
  const promptsBefore=prompts.length;
  const count=()=>db.prepare('SELECT COUNT(*) AS n FROM report_approval_requests').get().n;
  const before=count();
  assert.equal(approvals.canRequest('70002','gdweek'),false);
  assert.equal((await approvals.requestReport('70002','gdweek',{},send)).ok,false);
  assert.equal(prompts.length,promptsBefore);
  assert.equal(count(),before);
  const old=Number(db.prepare("INSERT INTO report_approval_requests(chat_id,report_type,params_json) VALUES('70002','gdweek','{}')").run().lastInsertRowid);
  assert.equal(approvals.decideReport('70002','yes',old).ok,false);
  assert.equal(db.prepare('SELECT status FROM report_approval_requests WHERE id=?').get(old).status,'pending');
});
