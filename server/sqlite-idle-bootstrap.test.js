'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');

const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hm-sqlite-idle-'));
const projectRoot=path.join(__dirname,'..');
const databaseFile=path.join(directory,'taiga.db');
function bootstrap(dataDir=directory){
  const script=[
    "const {DatabaseSync}=require('node:sqlite');",
    "const actualPrepare=DatabaseSync.prototype.prepare;",
    "let pragmaTableInfoCalls=0,legacyOrderScans=0,ownerReferralScans=0,catalogScans=0,salonGalleryScans=0,salonPartnerScans=0,salonDateWrites=0;",
    "DatabaseSync.prototype.prepare=function(sql,...args){if(/^PRAGMA\\s+table_info\\(/i.test(String(sql)))pragmaTableInfoCalls++;if(String(sql).includes(\"SELECT customer_phone, created_at FROM orders WHERE status != 'pending'\"))legacyOrderScans++;if(String(sql).includes(\"SELECT mp.id,pr.recipient_id\"))ownerReferralScans++;if(String(sql).includes('SELECT id, name, category FROM products'))catalogScans++;if(String(sql).includes('SELECT id, salon_photo_url, salon_photo_urls FROM points'))salonGalleryScans++;if(String(sql).includes('SELECT point_id, salon_tagline, salon_description, salon_photo_url,'))salonPartnerScans++;if(String(sql).includes(\"UPDATE points SET salon_page_updated_at = '1970-01-01T00:00:00.000Z'\"))salonDateWrites++;return actualPrepare.call(this,sql,...args);};",
    "const db=require('./server/db');",
    "const version=db.prepare('PRAGMA schema_version').get().schema_version;",
    "const changes=db.prepare('SELECT total_changes() AS changes').get().changes;",
    "const mode=db.prepare('PRAGMA journal_mode').get().journal_mode;",
    "const exportedMode=db.JOURNAL_MODE;",
    "const names=['trg_partner_first_purchase_promo_insert','trg_point_first_purchase_promo_insert'];",
    "const triggers=names.map(name=>db.prepare(\"SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?\").get(name)?.sql||null);",
    "console.log('BOOT_RESULT:'+JSON.stringify({version,changes,mode,exportedMode,triggers,pragmaTableInfoCalls,legacyOrderScans,ownerReferralScans,catalogScans,salonGalleryScans,salonPartnerScans,salonDateWrites}));",
    "db.close();",
  ].join('\n');
  const result=spawnSync(process.execPath,['-e',script],{
    cwd:projectRoot,
    env:{...process.env,DATA_DIR:dataDir},
    encoding:'utf8',
    timeout:30000,
  });
  assert.equal(result.status,0,'SQLite bootstrap failed: '+(result.stderr||result.stdout));
  const output=result.stdout.split(/\r?\n/).find(line=>line.startsWith('BOOT_RESULT:'));
  assert.ok(output,'missing bootstrap metrics: '+result.stdout);
  return JSON.parse(output.slice('BOOT_RESULT:'.length));
}

test('a second SQLite startup preserves schema and performs zero data changes',()=>{
  const first=bootstrap();
  assert.ok(first.version>0);
  assert.equal(first.mode,'delete','fresh SQLite databases must retain the safe default');
  assert.equal(first.exportedMode,first.mode);
  assert.ok(first.triggers.every(Boolean));
  // An account without purchases keeps NULL last_order_at indefinitely:
  // it must not force a complete order-history scan on every restart.
  const seeded=new DatabaseSync(databaseFile);
  seeded.prepare('INSERT INTO customers(phone) VALUES(?)').run('79002000999');
  seeded.close();
  const second=bootstrap();
  assert.equal(second.version,first.version,
    'no repeated DROP/CREATE trigger and schema metadata writes');
  assert.equal(second.changes,0,'fully migrated idle database has no data writes');
  assert.equal(second.mode,'delete','a restart must not enable WAL');
  assert.equal(second.exportedMode,second.mode);
  assert.equal(second.legacyOrderScans,0,'one-time legacy customer scan must not repeat');
  assert.equal(first.ownerReferralScans,1,'legacy owner threshold repair runs once');
  assert.equal(second.ownerReferralScans,0,'completed owner threshold repair must not repeat');
  for(const key of ['catalogScans','salonGalleryScans','salonPartnerScans','salonDateWrites']){
    assert.equal(first[key],1,key+' runs once');
    assert.equal(second[key],0,key+' must not repeat');
  }
  assert.ok(second.pragmaTableInfoCalls<=70,
    'startup should read each table schema once (23 tables, not 151 PRAGMA queries): '+
    second.pragmaTableInfoCalls);
  assert.ok(first.pragmaTableInfoCalls<=70,
    'new-database startup also uses bounded schema lookups');
});


