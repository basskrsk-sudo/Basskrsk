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
