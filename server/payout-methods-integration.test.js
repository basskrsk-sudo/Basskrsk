'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-payout-preference-'));
const db = require('./db');
const { signToken } = require('./auth');
const { registerPartnerRoutes } = require('./routes-partners');
const { registerOwnerRoutes } = require('./routes-owners');
const { normalizeProfile, ProfileCorrectionError } = require('./profile-corrections');

const routes = new Map(), router = {};
for (const verb of ['get','post','put','delete']) {
  router[verb] = (url,handler) => routes.set(verb.toUpperCase()+' '+url,handler);
}
registerPartnerRoutes(router);
registerOwnerRoutes(router);
async function invoke(verb,url,actor,body={},params={}) {
  const handler=routes.get(verb+' '+url);
  assert.ok(handler,'missing '+verb+' '+url);
  const response={
    status:0,body:null,
    writeHead(code){this.status=code},
    end(raw){this.body=JSON.parse(raw)},
  };
  const token=actor?signToken(actor):'';
  await handler({headers:{authorization:token?'Bearer '+token:''}},response,
    {params,query:{},body});
  return response;
}

test('registration saves payout methods, role-scoped profiles edit them safely',async()=>{
  const managerId=Number(db.prepare('INSERT INTO managers(mgr_code,login,password_hash,full_name,phone,active) VALUES(?,?,?,?,?,1)')
    .run('MGR-PAYOUT','mgr-payout','hash','Менеджер','79130000000').lastInsertRowid);
  db.prepare('INSERT INTO points(id,name,addr,icon,manager_id,active,is_hub) VALUES(?,?,?,?,?,1,0)')
    .run('payout-test-salon','Салон тест','Красноярск, ул. Тестовая, 1','🐾',managerId);
  const manager={role:'manager',id:managerId,login:'mgr-payout'};
  const newPartner=await invoke('POST','/api/managers/me/register-groomer',manager,{
    full_name:'Новый Грумер',phone:'+7 913 100 11 22',point_id:'payout-test-salon',
    login:'payout-groomer',password:'long-secret',personal_data_consent:true,
    payout_method:'sbp',
  });
  assert.equal(newPartner.status,201,newPartner.body?.error);
  const partner=db.prepare('SELECT * FROM partners WHERE login=?').get('payout-groomer');
  assert.equal(partner.payout_method,'sbp');
  const newOwner=await invoke('POST','/api/salon-owners',manager,{
    full_name:'Владелец салона',phone:'+7 913 200 11 22',point_id:'payout-test-salon',
    login:'payout-owner',password:'long-secret',payout_method:'bank_account',
  });
  assert.equal(newOwner.status,201,newOwner.body?.error);
  const owner=db.prepare('SELECT * FROM salon_owners WHERE login=?').get('payout-owner');
  assert.equal(owner.payout_method,'bank_account');
  const partnerActor={role:'partner',id:partner.id,login:partner.login};
  const ownerActor={role:'owner',id:owner.id,login:owner.login};
  assert.equal((await invoke('PUT','/api/partners/me/payout-method',ownerActor,{payout_method:'cash'})).status,401);
  assert.equal((await invoke('PUT','/api/owner/me/payout-method',partnerActor,{payout_method:'cash'})).status,401);
  assert.equal((await invoke('PUT','/api/partners/me/payout-method',partnerActor,{payout_method:'crypto'})).status,400);
  assert.equal((await invoke('PUT','/api/owner/me/payout-method',ownerActor,{payout_method:''})).status,400);
  assert.equal((await invoke('PUT','/api/partners/me/payout-method',partnerActor,{payout_method:'card'})).status,200);
  assert.equal((await invoke('PUT','/api/owner/me/payout-method',ownerActor,{payout_method:'cash'})).status,200);
  assert.equal((await invoke('GET','/api/partners/me',partnerActor)).body.partner.payout_method,'card');
  assert.equal((await invoke('GET','/api/owner/me',ownerActor)).body.owner.payout_method,'cash');
  assert.equal(db.prepare('SELECT payout_method FROM partners WHERE id=?').get(partner.id).payout_method,'card');
  assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(owner.id).payout_method,'cash');
  assert.throws(()=>normalizeProfile(partner,{payout_method:'unknown'}),ProfileCorrectionError);
  assert.equal(normalizeProfile(partner,{payout_method:'sbp'}).values.payout_method,'sbp');
  assert.equal((await invoke('PUT','/api/partners/me/payout-method',partnerActor,{payout_method:'mobile_balance'})).status,200);
  assert.equal((await invoke('PUT','/api/owner/me/payout-method',ownerActor,{payout_method:'mobile_balance'})).status,200);
  assert.equal((await invoke('GET','/api/partners/me',partnerActor)).body.partner.payout_method,'mobile_balance');
  assert.equal((await invoke('GET','/api/owner/me',ownerActor)).body.owner.payout_method,'mobile_balance');
  assert.equal(normalizeProfile(partner,{payout_method:'mobile_balance'}).values.payout_method,'mobile_balance');
  assert.equal(db.prepare('SELECT commission_rate FROM partners WHERE id=?').get(partner.id).commission_rate,partner.commission_rate);
});

