'use strict';
const defaults=require('../public/analytics-settings.js');
function cutoffTime(settings){
  const v=settings?.firstCutoverUtc;
  if(typeof v!=='string'||v.length!==20||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v))return null;
  const time=Date.parse(v);
  return Number.isFinite(time)&&new Date(time).toISOString().replace('.000Z','Z')===v?time:null;
}
function counterValid(v){
  return typeof v==='string'&&v.length<=12&&/^[1-9]\d{0,11}$/.test(v)&&v===v.trim();
}
function visitPolicy(settings=defaults,now=Date.now()){
  const cutoff=cutoffTime(settings);
  const external=settings?.mode==='external'&&counterValid(settings.counterId)&&cutoff!==null&&Number.isFinite(now)&&now>=cutoff;
  return {localVisits:!external,mode:external?'external':'local'};
}
function visitCoverage(endExclusiveMs,settings=defaults){
  // Retain the cutover date even after rollback. Conservatively mask
  // periods ending after a possible historical gap.
  const cutoff=cutoffTime(settings);
  const complete=cutoff===null||Number.isFinite(endExclusiveMs)&&endExclusiveMs<=cutoff;
  return {complete,first_cutover_utc:cutoff===null?null:settings.firstCutoverUtc,
    source:complete?'sqlite':'metrika_separate'};
}
module.exports={visitPolicy,visitCoverage,counterValid,cutoffTime};
