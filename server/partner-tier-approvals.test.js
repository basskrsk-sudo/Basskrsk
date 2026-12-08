'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hvost-tier-approval-'));
process.env.DATA_DIR=tmp;
process.env.TOKEN_SECRET='test-tier-approval-secret';
// Existing business-rule tests explicitly opt into the paused feature.
process.env.PARTNER_AUTO_TIER_REVIEW='1';
delete process.env.TG_TOKEN;
const db=require('./db');
const tiers=require('./partner-tiers');
const approvals=require('./partner-tier-approvals');
const now=new Date();
const month=tiers.currentMonthKey(now);
const pastMonth=tiers.currentMonthKey(new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-3,1)));
const graceMonth=tiers.currentMonthKey(new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-1,1)));

let counter=0;
function groomer(rate=0.18, confirmed=pastMonth){
  counter++;
  const id=Number(db.prepare(
    'INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,commission_rate,tier_confirmed_month,active) '+
    'VALUES (?,?,?,?,?,?,?,?,1)'
  ).run('RATE-'+counter,'tier-test-'+counter,'hash','Грумер '+counter,
    '7900555'+String(counter).padStart(4,'0'),'Салон '+counter,rate,confirmed).lastInsertRowid);
  return id;
}
function get(id){return db.prepare('SELECT * FROM partners WHERE id=?').get(id);}
function allFor(id){return db.prepare('SELECT * FROM partner_tier_approval_requests WHERE partner_id=? ORDER BY id').all(id);}
function latest(id){return allFor(id).at(-1);}
const adminId=Number(db.prepare(
  "INSERT INTO admins(login,password_hash,full_name,role,active) VALUES (?,?,?,?,1)"
).run('tier-super','hash','Тестовый супер-админ','super').lastInsertRowid);
db.prepare(
  "INSERT INTO admins(login,password_hash,full_name,role,telegram_chat_id,active) VALUES (?,?,?,?,?,1)"
).run('tier-normal','hash','Обычный админ','admin','712222222');

test('automatic check generates a pending approval without lowering the rate',async()=>{
  const id=groomer();
  const before=get(id);
  const result=await tiers.checkAndUpgradePartnerTier(id);
  assert.equal(result.direction,'pending_down');
  assert.equal(result.oldRate,0.18);
  assert.equal(result.newRate,0.15);
  assert.equal(get(id).commission_rate,0.18);
  assert.equal(get(id).tier_confirmed_month,before.tier_confirmed_month);
  assert.equal(latest(id).status,'pending');
  assert.equal(latest(id).month_key,month);
  const progress=tiers.getTierProgress(id);
  assert.equal(progress.currentRate,0.18);
  assert.equal(progress.pendingDowngradeApproval.requestId,latest(id).id);
  assert.equal(progress.pendingDowngradeApproval.proposedRate,0.15);
});

test('daily and post-sale rechecks do not generate repeated requests',async()=>{
  const id=db.prepare("SELECT id FROM partners WHERE partner_code='RATE-1'").get().id;
  const original=latest(id);
  await tiers.checkAndUpgradePartnerTier(id);
  await tiers.checkAllPartnerTiers();
  assert.equal(allFor(id).length,1);
  assert.equal(get(id).commission_rate,0.18);
  assert.equal(latest(id).id,original.id);
});

