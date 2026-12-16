'use strict';
const fs=require('node:fs');
const MiB=1024*1024;
// cgroup v2 and v1; subtract only reclaimable inactive file cache, as in
// conventional container working-set metrics. Keep raw usage separately.
function readContainerMemory({readFile=fs.readFileSync,mem=process.memoryUsage(),env=process.env}={}){
  const read=p=>{try{return String(readFile(p,'utf8')).trim();}catch(_){return '';}};
  const bytes=s=>/^\d+$/.test(s)&&Number.isSafeInteger(Number(s))?Number(s):null;
  const cap=s=>{const n=bytes(s);return n>0&&n<1024**4?n:null;};
  let current=bytes(read('/sys/fs/cgroup/memory.current'));
  let limit=cap(read('/sys/fs/cgroup/memory.max'));
  let stats='',source='cgroup_v2';
  if(current!==null)stats=read('/sys/fs/cgroup/memory.stat');
  else{
    source='cgroup_v1';
    current=bytes(read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
    limit=cap(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
    if(current!==null)stats=read('/sys/fs/cgroup/memory/memory.stat');
  }
  const configured=Number(env.CONTAINER_MEMORY_LIMIT_MB)*MiB;
  if(Number.isFinite(configured)&&configured>0)limit=limit?Math.min(limit,configured):configured;
  // Fixed cgroup fields only. Missing fields are unknown, not zero. File
  // includes inactive cache; these categories must not be added to RSS.
  const stat=name=>{const match=stats.match(new RegExp('^'+name+' (\\d+)$','m'));return match?bytes(match[1]):null;};
  const v2=source==='cgroup_v2';
  const inactiveFile=stat(v2?'inactive_file':'total_inactive_file');
  const inactive=inactiveFile??0;
  const breakdown={anon:stat(v2?'anon':'total_rss'),file:stat(v2?'file':'total_cache'),
    kernel:v2?stat('kernel'):null,inactiveFile};
  const working=current===null?mem.rss:Math.max(0,current-Math.min(current,inactive));
  return {source:current===null?'node_rss':source,limit,raw:current,working,rss:mem.rss,
    heap:mem.heapUsed,heapTotal:mem.heapTotal,arrayBuffers:mem.arrayBuffers,
    external:mem.external,breakdown,ratio:limit?working/limit:null};
}
function memoryMetrics(m){
  const mb=n=>Number.isFinite(n)?Math.round(n/MiB):null;
  return {source:m.source,limit_mb:mb(m.limit),rss_mb:mb(m.rss),heap_used_mb:mb(m.heap),
    external_mb:mb(m.external),container_used_mb:mb(m.raw),
    container_working_set_mb:m.raw===null?null:mb(m.working),
    usage_percent:m.ratio===null?null:Math.round(m.ratio*100)};
}
function memoryDetails(m){
  const mb=n=>Number.isFinite(n)?Math.round(n/MiB*10)/10:null;
  return {node_heap_total_mb:mb(m.heapTotal),node_array_buffers_mb:mb(m.arrayBuffers),
    cgroup_anon_mb:mb(m.breakdown?.anon),cgroup_file_mb:mb(m.breakdown?.file),
    cgroup_kernel_mb:mb(m.breakdown?.kernel),cgroup_inactive_file_mb:mb(m.breakdown?.inactiveFile)};
}
// At most five snapshots per process, no extra timer, disk writes or payloads.
const STARTUP_STAGES=new Set(['before_db','after_imports','routes_ready','background_started','first_sample']);
function createStartupMemoryProfile({read=readContainerMemory,log=console.info}={}){
  const rows=new Map();
  return {
    capture(stage,m){
      if(!STARTUP_STAGES.has(stage)||rows.has(stage))return false;
      const sample=m??read();
      const row={stage,uptime_seconds:Math.round(process.uptime()),...memoryMetrics(sample),...memoryDetails(sample)};
      rows.set(stage,row);
      log('[memory-startup] '+JSON.stringify(row));
      return true;
    },
    snapshot(){return [...rows.values()].map(row=>({...row}));},
  };
}
const startupProfile=createStartupMemoryProfile();
module.exports={readContainerMemory,memoryMetrics,memoryDetails,MiB,createStartupMemoryProfile,
  captureStartupMemory:startupProfile.capture,startupMemorySnapshot:startupProfile.snapshot};