test('legacy owner can select a payout method later',async()=>{
  const ownerId=Number(db.prepare('INSERT INTO salon_owners(login,password_hash,full_name,phone) VALUES(?,?,?,?)')
    .run('legacy-owner','hash','Старый владелец','79130000078').lastInsertRowid);
  assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(ownerId).payout_method,null);
  const result=await invoke('PUT','/api/owner/me/payout-method',{role:'owner',id:ownerId,login:'legacy-owner'},{payout_method:'sbp'});
  assert.equal(result.status,200);
  assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(ownerId).payout_method,'sbp');
});


test('separate payout timing: accumulation, self-only selection, private wallet, reversible choice',async()=>{
  const p=db.prepare("SELECT id,login,payout_method FROM partners WHERE login='payout-groomer'").get();
  const o=db.prepare("SELECT id,login,payout_method FROM salon_owners WHERE login='payout-owner'").get();
  const pa={role:'partner',id:p.id,login:p.login},oa={role:'owner',id:o.id,login:o.login};
  const pp='/api/partners/me/payout-mode',op='/api/owner/me/payout-mode';
  assert.equal((await invoke('GET',pp,pa)).body.payout_preference.mode,'accumulate');
  assert.equal((await invoke('GET',op,oa)).body.payout_preference.mode,'accumulate');
  assert.equal((await invoke('PUT',pp,oa,{mode:'yookassa',wallet:'410011234567890',wallet_confirmed:true})).status,401);
  assert.equal((await invoke('GET',op,pa)).status,401);
  for(const body of [{mode:'bad'},{mode:'yookassa',wallet:'123',wallet_confirmed:true},{mode:'yookassa',wallet:'410011234567890'}])
    assert.equal((await invoke('PUT',pp,pa,body)).status,400);
  const number='410011234567890';
  const saved=await invoke('PUT',pp,pa,{mode:'yookassa',wallet:number,wallet_confirmed:true,recipient_id:o.id,live_enabled:true});
  assert.equal(saved.status,200);
  assert.equal(saved.body.payout_preference.mode,'yookassa');
  assert.equal(saved.body.payout_preference.wallet_masked,'•••• 7890');
  assert.equal(saved.body.payout_preference.live_enabled,false);
  assert.equal(saved.body.payout_preference.wallet_verified,false);
  assert.ok(!JSON.stringify(saved.body).includes(number));
  const me=(await invoke('GET','/api/partners/me',pa)).body.partner;
  assert.equal(me.payout_preference.mode,'yookassa');assert.ok(!JSON.stringify(me).includes(number));
  assert.equal((await invoke('GET',op,oa)).body.payout_preference.mode,'accumulate');
  assert.equal((await invoke('PUT',op,oa,{mode:'yookassa',wallet:'410011234567891',wallet_confirmed:true})).status,200);
  assert.equal((await invoke('PUT',pp,pa,{mode:'yookassa',wallet:'',wallet_confirmed:true})).status,200);
  assert.equal((await invoke('PUT',pp,pa,{mode:'accumulate'})).body.payout_preference.mode,'accumulate');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM payout_mode_preferences WHERE role='partner' AND recipient_id=?").get(p.id).n,0);
  assert.equal(db.prepare('SELECT payout_method FROM partners WHERE id=?').get(p.id).payout_method,p.payout_method);
  assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(o.id).payout_method,o.payout_method);
  assert.equal((await invoke('GET',op,oa)).body.payout_preference.mode,'yookassa');
  db.prepare('UPDATE salon_owners SET active=0 WHERE id=?').run(o.id);
  assert.equal((await invoke('PUT',op,oa,{mode:'accumulate'})).status,404);
  db.prepare('UPDATE salon_owners SET active=1 WHERE id=?').run(o.id);
  await invoke('PUT',op,oa,{mode:'accumulate'});
});