test('daily safety check skips baseline accounts, still reviews elevated tiers and referral-earned promotions',async()=>{
  const baseline=groomer(0.15);
  const elevated=groomer(0.18);
  const candidates=()=>new Set(tiers.dailyTierReviewCandidates().map(row=>row.id));
  assert.equal(candidates().has(baseline),false,'baseline groomer needs no daily revenue scan');
  assert.equal(candidates().has(elevated),true,'elevated tier still requires grace-period review');
  const referrer=groomer(0.15);
  db.prepare("UPDATE partners SET partner_type='referrer',commission_rate=0 WHERE id=?").run(referrer);
  assert.equal(candidates().has(referrer),false,'referral-only partner has no sales tier');
  // Only referral count changed: no sale is required to earn a tier upgrade.
  for(let i=0;i<3;i++){
    const id=groomer(0.15);
    db.prepare('UPDATE partners SET referred_by_partner_id=? WHERE id=?').run(baseline,id);
  }
  assert.equal(candidates().has(baseline),true);
  // Do not create unrelated pending downgrade approvals in this test.
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(elevated);
  await tiers.checkAllPartnerTiers();
  assert.equal(get(baseline).commission_rate,0.18);
  assert.equal(candidates().has(baseline),true,'new high tier remains eligible for later reviews');
  assert.equal(get(referrer).commission_rate,0);
});
test('a new proposal is visible to linked superadmins only',async()=>{
  const proposal=latest(1);
  assert.equal(approvals.requestCardList('712222222').ok,false);
  assert.equal(approvals.requestCardList('712222223').ok,false);
  db.prepare('UPDATE admins SET telegram_chat_id=? WHERE id=?')
    .run('711111111',adminId);
  assert.equal(approvals.activeSuperAdmin('711111111').id,adminId);
  const cards=approvals.requestCardList('711111111');
  assert.equal(cards.ok,true);
  assert.equal(cards.cards.length,1);
  const card=cards.cards[0];
  assert.match(card.message,/Согласование снижения комиссии грумера/);
  assert.match(card.message,/18%/);
  assert.match(card.message,/15%/);
  assert.match(card.message,/До вашего одобрения комиссия не меняется/);
  assert.equal(card.reply_markup.inline_keyboard[0][0].callback_data,'tier:approve:'+proposal.id);
  assert.equal(card.reply_markup.inline_keyboard[1][0].callback_data,'tier:reject:'+proposal.id);
  assert.equal((await approvals.decideTierDowngrade('712222222','approve',proposal.id)).ok,false);
  assert.equal(get(1).commission_rate,0.18);
});

