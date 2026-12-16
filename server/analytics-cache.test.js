'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAnalyticsCache, createSqliteAnalyticsCache } = require('./analytics-cache');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const { DatabaseSync } = require('node:sqlite');

test('short-lived analytics cache reuses a result and expires at TTL', () => {
  let now = 1000, rev = 7, loads = 0;
  const cache = createAnalyticsCache(() => rev, { ttlMs: 30000, clock: () => now, maxEntries: 2 });
  function load() { loads++; return { score: loads }; }
  const a = cache.get('2026-11-02', load);
  assert.strictEqual(cache.get('2026-11-02', load), a);
  assert.equal(loads, 1);
  now += 30001;
  assert.equal(cache.get('2026-11-02', load).score, 2);
  assert.equal(loads, 2);
});

test('changes in SQLite invalidate cache immediately, even inside TTL', () => {
  let rev = '3:1', loads = 0;
  const cache = createAnalyticsCache(() => rev, { ttlMs: 30000 });
  const load = () => ({ score: ++loads });
  assert.equal(cache.get('same-week', load).score, 1);
  rev = '4:1';
  assert.equal(cache.get('same-week', load).score, 2);
  rev = '4:2';
  assert.equal(cache.get('same-week', load).score, 3);
  assert.equal(cache.get('same-week', load).score, 3);
  cache.invalidate();
  assert.equal(cache.get('same-week', load).score, 4);
});

test('analytics cache bounds its size, separates periods and never returns stale-on-error', () => {
  let calls = 0;
  const cache = createAnalyticsCache(() => 0, { maxEntries: 2, ttlMs: 30000 });
  cache.get('week1', () => ++calls);
  cache.get('week2', () => ++calls);
  cache.get('week3', () => ++calls);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('week1', () => ++calls), 4, 'oldest week must be evicted');
  cache.invalidate();
  assert.throws(() => cache.get('week1', () => { throw new Error('SQLite unavailable'); }),
    /SQLite unavailable/);
  assert.equal(cache.size, 0, 'failed loads must never enter cache');
});

test('SQLite analytics cache invalidates both same-process and external-connection writes',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hm-analytics-revision-'));
  const file=path.join(dir,'cache-test.db');
  const a=new DatabaseSync(file),b=new DatabaseSync(file);
  try{
    a.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT)');
    const cache=createSqliteAnalyticsCache(a,{ttlMs:30000,maxEntries:2});
    let loads=0;
    const query=()=>{loads++;return a.prepare('SELECT COUNT(*) AS n FROM records').get().n;};
    assert.equal(cache.get('records',query),0);
    assert.equal(cache.get('records',query),0);
    assert.equal(loads,1,'no repeated SQL scan for unchanged snapshot');
    a.prepare('INSERT INTO records(value) VALUES(?)').run('internal');
    assert.equal(cache.get('records',query),1);
    b.prepare('INSERT INTO records(value) VALUES(?)').run('external');
    assert.equal(cache.get('records',query),2,
      'PRAGMA data_version refreshes cache after another connection writes');
    assert.equal(loads,3);
    assert.equal(cache.get('records',query),2);
  } finally {
    a.close();b.close();fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('idle expired analytics are released by the existing health tick without loading or querying SQLite',()=>{
  const {pruneExpiredAnalyticsCaches,analyticsCacheStats}=require('./analytics-cache');
  let now=1000, revisions=0, loads=0;
  const cache=createAnalyticsCache(()=>{revisions++;return 1;},{ttlMs:1000,clock:()=>now});
  const first=cache.get('one',()=>{loads++;return {items:[1]};});
  const revisionCalls=revisions;
  now=1999;pruneExpiredAnalyticsCaches();
  assert.equal(cache.size,1);
  now=2000;assert.ok(pruneExpiredAnalyticsCaches()>=1);
  assert.equal(cache.size,0);
  assert.equal(revisions,revisionCalls);
  assert.equal(loads,1);
  const next=cache.get('one',()=>{loads++;return {items:[2]};});
  assert.notStrictEqual(first,next);
  const before=analyticsCacheStats().entries;
  cache.invalidate();
  assert.equal(analyticsCacheStats().entries,before-1);
  assert.equal(loads,2);
});
test('idle SQLite dashboard cache does not prepare native statements until first use',()=>{
  const queries=[];
  const database={prepare(sql){queries.push(sql);return {get:()=>({n:1,data_version:1})};}};
  const cache=createSqliteAnalyticsCache(database);
  assert.deepEqual(queries,[]);
  assert.equal(cache.get('report',()=>42),42);
  assert.deepEqual(queries,['SELECT total_changes() AS n','PRAGMA data_version']);
  assert.equal(cache.get('report',()=>99),42);
  assert.equal(queries.length,2);
  cache.invalidate();
});
