"""Guarded v6 cutover: finite actual delivery, then explicitly reviewed recurring monitor.

All changes use existing resources. The manual gateway remains untouched
until a real six-slot trial and recurring readback are both verified.
The owner remains force_main; no payment or mode mutation.
"""
import datetime as dt
import hashlib
import json
import re
import time
import zipfile
import math
from urllib.parse import urlencode

import reserve_auto_release as r
from reserve_auto_budget import ten_minute_candidate_projection
from reserve_auto_prepare import digest,invoke,object_body,tag_capacity
from reserve_auto_stage import publish_request,staged_matches
from reserve_combined_diagnostic import WARM_BASE_ID,WARM_BASE_SOURCE
from reserve_integrated_deploy import require,wait
from reserve_live_activation import TRIGGERS,MONITORING,versions,owner
from reserve_rollout_preflight import FOLDER,FUNCTIONS,version,valid_id,spec
from reserve_v6_cycle import db_env,trial_env,exact_trial,identity,COUNT,STEP,AGE

RUN58_ID="d4eaqja5navugp6b320j"
RUN58_SOURCE="7985645b592f0cda2d5cdc196773897419f5182b"
RUN58_SHA="807693c542b6b3477b9198d2fbac50682e83931fe39a53b231a23095e33620e0"
RUN58_START=1797345900000
RUN58_DURATIONS=(1835,2074,1538,2179,2057,1897)
# Exact Git blob identities of the successful full-cycle runtime. The live
# entrypoint is the same router used by that trial; the wrapper is not live.
RUNTIME_BLOBS={
    "index.js":"240897cfdf7837eda6eb817b5f4f3404f22d4be2",
    "build-emergency-payment.cjs":"f3967564dd47cb18c0b952a31341935a1da28ebd",
    "reserve-cloud-entry.cjs":"dd9442323f809ec2025628e16ff8c0ecf1e1929e",
    "reserve-flow.cjs":"ddd7542cc4f8f41ca14e57ee54a9239c24c196f3",
    "reserve-event-journal.cjs":"b4ff50ab4c1c2b00dfbc77adf06cef351374d070",
    "reserve-ydb-store.cjs":"ae0b3d911e40955dbc5f794a1521d8e72875dfcc",
    "reserve-notification-outbox.cjs":"e414a2e33365623dac9f9686a7ec0bfba6fd89ba",
    "reserve-failover-control.cjs":"fa7b39773b92193ac4e344ebe54e1a2aab522974",
    "reserve-failover-max.cjs":"dbebdb3280e62385000d1adaedb4b26e944fac11",
    "reserve-qr-redirect.cjs":"0c7b901bd5d4b69573f7cc614cea6a38eaeb8ad9",
    "reserve-health-observer.cjs":"c6474d134616191fc80203c92b785023352dfded",
    "reserve-club-max-ingress.cjs":"82382e97fe14288a3bb1939e783145d737d69b98",
    "reserve-manual-router.cjs":"0879e185c2f9a457f22d3ff33f5348ad5c63a091",
}
TAIL_ALLOWANCE_MS=500
POLL_OFFSET_MS=140000
# Historical evidence, copied from the successful run 49582938943, job
# 152679199206, final stage v6_finite_verified_stopped. This is NOT a fresh
# observation or a substitute for checking the recurring timer.
RUN63_ID="d4eddd4i3v55afkejmjk"
RUN63_SOURCE="ebfe98c3e815f993b56b1cee20aa11e4eb5842f7"
RUN63_REVISION=8
RUN63_BUNDLE="43038d061f3e67be62945186dc4c87d3cab19626810cb3cb6b5f4a93cfc690b0"
RUN63_EVIDENCE=(
    (1797350940000,1797350945787,1882),
    (1797351120000,1797351133321,2344),
    (1797351300000,1797351309557,2984),
    (1797351480000,1797351499510,2301),
    (1797351660000,1797351689378,1745),
    (1797351840000,1797351865150,1460),
)
RECURRING_STARTUP_MS=300000
RECURRING_CONFIRMATIONS=3