test('Telegram notifications are retried and do not duplicate successful notices',async()=>{
  let attempts=0;
  const failure=await approvals.notifyPendingTierApprovals(async()=>{
    attempts++;return {ok:false,data:{ok:false},status:503};
  });
  assert.equal(failure.failed,1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM partner_tier_approval_notices').get().c,0);
  let sent=0;
  const success=await approvals.notifyPendingTierApprovals(async(chat,text,options)=>{
    sent++;
    assert.equal(String(chat),'711111111');
    assert.match(text,/Грумер 1/);
    assert.ok(options.reply_markup.inline_keyboard.length===2);
    return {ok:true,data:{ok:true}};
  });
  assert.equal(success.delivered,1);
  assert.equal(sent,1);
  await approvals.notifyPendingTierApprovals(async()=>{sent++;return {ok:true,data:{ok:true}};});
  assert.equal(sent,1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM partner_tier_approval_notices').get().c,1);
});

test('superadmin acceptance lowers rate atomically exactly once and audits actor',async()=>{
  const id=1,requestId=latest(id).id;
  const approved=await approvals.decideTierDowngrade('711111111','approve',requestId);
  assert.equal(approved.ok,true);
  assert.match(approved.message,/18% → 15%/);
  assert.equal(get(id).commission_rate,0.15);
  assert.equal(get(id).tier_confirmed_month,month);
  const row=latest(id);
  assert.equal(row.status,'approved');
  assert.equal(row.decided_by_admin_id,adminId);
  assert.equal(row.decided_by_admin_login,'tier-super');
  assert.ok(row.decided_at);
  assert.equal((await approvals.decideTierDowngrade('711111111','approve',requestId)).ok,false);
  assert.equal(allFor(id).length,1);
  assert.equal(get(id).commission_rate,0.15);
  await tiers.checkAndUpgradePartnerTier(id);
  assert.equal(allFor(id).length,1);
});

test('rejection preserves the current percentage and prevents repeated requests this month',async()=>{
  const id=groomer(0.2);
  await tiers.checkAndUpgradePartnerTier(id);
  const request=latest(id);
  assert.equal(request.old_rate,0.2);
  assert.equal(request.new_rate,0.15);
  const rejected=await approvals.decideTierDowngrade('711111111','reject',request.id);
  assert.equal(rejected.ok,true);
  assert.match(rejected.message,/остаётся 20%/);
  assert.equal(get(id).commission_rate,0.2);
  assert.equal(latest(id).status,'rejected');
  await tiers.checkAndUpgradePartnerTier(id);
  await tiers.checkAndUpgradePartnerTier(id);
  assert.equal(allFor(id).length,1);
  assert.equal(get(id).commission_rate,0.2);
});

test('outdated approval cannot override a newly edited rate',async()=>{
  const id=groomer();
  await tiers.checkAndUpgradePartnerTier(id);
  const request=latest(id).id;
  db.prepare('UPDATE partners SET commission_rate=0.2 WHERE id=?').run(id);
  const attempted=await approvals.decideTierDowngrade('711111111','approve',request);
  assert.equal(attempted.ok,false);
  assert.match(attempted.message,/устарела/);
  assert.equal(latest(id).status,'stale');
  assert.equal(get(id).commission_rate,0.2);
});

test('outdated proposal from a previous month never changes rate',async()=>{
  const id=groomer();
  await tiers.checkAndUpgradePartnerTier(id);
  const request=latest(id).id;
  db.prepare('UPDATE partner_tier_approval_requests SET month_key=? WHERE id=?')
    .run(pastMonth,request);
  const result=await approvals.decideTierDowngrade('711111111','approve',request);
  assert.equal(result.ok,false);
  assert.equal(get(id).commission_rate,0.18);
  assert.equal(latest(id).status,'stale');
});

test('grace period holds the rate and does not ask for approval early',async()=>{
  const id=groomer(0.2,graceMonth);
  assert.equal(await tiers.checkAndUpgradePartnerTier(id),null);
  assert.equal(get(id).commission_rate,0.2);
  assert.equal(allFor(id).length,0);
});

test('an earned tier can still increase automatically and clears pending approvals',async()=>{
  const id=groomer(0.18);
  await tiers.checkAndUpgradePartnerTier(id);
  assert.equal(latest(id).status,'pending');
  // Seven referrals qualify for Expert, even with zero sales.
  for(let i=0;i<7;i++){
    const refId=groomer(0.15);
    db.prepare('UPDATE partners SET referred_by_partner_id=? WHERE id=?').run(id,refId);
  }
  const changed=await tiers.checkAndUpgradePartnerTier(id);
  assert.equal(changed.direction,'up');
  assert.equal(changed.newRate,0.2);
  assert.equal(get(id).commission_rate,0.2);
  assert.equal(latest(id).status,'stale');
  assert.equal((await approvals.decideTierDowngrade('711111111','approve',latest(id).id)).ok,false);
});

test('a proposal cannot be approved once groomer becomes inactive',async()=>{
  const id=groomer();
  await tiers.checkAndUpgradePartnerTier(id);
  const request=latest(id).id;
  db.prepare('UPDATE partners SET active=0 WHERE id=?').run(id);
  assert.equal((await approvals.decideTierDowngrade('711111111','approve',request)).ok,false);
  assert.equal(get(id).commission_rate,0.18);
});

test('bot menu, command and callback only expose the super-admin approval path',()=>{
  const poller=fs.readFileSync(path.join(__dirname,'telegram-login-poller.js'),'utf8');
  const tiersSource=fs.readFileSync(path.join(__dirname,'partner-tiers.js'),'utf8');
  const groomerHtml=fs.readFileSync(path.join(__dirname,'../public/taiga-groomer.html'),'utf8');
  assert.match(poller,/tierApprovals\.decideTierDowngrade\(chat\.id/);
  assert.match(poller,/tierApprovals\.activeSuperAdmin\(chatId\)/);
  assert.match(poller,/\/tierapprovals/);
  assert.match(poller,/String\(chat\.id\) === String\(callback\.from\?\.id\)/);
  assert.doesNotMatch(tiersSource,/await notifyTierChange\(partner, earnedTier, revenue, referralsCount, 'down'\)/);
  assert.match(groomerHtml,/Без одобрения процент не изменится/);
});

test('tier approval scheduler parks when idle, preserves pending retries and wakes immediately',async()=>{
  const {DatabaseSync}=require('node:sqlite');
  const isolated=new DatabaseSync(':memory:');
  isolated.exec("CREATE TABLE partner_tier_approval_requests (id INTEGER PRIMARY KEY,status TEXT NOT NULL);");
  const tasks=new Map();
  let nowMs=0,nextId=0,sends=0,delayObserved=[];
  const scheduler=approvals.createTierApprovalScheduler({
    database:isolated,now:()=>nowMs,
    setTimer:(fn,delay)=>{
      const task={id:++nextId,fn,delay,unref(){}};
      tasks.set(task.id,task);
      return task;
    },
    clearTimer:task=>tasks.delete(task.id),
    notify:async()=>{sends++;return {delivered:0,failed:0};},
  });
  const nextDelay=()=>[...tasks.values()][0]?.delay;
  async function fire(){
    const task=[...tasks.values()][0];
    assert.ok(task,'scheduled worker expected');
    tasks.delete(task.id);
    nowMs+=task.delay;
    task.fn();
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setImmediate(resolve));
  }
  try{
    scheduler.start();
    scheduler.start();
    assert.equal(tasks.size,1,'repeated start must not add pollers');
    assert.equal(nextDelay(),0,'recovery check on startup');
    await fire();
    assert.equal(sends,1);
    assert.equal(nextDelay(),undefined,'a resolved/empty queue must park without new timers');
    assert.equal(tasks.size,0);

    isolated.exec("INSERT INTO partner_tier_approval_requests(status) VALUES ('pending')");
    scheduler.wake();
    assert.equal(nextDelay(),0,'new proposal must preempt idle timer');
    assert.equal(tasks.size,1);
    await fire();
    assert.equal(sends,2);
    assert.equal(nextDelay(),approvals.TIER_APPROVAL_RETRY_MS,
      'pending proposals retain ten-minute retry interval');

    isolated.exec("UPDATE partner_tier_approval_requests SET status='approved'");
    scheduler.wake();
    await fire();
    assert.equal(nextDelay(),undefined,'a resolved/empty queue must park without new timers');
    assert.equal(tasks.size,0);
    assert.equal(sends,3);
    scheduler.stop();
    assert.equal(tasks.size,0,'stop must cancel next probe');
  }finally{
    scheduler.stop();isolated.close();
  }
});

test('a new downgrade request wakes notification only after the SQLite commit',()=>{
  const source=fs.readFileSync(path.join(__dirname,'partner-tier-approvals.js'),'utf8');
  assert.match(source,/db\.exec\('COMMIT'\);\s*\/\/ Only wake[\s\S]*?wakeTierApprovalNotifications\(\)/);
  const tiersSource=fs.readFileSync(path.join(__dirname,'partner-tiers.js'),'utf8');
  assert.doesNotMatch(tiersSource,/approvals\.notifyPendingTierApprovals\(\)/,
    'no parallel sends before the scheduler processes the new request');
  const bot=fs.readFileSync(path.join(__dirname,'telegram-login-poller.js'),'utf8');
  assert.match(bot,/tierApprovals\.startTierApprovalNotifications\(\)/);
  assert.match(bot,/tierApprovals\.stopTierApprovalNotifications\(\)/);
  assert.doesNotMatch(source,/setInterval\(/,'worker must not poll idle DB on a fixed interval');
});

test('automatic tier reviews are off by default, even with the legacy daily flag',async()=>{
  const {automaticTierReviewEnabled,dailyTierReviewEnabled}=require('./partner-tier-policy');
  assert.equal(automaticTierReviewEnabled({}),false);
  assert.equal(automaticTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'0'}),false);
  assert.equal(automaticTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'true'}),false);
  assert.equal(dailyTierReviewEnabled({PARTNER_DAILY_TIER_REVIEW:'1'}),false);
  assert.equal(automaticTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'1'}),true);
  assert.equal(dailyTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'1'}),false);
  assert.equal(dailyTierReviewEnabled({PARTNER_AUTO_TIER_REVIEW:'1',PARTNER_DAILY_TIER_REVIEW:'1'}),true);

  const id=groomer(0.15,null);
  // A qualifying partner still earns the higher tier when checks are
  // re-enabled, but no automatic change may occur during the pause.
  for(let i=0;i<7;i++){
    const invited=groomer(0.15);
    db.prepare('UPDATE partners SET referred_by_partner_id=? WHERE id=?').run(id,invited);
  }
  const oldEnv=process.env.PARTNER_AUTO_TIER_REVIEW;
  const oldDaily=process.env.PARTNER_DAILY_TIER_REVIEW;
  const prepare=db.prepare,exec=db.exec;
  delete process.env.PARTNER_AUTO_TIER_REVIEW;
  process.env.PARTNER_DAILY_TIER_REVIEW='1';
  try{
    db.prepare=()=>assert.fail('paused automatic review must not prepare SQL');
    db.exec=()=>assert.fail('paused automatic review must not start a transaction');
    assert.equal(await tiers.checkAndUpgradePartnerTier(id),null);
    await tiers.checkAllPartnerTiers();
    approvals.startTierApprovalNotifications();
    approvals.wakeTierApprovalNotifications();
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setTimeout(resolve,20));
    db.prepare=prepare;db.exec=exec;
    assert.equal(get(id).commission_rate,0.15);
    assert.equal(allFor(id).length,0);
    const progress=tiers.getTierProgress(id);
    assert.equal(progress.referralsCount,7);
    assert.equal(progress.currentRate,0.15);
    assert.ok(progress.nextTier);
    // Daily/event logic is restored by explicit opt-in, not by changing a rate.
    process.env.PARTNER_AUTO_TIER_REVIEW='1';
    const result=await tiers.checkAndUpgradePartnerTier(id);
    assert.equal(result.direction,'up');
    assert.equal(get(id).commission_rate,0.2);
  }finally{
    db.prepare=prepare;db.exec=exec;
    approvals.stopTierApprovalNotifications();
    if(oldEnv===undefined)delete process.env.PARTNER_AUTO_TIER_REVIEW;else process.env.PARTNER_AUTO_TIER_REVIEW=oldEnv;
    if(oldDaily===undefined)delete process.env.PARTNER_DAILY_TIER_REVIEW;else process.env.PARTNER_DAILY_TIER_REVIEW=oldDaily;
  }
});