test('existing WAL stays WAL, an offline DELETE conversion survives subsequent deploys',()=>{
  const isolated=fs.mkdtempSync(path.join(os.tmpdir(),'hm-sqlite-existing-wal-'));
  const file=path.join(isolated,'taiga.db');
  try {
    // Model a legacy production DB which has already opted into persistent WAL.
    const seed=new DatabaseSync(file);
    assert.equal(seed.prepare('PRAGMA journal_mode=WAL').get().journal_mode,'wal');
    seed.close();
    const existing=bootstrap(isolated);
    assert.equal(existing.mode,'wal','normal boot must not auto-convert a live WAL DB');
    assert.equal(existing.exportedMode,'wal');
    // Offline switch can only be performed after stopping the site and
    // verifying an independent backup. This disposable fixture models that.
    const offline=new DatabaseSync(file);
    try {
      assert.equal(offline.prepare('PRAGMA journal_mode=DELETE').get().journal_mode,'delete');
    } finally {offline.close();}
    const converted=bootstrap(isolated);
    assert.equal(converted.mode,'delete','a new deployment must never silently undo an offline DELETE switch');
    assert.equal(converted.exportedMode,'delete');
    assert.equal(converted.version,existing.version,'journal selection must not trigger a schema migration');
  } finally { fs.rmSync(isolated,{recursive:true,force:true}); }
});