test('only active superadmin can edit selected recipient payout mode, with consent and atomic redacted audit',async()=>{
  const p=db.prepare("SELECT id,login,payout_method FROM partners WHERE login='payout-groomer'").get();
  const o=db.prepare("SELECT id,login,payout_method FROM salon_owners WHERE login='payout-owner'").get();
  const makeAdmin=(login,role,active)=>({role:'admin',adminRole:role,login,id:Number(db.prepare(
    'INSERT INTO admins(login,password_hash,role,active) VALUES(?,?,?,?)').run(login,'hash',role,active).lastInsertRowid)});
  const superAdmin=makeAdmin('payout-super-admin','super',1);
  const ordinary=makeAdmin('payout-ordinary-admin','admin',1);
  const inactive=makeAdmin('payout-disabled-admin','super',0);
  const pp='/api/admin/partners/:id/payout-mode',op='/api/admin/salon-owners/:id/payout-mode';
  const params={id:String(p.id)},ownerParams={id:String(o.id)};
  const wallet='410011234567890',otherWallet='410019999997890';
  const patch={mode:'yookassa',wallet,partner_consent_confirmed:true};
  const pa={role:'partner',id:p.id,login:p.login},oa={role:'owner',id:o.id,login:o.login};
  for(const a of [ordinary,{...ordinary,adminRole:'super'},inactive]){
    assert.equal((await invoke('GET',pp,a,{},params)).status,403);
    assert.equal((await invoke('PUT',pp,a,patch,params)).status,403);
  }
  assert.equal((await invoke('PUT',pp,pa,patch,params)).status,401);
  assert.equal((await invoke('GET',op,oa,{},ownerParams)).status,401);
  assert.equal((await invoke('GET',pp,superAdmin,{},params)).body.payout_preference.mode,'accumulate');
  assert.equal((await invoke('PUT',pp,superAdmin,{...patch,partner_consent_confirmed:false,wallet_confirmed:true},params)).status,400);
  assert.equal((await invoke('PUT',pp,superAdmin,patch,{id:'0x1'})).status,404);
  assert.equal((await invoke('PUT',pp,superAdmin,patch,{id:'999999999'})).status,404);
  const before=db.prepare('SELECT count(*) n FROM account_profile_change_log').get().n;
  const ok=await invoke('PUT',pp,superAdmin,{...patch,recipient_id:o.id,live_enabled:true},params);
  assert.equal(ok.status,200,ok.body?.error);
  assert.equal(ok.body.payout_preference.mode,'yookassa');
  assert.equal(ok.body.payout_preference.wallet_masked,'•••• 7890');
  assert.equal(ok.body.payout_preference.wallet_verified,false);
  assert.equal(ok.body.payout_preference.live_enabled,false);
  assert.ok(!JSON.stringify(ok.body).includes(wallet));
  assert.equal((await invoke('GET','/api/partners/me/payout-mode',pa)).body.payout_preference.mode,'yookassa');
  assert.equal((await invoke('GET',op,superAdmin,{},ownerParams)).body.payout_preference.mode,'accumulate');
  assert.equal((await invoke('PUT',pp,superAdmin,{...patch,wallet:otherWallet},params)).status,200);
  assert.equal((await invoke('PUT',op,superAdmin,patch,ownerParams)).status,200);
  assert.equal((await invoke('GET','/api/owner/me/payout-mode',oa)).body.payout_preference.mode,'yookassa');
  const log=db.prepare('SELECT * FROM account_profile_change_log WHERE admin_id=? ORDER BY id').all(superAdmin.id);
  assert.equal(log.length,3);
  assert.equal(db.prepare('SELECT count(*) n FROM account_profile_change_log').get().n,before+3);
  assert.equal(log[0].subject_id,p.id);assert.equal(log[0].subject_type,'partner');
  assert.deepEqual(JSON.parse(log[0].changes_json).payout_mode,{old:'accumulate',new:'yookassa'});
  assert.equal(JSON.parse(log[1].changes_json).payout_wallet.new,'изменён');
  assert.equal(log[2].subject_type,'owner');
  assert.ok(!JSON.stringify(log).includes(wallet));
  assert.ok(!JSON.stringify(log).includes(otherWallet));
  // An audit storage failure must roll back the preference update.
  db.exec("CREATE TRIGGER fail_payout_mode_audit BEFORE INSERT ON account_profile_change_log BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.equal((await invoke('PUT',pp,superAdmin,{mode:'accumulate'},params)).status,500);
  assert.equal((await invoke('GET','/api/partners/me/payout-mode',pa)).body.payout_preference.mode,'yookassa');
  db.exec('DROP TRIGGER fail_payout_mode_audit');
  assert.equal((await invoke('PUT',pp,superAdmin,{mode:'accumulate'},params)).body.payout_preference.mode,'accumulate');
  db.prepare("UPDATE admins SET role='admin' WHERE id=?").run(superAdmin.id);
  assert.equal((await invoke('PUT',op,superAdmin,{mode:'accumulate'},ownerParams)).status,403);
  assert.equal((await invoke('GET','/api/owner/me/payout-mode',oa)).body.payout_preference.mode,'yookassa');
  assert.equal(db.prepare('SELECT payout_method FROM partners WHERE id=?').get(p.id).payout_method,p.payout_method);
  assert.equal(db.prepare('SELECT payout_method FROM salon_owners WHERE id=?').get(o.id).payout_method,o.payout_method);
  await invoke('PUT','/api/owner/me/payout-mode',oa,{mode:'accumulate'});
});