def proven_delivery(candidate,env,revision):
    require(candidate.get("id")==RUN63_ID and r.warm_source(candidate,env)==RUN63_SOURCE
            and revision==RUN63_REVISION,"Exact successful run63 version and owner revision required")
    require(len(RUN63_EVIDENCE)==COUNT,"Incomplete historical timer evidence")
    rows=[]
    for i,(slot,at,ms) in enumerate(RUN63_EVIDENCE):
        require(slot==RUN63_EVIDENCE[0][0]+i*STEP and slot%STEP==0 and slot<=at<slot+60000
                and type(ms) is int and 0<=ms<=60000-TAIL_ALLOWANCE_MS,"Invalid run63 historical evidence")
        rows.append({"slot":slot//60000,"sampleAt":at,"durationBeforeStateWriteMs":ms,
            "main":"healthy","reserveReady":True,"readiness":{"catalog":True,"form":True,"maintenance":True}})
    measured=budget(rows)
    require(measured["withinTarget"] and measured["projectedMonitorGiBHours"]==4.822,"Run63 measured budget changed")
    return rows

def recurring_slots(active_at):
    # Startup grace is only for acceptance of a newly resumed timer.
    # The gateway remains manual; grace does NOT extend the live outage
    # confirmation interval or turn a missing sample into a success.
    require(type(active_at) is int and active_at>=0,"Invalid recurring startup clock")
    first=((active_at+RECURRING_STARTUP_MS+STEP-1)//STEP)*STEP
    return tuple(first+i*STEP for i in range(RECURRING_CONFIRMATIONS))

def activation_budget(historical,fresh):
    old=budget(historical)
    current=budget(fresh)
    return {**current,"historicalTimerBudget":old,"freshRecurringSampleCount":len(fresh),
            "projectedMonitorGiBHours":max(old["projectedMonitorGiBHours"],current["projectedMonitorGiBHours"]),
            "withinTarget":old["withinTarget"] and current["withinTarget"]}

# Fixed, read-only metrics for the missing first slot in run64.
# See Yandex Cloud Functions metrics reference; absent data is NOT zero.
RUN64_METRICS={
    "readEvents":("serverless.triggers.read_events_per_second","incoming"),
    "accessErrors":("serverless.triggers.access_error_per_second","request"),
    "callErrors":("serverless.triggers.error_per_second","request"),
}
def run64_metric_summary(response,name,kind):
    rows=response.get("metrics")
    require(isinstance(rows,list) and len(rows)<=10,"Unexpected run64 metric response")
    if len(rows)!=1:return {"available":False,"series":len(rows)}
    row=rows[0];labels=row.get("labels",{})
    require(row.get("type")=="DGAUGE" and labels.get("service")=="serverless-functions" and
            labels.get("trigger")==r.LIVE_TRIGGER and labels.get("type")==kind and
            labels.get("name",row.get("name"))==name,"Unexpected run64 metric identity")
    ts=row.get("timeseries",{})
    values=ts.get("doubleValues",ts.get("int64Values",[]));stamps=ts.get("timestamps",[])
    require(isinstance(values,list) and isinstance(stamps,list) and len(values)==len(stamps)<=120 and
            len(set(stamps))==len(stamps),"Unexpected run64 metric points")
    observed=[]
    for value in values:
        if value is None or value in ("NaN","Infinity","-Infinity"):continue
        require(type(value) in (str,int,float),"Unexpected run64 metric value")
        n=float(value)
        require(math.isfinite(n) and n>=0,"Invalid run64 metric value")
        observed.append(n)
    if not observed:return {"available":False,"series":1,"samples":0}
    return {"available":True,"series":1,"samples":len(observed),
            "positiveSamples":sum(x>0 for x in observed),"maximumRatePerSecond":max(observed)}

def inspect_run64_metrics(request):
    report={"runId":49619613633,"fromUtc":"2026-12-15T18:59:00Z",
            "toUtc":"2026-12-15T19:02:50Z","readOnly":True,"rootCauseProven":False}
    for key,(metric,kind) in RUN64_METRICS.items():
        try:
            selector='{service="serverless-functions",name="'+metric+'",trigger="'+r.LIVE_TRIGGER+'",type="'+kind+'"}'
            response=request(MONITORING+"?"+urlencode({"folderId":FOLDER}),{
                "query":selector,"fromTime":report["fromUtc"],"toTime":report["toUtc"],
                "downsampling":{"gridAggregation":"MAX","gapFilling":"NONE","maxPoints":"30"}},
                label="Read-only run64 timer metric")
            report[key]=run64_metric_summary(response,metric,kind)
        except (Exception,SystemExit) as exc:
            match=re.fullmatch(r"Read-only run64 timer metric: HTTP (401|403|404|429|5[0-9]{2})",str(exc))
            report[key]={"available":False,"reason":"http_"+match.group(1) if match else "unavailable_or_unexpected"}
    return report

def verify_bundle(bundle):
    require(bundle is not None and bundle.is_file() and 0<bundle.stat().st_size<=3500000,"V6 release bundle missing")
    with zipfile.ZipFile(bundle) as z:
        names=z.namelist()
        require(len(names)==len(set(names)) and set(names)==set(RUNTIME_BLOBS)|{"package.json","package-lock.json"},"Unexpected v6 release bundle files")
        require(all(0<z.getinfo(n).file_size<=2000000 for n in names),"Oversized or empty v6 bundle member")
        for name,expected in RUNTIME_BLOBS.items():
            raw=z.read(name)
            actual=hashlib.sha1(b"blob "+str(len(raw)).encode()+b"\x00"+raw).hexdigest()
            require(actual==expected,"Runtime source changed since successful run 58: "+name)
        manifest=json.loads(z.read("package.json"))
        lock=json.loads(z.read("package-lock.json"))
        require(manifest.get("dependencies")=={"ydb-sdk":"5.11.1"} and lock.get("packages",{}).get("node_modules/ydb-sdk",{}).get("version")=="5.11.1","Unexpected SDK version")
    return hashlib.sha256(bundle.read_bytes()).hexdigest()

def finite_schedule(now):
    require(now.tzinfo is not None,"UTC clock required")
    start=now.astimezone(dt.timezone.utc).replace(second=0,microsecond=0)+dt.timedelta(minutes=7)
    start+=dt.timedelta(minutes=(-start.minute)%3)
    if start.minute>42:
        start=(start+dt.timedelta(hours=1)).replace(minute=0)
    minutes=",".join(str(start.minute+i*3) for i in range(COUNT))
    cron=f"{minutes} {start.hour} {start.day} {start.month} ? {start.year}"
    slots=r.finite_warm_slots(cron)
    require(slots is not None and len(slots)==COUNT and slots[0]==int(start.timestamp()*1000),"Invalid six-slot finite schedule")
    return cron,slots

def finite_rule(caller,cron):
    require(r.finite_warm_slots(cron) is not None,"Invalid finite v6 cron")
    rule=r.live_rule(caller,3,r.WARM_PROFILE)
    rule["timer"]["cronExpression"]=cron
    return rule

def sample_status(status,revision,source,slot):
    require(r.main_mode(status,revision) and status.get("cadenceMinutes")==3 and status.get("probeProfile")==r.WARM_PROFILE and status.get("sourceSha")==source,"Unexpected v6 runtime or owner mode")
    require(status.get("telemetryFresh") is True and status.get("sampleProfile")==r.WARM_PROFILE and type(status.get("sampleAt")) is int and status["sampleAt"]//60000==slot//60000,"Expected real timer slot missing")
    require(status.get("sampleMain")=="healthy" and status.get("sampleReserveReady") is True and status.get("warmFallback") is False and status.get("mainHealthy") is True and status.get("reserveReady") is True and status.get("failures")==0,"Real timer slot not clean and reserve-ready")
    flags=status.get("readiness")
    require(isinstance(flags,dict) and set(flags)=={"form","catalog","maintenance"} and all(v is True for v in flags.values()),"Incomplete real timer readiness")
    require(type(status.get("observationMs")) is int and 0<=status["observationMs"]<=60000-TAIL_ALLOWANCE_MS,"Invalid timer observation duration")
    return {"slot":slot//60000,"sampleAt":status["sampleAt"],"durationBeforeStateWriteMs":status["observationMs"],"main":"healthy","reserveReady":True,"readiness":flags}

def budget(samples):
    full=ten_minute_candidate_projection(list(RUN58_DURATIONS))
    # Status duration ends before INSERT/readback/prune. Use an extra
    # conservative tail allowance in addition to the model's 2s allowance;
    # neither replaces the measured full cycle from run 58 or actual billing.
    adjusted=ten_minute_candidate_projection([row["durationBeforeStateWriteMs"]+TAIL_ALLOWANCE_MS for row in samples])
    return {"fullCycleRun58":full,"timerObservationProjection":adjusted,"extraStateTailAllowanceMs":TAIL_ALLOWANCE_MS,
            "projectedMonitorGiBHours":max(full["withAllowanceGiBHours"],adjusted["withAllowanceGiBHours"]),
            "withinTarget":full["withinComputeTarget"] and adjusted["withinComputeTarget"],
            "wholeAccountBillingVerified":False,"timerDurationExcludesFinalStateWriteReadbackAndPrune":True}

def remember(rows,row):
    key=row["slot"]
    if key in rows:
        require(rows[key]==row,"Recorded timer sample changed")
    else:
        require(len(rows)<12,"Unexpected additional timer samples")
        rows[key]=row

def wait_until(target):
    while True:
        seconds=target/1000-time.time()
        if seconds<=0:return
        time.sleep(min(seconds,20))

def stage(request,get,settings,bundle,env,binding,revision,save):
    source=settings.get("GITHUB_SHA","")
    require(re.fullmatch(r"[a-f0-9]{40}",source or ""),"Invalid v6 activation source")
    bundle_sha=verify_bundle(bundle)
    def guard(expected_id):
        g,_,_,caller,route,t=r.inventory(get)
        require(r.gateway_binding(g)==binding and route=="manual" and r.timer_kind(t,caller)=="staged" and t.get("status")=="PAUSED","V6 staging requires exact paused manual routes")
        v=r.candidate(get)
        require(v["id"]==expected_id,"Private alias changed")
        return v
    def pins():
        rows=versions(get,r.FID)
        require(tag_capacity(rows,r.FID,r.LIVE_TAG)["candidateExists"],"Existing live alias missing")
        pairs=[(tag,v["id"]) for v in rows for tag in v.get("tags",[]) if tag not in ("$latest",r.LIVE_TAG)]
        require(len(pairs)==len({t for t,_ in pairs}),"Duplicate named tag")
        require(any(v.get("id")==WARM_BASE_ID for v in rows),"Previous v5 version no longer present")
        return dict(pairs)
    current=r.candidate(get)
    previous=current["id"];guard(previous)
    fixed=pins()
    def verify_pins():require(pins()==fixed,"Other named pins changed")
    if settings.get("AUTO_QR_ACTION")=="activate-v6" and previous==RUN63_ID:
        # A controller-only change must not force republishing the immutable
        # version that actually passed all six real events in run63.
        proven_delivery(current,env,revision)
        require(version(get,r.FID,"$latest")["id"]==RUN63_ID,"Latest changed since exact run63 candidate")
        status=r.consistent_status(request,get,previous,revision,consecutive=2)
        require(r.main_mode(status,revision) and status.get("sampleAt") is None
                and status.get("sourceSha")==RUN63_SOURCE,"Wait for old observations to expire; exact run63 identity required")
        guard(previous);verify_pins()
        save("v6_candidate_reused_run63",candidateVersion=previous,candidateSourceSha=RUN63_SOURCE,
             priorPublishedBundleSha256=RUN63_BUNDLE,checkedLocalRuntimeBundleSha256=bundle_sha,
             newCloudVersionsCreated=0)
        return current
    if r.warm_source(current,env)==source:
        status=r.consistent_status(request,get,previous,revision,consecutive=2)
        require(status.get("sampleAt") is None,"Wait for previous v6 observations to expire before reviewed retry")
        verify_pins()
        save("v6_candidate_reused",candidateVersion=previous,releaseBundleSha256=bundle_sha)
        return current
    require(previous==WARM_BASE_ID and r.combined_source(current,env)==WARM_BASE_SOURCE,"Only exact run58 v5 predecessor may be upgraded")
    require(r.main_mode(r.read_status_retry(request),revision),"Owner mode changed before publication")
    latest=version(get,r.FID,"$latest")
    if latest.get("id")==RUN58_ID:
        prior=latest.get("environment",{})
        expected=trial_env(db_env(current),RUN58_SOURCE,RUN58_SHA,prior.get("RESERVE_V6_TRIAL_ID"),RUN58_START)
        require(exact_trial(latest,expected,RUN58_SHA),"Run58 exact successful isolated version differs")
        require(int(time.time()*1000)>=RUN58_START+COUNT*STEP+AGE+60000,"Run58 trial still active")
        check=object_body(invoke(request,r.FID,"$latest",{"action":"v6-status","testId":expected["RESERVE_V6_TRIAL_ID"]}))
        identity(check,expected,RUN58_SHA)
        require(check.get("samples")==[],"Run58 isolated cleanup not confirmed")
        guard(previous);verify_pins()
        require(version(get,r.FID,"$latest")["id"]==RUN58_ID,"Latest changed before publication")
        payload=publish_request(bundle,r.warm_env(env,source),source)
        payload["description"]=r.WARM_DESC+source
        save("v6_publication_requested",publicationOutcome="unconfirmed",releaseBundleSha256=bundle_sha)
        published=wait(get,request(FUNCTIONS+"/versions",payload,label="Publish exact v6 live candidate"))
        latest=version(get,r.FID,"$latest")
        require(valid_id(published.get("id")) and latest["id"]==published["id"],"V6 publication not confirmed")
        save("v6_version_published",newCloudVersionsCreated=1,candidateVersion=latest["id"],publicationOutcome="confirmed")
    require(r.warm_source(latest,env)==source and latest.get("tags")==["$latest"],"Unexpected latest version; inspect before republishing")
    guard(previous);verify_pins()
    checked=r.read_status_retry(request,"$latest")
    require(r.main_mode(checked,revision) and checked.get("probeProfile")==r.WARM_PROFILE and checked.get("sourceSha")==source and checked.get("sampleAt") is None,"Unreferenced v6 runtime not confirmed")
    unsigned=invoke(request,r.FID,"$latest",{"httpMethod":"POST","path":r.HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(unsigned.get("statusCode")==401,"Unsigned MAX request not rejected")
    guard(previous);verify_pins()
    require(r.main_mode(r.read_status_retry(request),revision),"Owner mode changed before alias update")
    require(version(get,r.FID,"$latest")["id"]==latest["id"],"Latest changed before moving prepared alias")
    wait(get,request(FUNCTIONS+"/versions/"+latest["id"]+":setTag",{"tag":r.LIVE_TAG},label="Move only the unused prepared v6 alias"))
    current=guard(latest["id"])
    require(r.warm_source(current,env)==source,"V6 alias readback differs")
    verify_pins()
    checked=r.consistent_status(request,get,current["id"],revision,consecutive=2)
    require(checked.get("sampleAt") is None,"Unexpected fresh v6 observation")
    save("v6_private_candidate_ready",candidateVersion=current["id"],candidateCadenceMinutes=3,permanentMonitorEnabled=False,releaseBundleSha256=bundle_sha)
    return current

def activate(request,get,settings,bundle,env,binding,catalog_preflight,save,report):
    action=r.authorize(settings)
    require(action in ("activate-v6","verify-v6-timer"),"Explicit finite verification or reviewed activation required")
    finite_only=action=="verify-v6-timer"
    g,before,after,caller,route,t=r.inventory(get)
    require(r.gateway_binding(g)==binding and route=="manual" and r.timer_kind(t,caller)=="staged" and t.get("status")=="PAUSED","Manual gateway and exact paused timer required")
    verify_bundle(bundle)
    full=ten_minute_candidate_projection(list(RUN58_DURATIONS))
    require(full["withinComputeTarget"] and full["withinTenMinutesIfDelivered"],"Full cycle run58 did not meet candidate budget")
    save("v6_measured_preflight",fullCycleRun58=full,wholeAccountBillingVerified=False,activationRequiresOwnerMode=True,finiteVerificationOnly=finite_only)
    r.verify_attached_activation(get,binding)
    require(callable(catalog_preflight),"Catalog preflight unavailable")
    catalog=catalog_preflight()
    require(catalog.get("verified") is True and catalog.get("withinAutoCatalogLimit") is True and type(catalog.get("ageMinutes")) is int and 0<=catalog["ageMinutes"]<240,"Recent catalog not confirmed")
    save("v6_catalog_preflight",catalogPreflight=catalog)
    manual=r.manual_status(request)
    revision=manual["revision"]
    require(r.main_mode(manual,revision) and manual["mainHealthy"] and manual["reserveReady"],"Healthy forced main and reserve required")
    v=stage(request,get,settings,bundle,env,binding,revision,save)
    active_id=v["id"];source=r.warm_source(v,env)
    reuse_run63=not finite_only and active_id==RUN63_ID and source==RUN63_SOURCE
    require(reuse_run63 or source==settings.get("GITHUB_SHA"),"Verified v6 source required")
    historical=proven_delivery(v,env,revision) if reuse_run63 else None
    path=TRIGGERS+"/"+r.LIVE_TRIGGER
    rows={};recurring_rows={};attempted=False
    def verify(kind,status="ACTIVE",cron=None,route_kind="manual"):
        actual,_,_,actual_caller,actual_route,t=r.inventory(get)
        require(r.gateway_binding(actual)==binding and actual_caller==caller and actual_route==route_kind,"Gateway or invoker changed")
        require(r.candidate(get)["id"]==active_id and r.warm_source(r.candidate(get),env)==source,"V6 alias changed")
        require(r.timer_kind(t,caller)==kind and t.get("status")==status,"V6 timer rule or status changed")
        if cron is not None:require(r.finite_warm_slots(t["rule"]["timer"]["cronExpression"])==r.finite_warm_slots(cron),"Finite slots changed")
        return t
    def read_slot(slot,kind,cron=None):
        wait_until(slot+POLL_OFFSET_MS)
        require(int(time.time()*1000)<slot+STEP,"Slot inspection delayed beyond next slot")
        guard=lambda:verify(kind,cron=cron)
        guard()
        state=r.read_status_retry(request,verify_retry=guard,deadline=time.monotonic()+max(1,(slot+STEP-int(time.time()*1000))/1000))
        guard()
        require(int(time.time()*1000)<slot+STEP,"Slot readback exceeded its finite inspection window")
        try:
            row=sample_status(state,revision,source,slot)
        except SystemExit:
            # Previously run64 reported only a generic missing slot. Record
            # the already validated private status, never raw event data.
            save("v6_timer_slot_rejected",expectedSlot=slot,observedStatus=state,
                 realTimerDeliveryVerified=False)
            raise
        remember(rows,row)
        if kind=="live3v6":
            remember(recurring_rows,row)
        measured=activation_budget(historical,list(recurring_rows.values())) if kind=="live3v6" and historical else budget(list(rows.values()))
        save("v6_actual_timer_observation",timerSamples=list(rows.values()),timerBudget=measured,
             freshRecurringSamples=list(recurring_rows.values()),realTimerDeliveryVerified=False)
        return state
    def resume(kind,cron=None):
        actual=get(path)
        if actual.get("status")=="PAUSED":
            verify(kind,"PAUSED",cron)
            wait(get,request(path+":resume",{},label="Resume exact v6 timer"))
            r.wait_timer(get,caller,lambda t:r.timer_kind(t,caller)==kind and t.get("status")=="ACTIVE")
        return verify(kind,cron=cron)
    try:
        verify("staged","PAUSED")
        state=r.consistent_status(request,get,active_id,revision)
        require(state.get("sampleAt") is None,"Unexpected previous v6 telemetry")
        if reuse_run63:
            require(historical is not None and len(historical)==COUNT,"Historical delivery not confirmed")
            for row in historical:remember(rows,row)
            save("v6_run63_delivery_reused",historicalRunId=49582938943,historicalCandidateSourceSha=RUN63_SOURCE,
                 historicalTimerSamples=historical,timerSamples=list(rows.values()),timerBudget=budget(historical),
                 priorFiniteDeliveryVerified=True,realTimerDeliveryVerified=False,permanentMonitorEnabled=False)
        else:
            cron,slots=finite_schedule(dt.datetime.now(dt.timezone.utc))
            save("v6_finite_timer_requested",finiteCron=cron,finiteSlots=list(slots),permanentMonitorEnabled=False,realTimerDeliveryVerified=False)
            attempted=True
            r.patch_timer(request,get,caller,finite_rule(caller,cron),"finite3v6")
            resume("finite3v6",cron)
            require(int(time.time()*1000)<slots[0]-30000,"Finite start window missed")
            save("v6_finite_timer_active",timerKind="finite3v6",timerStatus="ACTIVE")
            for slot in slots:
                state=read_slot(slot,"finite3v6",cron)
            require(set(rows)=={s//60000 for s in slots} and state.get("healthy")==6,"Six contiguous genuine clean slots not confirmed")
            measured=budget(list(rows.values()))
            require(measured["withinTarget"],"Real timer projection exceeds 50% compute target")
            save("v6_finite_delivery_verified",timerSamples=list(rows.values()),timerBudget=measured,realTimerDeliveryVerified=True)
            verify("finite3v6",cron=cron)
            wait(get,request(path+":pause",{},label="Pause exact completed finite v6 timer"))
            r.wait_timer(get,caller,lambda t:r.timer_kind(t,caller)=="finite3v6" and t.get("status")=="PAUSED")
            verify("finite3v6","PAUSED",cron)
            require(r.main_mode(r.read_status_retry(request),revision),"Owner mode changed after finite verification")
            if finite_only:
                # This action must never enable recurring calls or promote a
                # serving gateway. Restore and verify the original stopped rule.
                r.restore_timer(request,get,caller)
                verify("staged","PAUSED")
                save("v6_finite_verified_stopped",gateway="manual",timerKind="staged",timerStatus="PAUSED",permanentMonitorEnabled=False,realTimerDeliveryVerified=True,publicStatusVerified=False,automaticModeEnabled=False,realPurchaseVerified=False,wholeAccountBillingVerified=False,timerSamples=list(rows.values()),timerBudget=measured)
                return report
            historical=list(rows.values())
        require(action=="activate-v6" and settings.get("AUTO_QR_CONFIRM")==r.WARM_CONFIRM,"Recurring activation requires the unchanged whole-account billing review gate")
        # Prior exact finite evidence plus fresh real recurring evidence are
        # required. Explicit whole-account review is unchanged. No new resource.
        save("v6_recurring_requested",permanentMonitorEnabled=False)
        attempted=True
        r.patch_timer(request,get,caller,r.live_rule(caller,3,r.WARM_PROFILE),"live3v6")
        resume("live3v6")
        save("v6_recurring_forced_main",timerKind="live3v6",timerStatus="ACTIVE",permanentMonitorEnabled=True)
        slots=recurring_slots(int(time.time()*1000))
        save("v6_recurring_acceptance_window",expectedRecurringSlots=list(slots),startupGraceMs=RECURRING_STARTUP_MS,
             realTimerDeliveryVerified=False)
        for slot in slots:
            state=read_slot(slot,"live3v6")
        last=slots[-1]
        require(set(recurring_rows)=={slot//60000 for slot in slots} and
                state.get("healthy",0)>=RECURRING_CONFIRMATIONS,"Recurring timer did not establish three contiguous clean observations")
        measured=activation_budget(historical,list(recurring_rows.values()))
        require(measured["withinTarget"],"Fresh recurring v6 observations exceed compute target")
        save("v6_recurring_delivery_verified",freshRecurringSamples=list(recurring_rows.values()),
             timerBudget=measured,realTimerDeliveryVerified=True)
        verify("live3v6")
        require(r.main_mode(r.read_status_retry(request),revision),"Owner mode changed before QR cutover")
        save("v6_promoting_independent_routes")
        actual=r.change_gateway(request,get,g,before,after)
        require(r.gateway_pair(actual)[3]=="automatic","QR cutover not reversible")
        r.public_smoke(binding)
        verify("live3v6",route_kind="automatic")
        status=r.consistent_status(request,get,active_id,revision)
        at=status.get("sampleAt")
        require(type(at) is int and at//60000 in (last//60000,(last+STEP)//60000),"Final v6 slot changed unexpectedly")
        final=sample_status(status,revision,source,(at//60000)*60000)
        remember(rows,final)
        remember(recurring_rows,final)
        measured=activation_budget(historical,list(recurring_rows.values()))
        require(measured["withinTarget"] and status["healthy"]>=RECURRING_CONFIRMATIONS,"Readiness or budget changed during public smoke")
        save("v6_promoted_force_main",gateway="automatic",timerKind="live3v6",timerStatus="ACTIVE",permanentMonitorEnabled=True,realTimerDeliveryVerified=True,publicStatusVerified=True,automaticModeEnabled=False,realPurchaseVerified=False,wholeAccountBillingVerified=False,timerSamples=list(rows.values()),timerBudget=measured)
        return report
    except (Exception,SystemExit):
        if attempted:
            save("v6_activation_failed_rollback_attempt")
            r.restore_failed_activation(request,get,g,binding,after,before,caller,revision,active_id)
            save("v6_activation_failed_rolled_back",gateway="manual",timerKind="staged",timerStatus="PAUSED",permanentMonitorEnabled=False)
        raise