test('a legacy promo trigger is repaired once; new referrers never get buyer promos',()=>{
  const old=new DatabaseSync(databaseFile);
  old.exec(`
    DROP TRIGGER trg_partner_first_purchase_promo_insert;
    CREATE TRIGGER trg_partner_first_purchase_promo_insert
    AFTER INSERT ON partners
    WHEN NEW.first_purchase_promo_code IS NULL
    BEGIN
      UPDATE partners SET first_purchase_promo_code =
        printf('HV20-G-%03d', NEW.id) WHERE id=NEW.id;
    END;
  `);
  old.close();
  const repaired=bootstrap();
  assert.match(repaired.triggers[0],/NEW\.partner_type\s*=\s*'groomer'/);
  assert.match(repaired.triggers[1],/first_purchase_point_promo_numbers/);
  const again=bootstrap();
  assert.equal(again.version,repaired.version,
    'after one legacy repair the trigger stays unchanged on next reboot');
  const db=new DatabaseSync(databaseFile);
  try{
    db.prepare('INSERT INTO points(id,name,addr,icon) VALUES(?,?,?,?)')
      .run('perf-idle-point','Тестовая грумерская','Красноярск, тест','🐾');
    const add=db.prepare(`
      INSERT INTO partners
        (partner_code,login,password_hash,full_name,phone,point_name,partner_type,commission_rate)
      VALUES (?,?,?,?,?,?,?,?)
    `);
    const groomer=add.run('GR-PERF-1','perf-groomer','hash','Тест грумер',
      '79002000001','Тестовая грумерская','groomer',0.15).lastInsertRowid;
    const referrer=add.run('GR-PERF-2','perf-referrer','hash','Тест рекомендатель',
      '79002000002','Рекомендатель без стойки','referrer',0).lastInsertRowid;
    assert.match(db.prepare('SELECT first_purchase_promo_code AS code FROM partners WHERE id=?')
      .get(groomer).code,/^HV20-G-\d+$/);
    assert.equal(db.prepare('SELECT first_purchase_promo_code AS code FROM partners WHERE id=?')
      .get(referrer).code,null,'referral-only partners get no buyer discount');
    assert.match(db.prepare('SELECT first_purchase_promo_code AS code FROM points WHERE id=?')
      .get('perf-idle-point').code,/^HV20-\d+$/);
  }finally{db.close();}
});
test('legacy catalog and salon repair is one-time, including protection for cleared current pages',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-legacy-catalog-salon-'));
  const filename=path.join(dir,'taiga.db');
  const keys=['legacy_product_categories_v1','legacy_salon_pages_gallery_v1'];
  try{
    bootstrap(dir);
    const seed=new DatabaseSync(filename);
    try{
      seed.prepare('DELETE FROM site_settings WHERE key IN (?,?)').run(...keys);
      const addProduct=seed.prepare('INSERT INTO products(slug,name,category,icon,desc,comp) VALUES(?,?,?,?,?,?)');
      addProduct.run('legacy-chew','Трахея','chews','🐾','test','[]');
      addProduct.run('legacy-walk','Старый поводок','walk','🐾','test','[]');
      addProduct.run('legacy-accessory','Миска','toys','🐾','test','[]');
      const point=seed.prepare('INSERT INTO points(id,name,addr,icon,salon_photo_url,salon_page_updated_at) VALUES(?,?,?,?,?,?)');
      point.run('legacy-gallery','Галерея','Адрес','🐾','/old.jpg',null);
      point.run('legacy-page','Старая страница','Адрес','🐾',null,null);
      point.run('current-cleared','Современная страница','Адрес','🐾',null,'2026-12-01T12:00:00.000Z');
      point.run('current-gallery','Современная галерея','Адрес','🐾','/new.jpg','2026-12-01T12:00:00.000Z');
      point.run('legacy-existing','Своя страница','Адрес','🐾',null,null);
      seed.prepare('UPDATE points SET salon_vk=? WHERE id=?').run('https://vk.com/existing','legacy-existing');
      const partner=seed.prepare('INSERT INTO partners(partner_code,login,password_hash,full_name,phone,point_name,point_id,salon_tagline,salon_photo_url) VALUES(?,?,?,?,?,?,?,?,?)');
      partner.run('GR-LEG-1','legacy-page','hash','Тест','79002000011','Точка','legacy-page','Старый слоган','/partner.jpg');
      partner.run('GR-LEG-2','current-cleared','hash','Тест','79002000012','Точка','current-cleared','Не восстанавливать','/stale.jpg');
      partner.run('GR-LEG-3','legacy-existing','hash','Тест','79002000013','Точка','legacy-existing','Не перезаписывать','/stale.jpg');
    }finally{seed.close();}
    const migrated=bootstrap(dir);
    for(const key of ['catalogScans','salonGalleryScans','salonPartnerScans','salonDateWrites'])assert.equal(migrated[key],1);
    const db=new DatabaseSync(filename);
    try{
      const getProduct=slug=>db.prepare('SELECT category FROM products WHERE slug=?').get(slug).category;
      const getPoint=id=>db.prepare('SELECT * FROM points WHERE id=?').get(id);
      assert.equal(getProduct('legacy-chew'),'treats');
      assert.equal(getProduct('legacy-walk'),'accessories');
      assert.equal(getProduct('legacy-accessory'),'accessories');
      assert.deepEqual(JSON.parse(getPoint('legacy-gallery').salon_photo_urls),['/old.jpg']);
      assert.equal(getPoint('legacy-page').salon_tagline,'Старый слоган');
      assert.deepEqual(JSON.parse(getPoint('legacy-page').salon_photo_urls),['/partner.jpg']);
      assert.equal(getPoint('legacy-page').salon_page_updated_at,'1970-01-01T00:00:00.000Z');
      assert.equal(getPoint('current-cleared').salon_tagline,null);
      assert.equal(getPoint('current-cleared').salon_photo_url,null);
      assert.equal(getPoint('current-gallery').salon_photo_urls,'[]');
      assert.equal(getPoint('legacy-existing').salon_vk,'https://vk.com/existing');
      assert.equal(getPoint('legacy-existing').salon_tagline,null);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM site_settings WHERE key IN (?,?)').get(...keys).n,2);
      // A deliberately changed current catalog category or cleared page must
      // not be reverted by a historical migration on the next boot.
      db.prepare('UPDATE products SET category=? WHERE slug=?').run('toys','legacy-accessory');
      db.prepare("UPDATE points SET salon_tagline=NULL,salon_photo_url=NULL,salon_photo_urls='[]',salon_page_updated_at=? WHERE id=?")
        .run('2026-12-07T10:00:00.000Z','legacy-page');
    }finally{db.close();}
    const second=bootstrap(dir);
    assert.equal(second.changes,0);
    for(const key of ['catalogScans','salonGalleryScans','salonPartnerScans','salonDateWrites'])assert.equal(second[key],0);
    const final=new DatabaseSync(filename);
    try{
      assert.equal(final.prepare("SELECT category FROM products WHERE slug='legacy-accessory'").get().category,'toys');
      assert.equal(final.prepare("SELECT salon_tagline FROM points WHERE id='legacy-page'").get().salon_tagline,null);
    }finally{final.close();}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('failed historical catalog migration rolls back its changes and marker before retry',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-legacy-catalog-retry-'));
  const filename=path.join(dir,'taiga.db');
  try{
    bootstrap(dir);
    const seed=new DatabaseSync(filename);
    try{
      seed.prepare("DELETE FROM site_settings WHERE key='legacy_product_categories_v1'").run();
      const add=seed.prepare('INSERT INTO products(slug,name,category,icon,desc,comp) VALUES(?,?,?,?,?,?)');
      add.run('rollback-1','Первый','chews','🐾','test','[]');
      add.run('rollback-2','Второй','walk','🐾','test','[]');
      seed.exec("CREATE TRIGGER test_fail_legacy_category BEFORE UPDATE OF category ON products WHEN OLD.slug='rollback-2' BEGIN SELECT RAISE(ABORT,'legacy-category-test-abort'); END;");
    }finally{seed.close();}
    assert.throws(()=>bootstrap(dir),/legacy-category-test-abort/);
    const failed=new DatabaseSync(filename);
    try{
      assert.deepEqual(failed.prepare("SELECT category FROM products WHERE slug LIKE 'rollback-%' ORDER BY slug").all().map(row=>row.category),['chews','walk']);
      assert.equal(failed.prepare("SELECT 1 FROM site_settings WHERE key='legacy_product_categories_v1'").get(),undefined);
      failed.exec('DROP TRIGGER test_fail_legacy_category');
    }finally{failed.close();}
    const retry=bootstrap(dir);
    assert.equal(retry.catalogScans,1);
    assert.equal(bootstrap(dir).catalogScans,0);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
