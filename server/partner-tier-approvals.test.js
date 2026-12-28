'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
function isolated(name,deps={}){
 const module={exports:{}};
 vm.runInNewContext(read(name),{module,exports:module.exports,require:id=>{a.ok(Object.hasOwn(deps,id),'Unexpected dependency '+id);return deps[id];}});
 return module.exports;
}
test('legacy flags cannot restore automatic commission changes',()=>{
 const policy=require('./partner-tier-policy');
 for(const env of [{},{PARTNER_AUTO_TIER_REVIEW:'1'},{PARTNER_AUTO_TIER_REVIEW:'1',PARTNER_DAILY_TIER_REVIEW:'1'}]){
  a.equal(policy.automaticTierReviewEnabled(env),false);a.equal(policy.dailyTierReviewEnabled(env),false);
 }
});
test('retired actions perform no reads, writes, worker scans, timers or sends',async()=>{
 const tiers=isolated('partner-tiers.js'),approvals=isolated('partner-tier-approvals.js');
 a.equal(await tiers.checkAndUpgradePartnerTier(1),null);
 await tiers.checkAllPartnerTiers();await tiers.createDailyTierReviewJob({readCandidates:()=>a.fail('scan')})();
 a.equal(tiers.dailyTierReviewCandidates().length,0);
 a.equal(approvals.requestTierDowngrade({partner:{id:1}},{rate:0.15}),null);
 a.equal(approvals.markPendingStale(1),0);
 a.equal(approvals.requestCardList('123').ok,false);
 for(const action of ['approve','reject'])a.equal((await approvals.decideTierDowngrade('123',action,1)).ok,false);
 a.equal((await approvals.notifyPendingTierApprovals(()=>a.fail('send'))).delivered,0);
 approvals.startTierApprovalNotifications();approvals.wakeTierApprovalNotifications();approvals.stopTierApprovalNotifications();
 const s=approvals.createTierApprovalScheduler({setTimer:()=>a.fail('timer')});s.start();s.wake();s.stop();
});
test('stored individual rates and historical approval rows remain unchanged',async()=>{
 const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(':memory:');
 try{
  db.exec("CREATE TABLE partners(id INTEGER PRIMARY KEY,partner_type TEXT,commission_rate REAL); INSERT INTO partners VALUES (1,'groomer',0.15),(2,'groomer',0.175),(3,'groomer',0.2),(4,'referrer',0); CREATE TABLE partner_tier_approval_requests(id INTEGER PRIMARY KEY,status TEXT); INSERT INTO partner_tier_approval_requests VALUES(1,'pending'),(2,'approved');");
  const snapshot=()=>JSON.stringify([db.prepare('SELECT * FROM partners ORDER BY id').all(),db.prepare('SELECT * FROM partner_tier_approval_requests ORDER BY id').all()]);
  const before=snapshot();db.exec('PRAGMA query_only=ON');
  const tiers=isolated('partner-tiers.js',{'./db':db}),approvals=isolated('partner-tier-approvals.js',{'./db':db});
  for(const [id,rate] of [[1,0.15],[2,0.175],[3,0.2],[4,0]]){
   const p=tiers.getTierProgress(id);a.equal(p.currentRate,rate);a.equal(p.nextTier,null);a.equal(p.retired,true);
   a.equal(await tiers.checkAndUpgradePartnerTier(id),null);a.equal((await approvals.decideTierDowngrade('123','approve',id)).ok,false);
  }
  a.equal(snapshot(),before);
 }finally{db.close();}
});

test('retired tier triggers and old UI are absent; manual rates and paid notices remain',()=>{
 const server=read('server.js'),payment=read('routes-payment.js'),bot=read('telegram-login-poller.js'),partners=read('routes-partners.js');
 a.doesNotMatch(server,/partnerTierReviewTimer|dailyTierReviewEnabled|checkAllPartnerTiers|tryAcquire\('tier_review'\)/);
 a.doesNotMatch(payment,/checkPartnerTierForOrder|automaticTierReviewEnabled|require\('\.\/partner-tiers'\)/);
 a.match(payment,/sendPaidOrderNotifications\(order,items\)/);
 a.doesNotMatch(bot,/tierApprovals\.|command: 'tierapprovals'|callback_data: 'tier:list'/);
 a.match(bot,/Автоматические уровни отключены\. Ставка не изменена/);
 a.match(partners,/PARTNER_TIERS_RETIRED/);
 a.match(partners,/commission_rate \?\? existing\.commission_rate/);
 const publicFile=name=>fs.readFileSync(path.join(__dirname,'..','public',name),'utf8');
 const groomer=publicFile('taiga-groomer.html'),index=publicFile('index.html'),admin=publicFile('taiga-admin.html');
 a.doesNotMatch(groomer,/tier-progress|tier-grace-warning|renderTierProgress|TIER_NAME_BY_RATE|Старший партнёр|Эксперт/);
 a.match(groomer,/COMMISSION = data.user.commission_rate \?\? null/);
 a.match(groomer,/displayCommissionRate\(COMMISSION\)/);
 const start=groomer.indexOf('function displayCommissionRate('),end=groomer.indexOf('async function renderReferralBonuses()',start);
 const format=new Function(groomer.slice(start,end)+';return displayCommissionRate;')();
 a.equal(format(0),'0%');a.equal(format(0.175),'17,5%');a.equal(format(null),'—');
 a.doesNotMatch(index,/Старший партнёр|Эксперт|class="tiers-grid"/);
 a.match(index,/1 000 ₽ за новую точку после достижения 1 000 ₽ оплаченной выручки за вычетом возвратов/);
 a.match(admin,/body: \{ commission_rate: rate \}/);
 a.doesNotMatch(admin,/Старший партнёр|Эксперт/);
 a.match(admin,/Number\(\(Number\(p.commission_rate\)\*100\)\.toPrecision\(15\)\)/);
});