test.after(()=>{
  try{db.close();}catch(_){}
  fs.rmSync(tmp,{recursive:true,force:true});
});

test('daily read-only worker selects the same candidate IDs as the live query',async()=>{
  const {readTierReviewCandidates}=require('./tier-review-reader');
  const expected=tiers.dailyTierReviewCandidates().map(row=>row.id);
  const rows=await readTierReviewCandidates(db.DB_PATH,0.15,3);
  assert.deepEqual(rows.map(row=>row.id),expected);
});
test('daily tier scan is single flight, yields and rechecks account status after its read',async()=>{
  let release,scans=0,yields=0;
  const seen=[];
  const job=tiers.createDailyTierReviewJob({
    readCandidates:()=>{scans++;return new Promise(resolve=>{release=resolve;});},
    isActive:id=>id!==2,
    review:async id=>{seen.push(id);},
    yieldTurn:async()=>{yields++;await new Promise(resolve=>setImmediate(resolve));},
  });
  const first=job(),second=job();
  assert.equal(first,second);
  assert.equal(scans,1);
  let timerRan=false;
  await new Promise(resolve=>setImmediate(()=>{timerRan=true;resolve();}));
  assert.equal(timerRan,true);
  release([{id:1},{id:2},{id:3}]);
  await first;
  assert.deepEqual(seen,[1,3]);
  assert.equal(yields,3);
  const next=job();assert.equal(scans,2);
  release([]);await next;
});
