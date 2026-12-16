'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readContainerMemory,memoryMetrics,MiB}=require('./container-memory');
const {createPdfResourceGate}=require('./pdf-resource-gate');
const mem={rss:50*MiB,heapUsed:20*MiB,external:5*MiB};
function sample(values,env={}){
 return readContainerMemory({mem,env,readFile:p=>{if(!(p in values))throw Error('missing');return String(values[p]);}});
}
test('cgroup working set includes subprocesses, excludes inactive file cache, keeps RSS and raw separately',()=>{
 const m=sample({'/sys/fs/cgroup/memory.current':200*MiB,'/sys/fs/cgroup/memory.max':256*MiB,
 '/sys/fs/cgroup/memory.stat':'anon 150\ninactive_file '+20*MiB});
 assert.equal(m.working,180*MiB);assert.equal(m.rss,50*MiB);
 assert.deepEqual(memoryMetrics(m),{source:'cgroup_v2',limit_mb:256,rss_mb:50,heap_used_mb:20,
 external_mb:5,container_used_mb:200,container_working_set_mb:180,usage_percent:70});
});
test('cgroup v1 and configured fallback are labelled, unknown limit stays unknown',()=>{
 const m=sample({'/sys/fs/cgroup/memory/memory.usage_in_bytes':200*MiB,
 '/sys/fs/cgroup/memory/memory.limit_in_bytes':256*MiB,
 '/sys/fs/cgroup/memory/memory.stat':'total_inactive_file '+25*MiB});
 assert.equal(m.source,'cgroup_v1');assert.equal(m.working,175*MiB);
 const fallback=sample({}, {CONTAINER_MEMORY_LIMIT_MB:'100'});
 assert.equal(fallback.source,'node_rss');assert.equal(fallback.ratio,.5);
 assert.equal(sample({}).ratio,null);
});
test('single gate refuses overlapping PDFs, low headroom, and mid-render pressure; releases after failure',()=>{
 const logs=[];let used=100;
 const readMemory=()=>sample({'/sys/fs/cgroup/memory.current':used*MiB,'/sys/fs/cgroup/memory.max':256*MiB});
 const gate=createPdfResourceGate({readMemory,log:s=>logs.push(s)});
 let first=gate.acquire('personal');
 assert.throws(()=>gate.acquire('weekly'),{statusCode:503,publicMessage:true});
 used=240;assert.throws(()=>first.checkpoint(),{statusCode:503});
 first.release();first.release();assert.equal(logs.length,1);
 assert.throws(()=>gate.acquire('payout'),{statusCode:503});
 used=100;const second=gate.acquire('weekly');second.release();
 assert.equal(logs.length,2);assert.match(logs[0],/sampled_peak_mb":240/);
});
test('all main PDF renderers share the slot; payout uses streaming assembly and one ImageMagick thread',()=>{
 const fs=require('node:fs'),path=require('node:path');
 for(const name of ['payout-brief-pdf.js','payout-report-pdf.js','task-daily-digest-pdf.js','weekly-report-pdf-runner.js']){
  const source=fs.readFileSync(path.join(__dirname,name),'utf8');
  assert.match(source,/acquirePdfSlot/);
  if(!name.includes('runner')){
   assert.match(source,/writePdfFromJpegsAsync/);
   assert.match(source,/'-limit','thread','1'/);
   assert.doesNotMatch(source,/require\('\.\/weekly-report'\)/);
  }
 }
});

test('active-only sampling captures memory between page checkpoints',async()=>{
 const logs=[];let used=100;
 const readMemory=()=>sample({'/sys/fs/cgroup/memory.current':used*MiB,'/sys/fs/cgroup/memory.max':256*MiB});
 const gate=createPdfResourceGate({readMemory,log:s=>logs.push(s),sampleIntervalMs:5});
 const slot=gate.acquire('personal');
 try{used=180;await new Promise(resolve=>setTimeout(resolve,25));used=100;}
 finally{slot.release();}
 assert.match(logs[0],/sampled_peak_mb":180/);
});

test('memory breakdown distinguishes native anonymous/file/kernel counters and never guesses missing counters',()=>{
 const {memoryDetails}=require('./container-memory');
 const m=readContainerMemory({mem:{...mem,heapTotal:24*MiB,arrayBuffers:2*MiB},env:{},readFile:p=>({
  '/sys/fs/cgroup/memory.current':113*MiB,'/sys/fs/cgroup/memory.max':130*MiB,
  '/sys/fs/cgroup/memory.stat':'anon '+80*MiB+'\nfile '+25*MiB+'\nkernel '+8*MiB+'\ninactive_file '+5*MiB
 }[p]??'')});
 assert.equal(m.working,108*MiB);
 assert.deepEqual(memoryDetails(m),{node_heap_total_mb:24,node_array_buffers_mb:2,
  cgroup_anon_mb:80,cgroup_file_mb:25,cgroup_kernel_mb:8,cgroup_inactive_file_mb:5});
 const old=sample({'/sys/fs/cgroup/memory/memory.usage_in_bytes':100*MiB,
  '/sys/fs/cgroup/memory/memory.limit_in_bytes':130*MiB,
  '/sys/fs/cgroup/memory/memory.stat':'total_rss '+70*MiB+'\ntotal_cache '+20*MiB+'\ntotal_inactive_file '+8*MiB});
 assert.equal(memoryDetails(old).cgroup_anon_mb,70);
 assert.equal(memoryDetails(old).cgroup_kernel_mb,null);
 assert.equal(memoryDetails(sample({})).cgroup_file_mb,null);
});
test('startup memory profiler is fixed-size and logs each real phase only once',()=>{
 const {createStartupMemoryProfile}=require('./container-memory');
 const lines=[];let reads=0;
 const m=sample({'/sys/fs/cgroup/memory.current':80*MiB,'/sys/fs/cgroup/memory.max':130*MiB});
 const profile=createStartupMemoryProfile({read:()=>{reads++;return m;},log:line=>lines.push(line)});
 assert.equal(profile.capture('before_db'),true);
 assert.equal(profile.capture('before_db'),false);
 assert.equal(profile.capture('arbitrary customer data'),false);
 assert.equal(profile.capture('first_sample',m),true);
 assert.equal(reads,1);assert.equal(lines.length,2);
 const rows=profile.snapshot();rows[0].rss_mb=0;
 assert.equal(profile.snapshot()[0].rss_mb,50);
 assert.equal(profile.snapshot()[1].container_working_set_mb,80);
});

test('PDF gate does not overlap backup or strand its maintenance lease after a failure',async()=>{
 const {createMaintenanceGate}=require('./maintenance-gate');
 const maintenance=createMaintenanceGate();
 const gate=createPdfResourceGate({readMemory:()=>sample({
   '/sys/fs/cgroup/memory.current':70*MiB,'/sys/fs/cgroup/memory.max':256*MiB
 }),acquireMaintenance:kind=>maintenance.tryAcquireRender(kind),log:()=>{}});
 const backup=await maintenance.acquireBackup();
 assert.throws(()=>gate.acquire('weekly-report'),{statusCode:503});
 backup();
 const pdf=gate.acquire('weekly-report');
 const queued=maintenance.acquireBackup();
 assert.equal(maintenance.snapshot().backup_waiting,true);
 pdf.release();pdf.release();
 const done=await queued;
 assert.equal(maintenance.snapshot().active.name,'backup');
 done();
 const again=gate.acquire('weekly-report');again.release();
});
