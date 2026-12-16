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

import reserve_auto_release as r
from reserve_auto_budget import ten_minute_candidate_projection
from reserve_auto_prepare import digest,invoke,object_body,tag_capacity
from reserve_auto_stage import publish_request,staged_matches
from reserve_combined_diagnostic import WARM_BASE_ID,WARM_BASE_SOURCE
from reserve_integrated_deploy import require,wait
from reserve_live_activation import TRIGGERS,versions,owner
from reserve_rollout_preflight import FUNCTIONS,version,valid_id,spec
from reserve_v6_cycle import db_env,trial_env,exact_trial,identity,COUNT,STEP,AGE

RUN58_ID="d4eaqja5navugp6b320j"
RUN58_SOURCE="7985645b592f0cda2d5cdc196773897419f5182b"
RUN58_SHA="807693c542b6b3477b9198d2fbac50682e83931fe39a53b231a23095e33620e0"
RUN58_START=1797345900000
RUN58_DURATIONS=(1835,2074,1538,2179,2057,1897)
# Run 63 completed all six real slots; run 64 reused this exact version
# and rolled back before promotion. Source identity belongs to the deployed
# runtime, not a later orchestration-only commit.
RUN63_ID="d4eddd4i3v55afkejmjk"
RUN63_SOURCE="ebfe98c3e815f993b56b1cee20aa11e4eb5842f7"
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
SLOT_READ_OFFSETS_MS=(95000,120000,145000)
SLOT_READ_FINISH_MS=175000
# Yandex documents up to five minutes for trigger configuration updates.
# ACTIVE readback is not proof that the scheduler has applied the new rule.
RECURRING_PROPAGATION_MS=300000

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

def verified_source(candidate,env,workflow_source):
    source=r.warm_source(candidate,env)
    require(source is not None,"Verified v6 runtime required")
    if source==workflow_source:return source
    require(candidate.get("id")==RUN63_ID and source==RUN63_SOURCE,
            "Only the exact previously tested run63 v6 version may be reused across orchestration changes")
    return source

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

def recurring_acceptance_slots(active_at_ms):
    require(type(active_at_ms) is int and active_at_ms>0,"Invalid recurring activation timestamp")
    # Select both exact slots once, before inspecting any observations.
    # Do not slide the window or retry another slot after a failed acceptance.
    earliest=active_at_ms+RECURRING_PROPAGATION_MS
    first=((earliest+STEP-1)//STEP)*STEP
    return first,first+STEP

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

def read_expected_slot(request,guard,revision,source,slot,save):
    # Reads only. Never invoke the timer manually, reuse a previous sample as
    # current, skip a missed slot, or extend the acceptance window.
    deadline=slot+SLOT_READ_FINISH_MS
    for attempt,offset in enumerate(SLOT_READ_OFFSETS_MS,1):
        wait_until(slot+offset)
        if int(time.time()*1000)>=deadline:break
        guard()
        if int(time.time()*1000)>=deadline:break
        try:
            state=r.read_status(request)
        except r.TransientPrivateStatus as error:
            save("v6_slot_read",slotRead={"expectedAt":slot,"attempt":attempt,
                 "result":"transient_status","reason":error.reason,
                 "readbackOffsetMs":int(time.time()*1000)-slot})
            continue
        guard()
        elapsed=int(time.time()*1000)-slot
        require(r.main_mode(state,revision) and state.get("cadenceMinutes")==3
                and state.get("probeProfile")==r.WARM_PROFILE and state.get("sourceSha")==source,
                "Unexpected v6 runtime or owner mode during slot read")
        at=state.get("sampleAt")
        result=("not_observed" if at is None else "previous_slot" if at//60000<slot//60000
                else "future_slot" if at//60000>slot//60000 else "expected_slot")
        save("v6_slot_read",slotRead={"expectedAt":slot,"attempt":attempt,"result":result,
             "observedAt":at,"telemetryFresh":state.get("telemetryFresh"),
             "sampleMain":state.get("sampleMain"),"sampleReserveReady":state.get("sampleReserveReady"),
             "readiness":state.get("readiness"),"healthy":state.get("healthy"),
             "failures":state.get("failures"),"readbackOffsetMs":elapsed})
        require(elapsed<SLOT_READ_FINISH_MS,"Slot readback exceeded its finite inspection window")
        require(result!="future_slot","Unexpected future timer slot")
        if result=="expected_slot":
            row=sample_status(state,revision,source,slot)
            return state,row
        # A previous or missing sample is not evidence that the site is down.
        # Retry the read only while still inside the same expected slot.
    save("v6_slot_unconfirmed",unconfirmedSlotAt=slot,realTimerDeliveryVerified=False)
    raise SystemExit("Expected real timer slot missing after bounded readback")

STAGED_MONITOR_COMPUTE_TARGET_GIB_HOURS=7

def budget(samples,compute_target_gib_hours=5):
    full=ten_minute_candidate_projection(list(RUN58_DURATIONS),compute_target_gib_hours=compute_target_gib_hours)
    # Status duration ends before INSERT/readback/prune. Use an extra
    # conservative tail allowance in addition to the model's 2s allowance;
    # neither replaces the measured full cycle from run 58 or actual billing.
    adjusted=ten_minute_candidate_projection([row["durationBeforeStateWriteMs"]+TAIL_ALLOWANCE_MS for row in samples],compute_target_gib_hours=compute_target_gib_hours)
    return {"fullCycleRun58":full,"timerObservationProjection":adjusted,"extraStateTailAllowanceMs":TAIL_ALLOWANCE_MS,
            "projectedMonitorGiBHours":max(full["withAllowanceGiBHours"],adjusted["withAllowanceGiBHours"]),
            "computeTargetGiBHours":compute_target_gib_hours,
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
    if r.warm_source(current,env) is not None:
        runtime_source=verified_source(current,env,source)
        status=r.consistent_status(request,get,previous,revision,consecutive=2)
        require(status.get("sampleAt") is None,"Wait for previous v6 observations to expire before reviewed retry")
        verify_pins()
        save("v6_candidate_reused",candidateVersion=previous,releaseBundleSha256=bundle_sha,
             runtimeSourceSha=runtime_source,workflowSourceSha=source)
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

def confirm_manual_readiness(request,guard,save):
    # Run 67 stopped before the timer was touched, but did not retain the
    # failed manual status. Record only its already validated diagnostics.
    # An intermittent recovery is not sufficient until two consecutive
    # independent checks succeed. No retry on invalid response or owner change.
    revision=None
    evidence=[]
    streak=0
    for attempt in range(1,4):
        guard()
        manual=r.manual_status(request)
        evidence.append({"attempt":attempt,"status":manual})
        save("v6_manual_readiness_preflight",manualReadinessAttempts=list(evidence))
        if revision is None:revision=manual["revision"]
        require(r.main_mode(manual,revision),"Owner mode or revision changed during readiness preflight")
        ready=(manual["main"]=="healthy" and manual["mainHealthy"] is True
               and manual["reserveReady"] is True and manual["catalog"] is True
               and manual["maintenance"] is True
               and set(manual["checks"])=={"live","health","checkout","reserve"}
               and all(code=="ok" for code in manual["checks"].values()))
        streak=streak+1 if ready else 0
        if streak==2:
            guard()
            save("v6_manual_readiness_confirmed",manualReadinessAttempts=list(evidence),manualHealthDiagnostic={"available":True,**manual})
            return manual
        if streak+(3-attempt)<2:break
        time.sleep(15)
    raise SystemExit("Healthy forced main and reserve required: two consecutive clean manual checks not confirmed")

# Run 71 recorded six real scheduled events on the immutable run63 version.
# Only this precise version/environment may use the staged operations. The
# record is historical evidence, not fresh telemetry or a billing statement.
RUN71_ID=49710738158
RUN71_FINITE_EVIDENCE=(
    (1797392542483,2092),(1797392718601,1566),(1797392906684,1916),
    (1797393063256,1511),(1797393269658,1628),(1797393423234,1043),
)

def historical_finite_rows():
    rows=[{"slot":at//60000,"sampleAt":at,"durationBeforeStateWriteMs":duration,
           "main":"healthy","reserveReady":True,
           "readiness":{"catalog":True,"form":True,"maintenance":True}}
          for at,duration in RUN71_FINITE_EVIDENCE]
    require(len(rows)==6 and [x["slot"] for x in rows]==list(range(rows[0]["slot"],rows[0]["slot"]+18,3)),
            "Historical finite record is incomplete")
    require(budget(rows)["withinTarget"],"Historical compute evidence exceeds target")
    return rows

def operate_verified_monitor(request,get,settings,env,binding,catalog_preflight,save,report):
    action=r.authorize(settings)
    require(action in r.STAGED_V6_ACTIONS,"Explicit reviewed staged operation required")
    start=action=="start-v6-monitor"
    g,before,after,caller,route,t=r.inventory(get)
    require(route=="manual" and r.gateway_binding(g)==binding,"Exact manual gateway required")
    expected_kind,expected_status=("staged","PAUSED") if start else ("live3v6","ACTIVE")
    require(r.timer_kind(t,caller)==expected_kind and t.get("status")==expected_status,
            "Unexpected monitor phase; inspect before continuing")
    active_id=RUN63_ID
    source=RUN63_SOURCE
    def guard(kind,status,route_kind="manual"):
        actual,_,_,actual_caller,actual_route,timer=r.inventory(get)
        require(r.gateway_binding(actual)==binding and actual_caller==caller and actual_route==route_kind,
                "QR gateway or invoker changed")
        v=r.candidate(get)
        require(v["id"]==active_id and r.warm_source(v,env)==source,
                "Staged operation requires exact tested immutable v6 version")
        require(r.timer_kind(timer,caller)==kind and timer.get("status")==status,
                "Unexpected timer configuration")
        return timer

    guard(expected_kind,expected_status)
    historical=historical_finite_rows()
    save("v6_existing_finite_evidence_verified",historicalRunId=RUN71_ID,
         historicalFiniteSamples=historical,historicalTimerBudget=budget(historical,STAGED_MONITOR_COMPUTE_TARGET_GIB_HOURS),
         runtimeSourceSha=source,workflowSourceSha=settings.get("GITHUB_SHA"),
         newCloudVersionsCreated=0,automaticModeEnabled=False,wholeAccountBillingVerified=False,
         realTimerDeliveryVerified=False,recurringDeliveryVerified=False)
    r.verify_attached_activation(get,binding)
    require(callable(catalog_preflight),"Catalog preflight unavailable")
    catalog=catalog_preflight()
    require(catalog.get("verified") is True and catalog.get("withinAutoCatalogLimit") is True
            and type(catalog.get("ageMinutes")) is int and 0<=catalog["ageMinutes"]<240,
            "Recent catalog not confirmed")
    save("v6_catalog_preflight",catalogPreflight=catalog)
    manual=confirm_manual_readiness(request,lambda:guard(expected_kind,expected_status),save)
    revision=manual["revision"]
    status=r.consistent_status(request,get,active_id,revision,consecutive=2)
    require(r.main_mode(status,revision) and status.get("sourceSha")==source,"Owner or runtime changed")
    if start:require(status.get("sampleAt") is None,"Unexpected fresh telemetry while stopped")
    path=TRIGGERS+"/"+r.LIVE_TRIGGER
    rows={}
    attempted=False
    def current_budget():
        # Keep the independent full-cycle and prior six real measurements as
        # floors. A new small sample cannot reduce the prior estimate.
        measured=budget(list(rows.values()),STAGED_MONITOR_COMPUTE_TARGET_GIB_HOURS)
        prior=budget(historical,STAGED_MONITOR_COMPUTE_TARGET_GIB_HOURS)
        measured["projectedMonitorGiBHours"]=max(measured["projectedMonitorGiBHours"],prior["projectedMonitorGiBHours"])
        measured["withinTarget"]=measured["withinTarget"] and prior["withinTarget"]
        return measured

    try:
        if start:
            guard("staged","PAUSED")
            attempted=True
            save("v6_recurring_requested",permanentMonitorEnabled=False)
            r.patch_timer(request,get,caller,r.live_rule(caller,3,r.WARM_PROFILE),"live3v6")
            current=get(path)
            if current.get("status")=="PAUSED":
                guard("live3v6","PAUSED")
                wait(get,request(path+":resume",{},label="Resume exact reviewed v6 monitor"))
                r.wait_timer(get,caller,lambda t:r.timer_kind(t,caller)=="live3v6" and t.get("status")=="ACTIVE")
            guard("live3v6","ACTIVE")
            active_at=int(time.time()*1000)
            slots=recurring_acceptance_slots(active_at)
        else:
            guard("live3v6","ACTIVE")
            # Promotion is separate. Its two new consecutive slots cannot
            # be replaced by the historical or startup observations.
            active_at=int(time.time()*1000)
            slots=recurring_acceptance_slots(active_at)
        save("v6_recurring_forced_main",gateway="manual",timerKind="live3v6",timerStatus="ACTIVE",
             permanentMonitorEnabled=True,recurringAcceptanceSlots=list(slots),
             recurringPropagationMs=RECURRING_PROPAGATION_MS,automaticModeEnabled=False,
             recurringDeliveryVerified=False)
        for slot in slots:
            state,row=read_expected_slot(request,lambda:guard("live3v6","ACTIVE"),revision,source,slot,save)
            remember(rows,row)
            measured=current_budget()
            save("v6_staged_recurring_observation",timerSamples=list(rows.values()),timerBudget=measured)
        # Decide from both fresh samples, not one unusually slow invocation.
        # If the bounded pair exceeds the budget, stop even an existing monitor.
        if not measured["withinTarget"]:
            attempted=True
            raise SystemExit("Recurring monitoring exceeds reviewed compute target")
        require(state.get("healthy",0)>=2,"Two consecutive clean scheduled observations required")
        guard("live3v6","ACTIVE")
        require(r.main_mode(r.read_status_retry(request),revision),"Owner mode changed")
        measured=current_budget()
        save("v6_recurring_delivery_verified",realTimerDeliveryVerified=True,
             recurringDeliveryVerified=True,timerSamples=list(rows.values()),timerBudget=measured)
        if start:
            save("v6_monitor_running_manual_gateway",gateway="manual",timerKind="live3v6",
                 timerStatus="ACTIVE",permanentMonitorEnabled=True,automaticModeEnabled=False,
                 publicStatusVerified=False,realPurchaseVerified=False)
            return report
        # The second operation may change only the existing independent QR
        # gateway. No automatic owner-mode change or payment call.
        attempted=True
        save("v6_promoting_independent_routes")
        actual=r.change_gateway(request,get,g,before,after)
        require(r.gateway_pair(actual)[3]=="automatic","QR cutover not reversible")
        r.public_smoke(binding)
        guard("live3v6","ACTIVE","automatic")
        status=r.consistent_status(request,get,active_id,revision)
        at=status.get("sampleAt")
        require(type(at) is int and at//60000 in (slots[-1]//60000,(slots[-1]+STEP)//60000),
                "Fresh recurring sample missing after public smoke")
        remember(rows,sample_status(status,revision,source,(at//60000)*60000))
        measured=current_budget()
        require(measured["withinTarget"] and status["healthy"]>=2,"Readiness or budget changed during public smoke")
        save("v6_promoted_force_main",gateway="automatic",timerKind="live3v6",timerStatus="ACTIVE",
             permanentMonitorEnabled=True,realTimerDeliveryVerified=True,recurringDeliveryVerified=True,
             publicStatusVerified=True,automaticModeEnabled=False,realPurchaseVerified=False,
             timerSamples=list(rows.values()),timerBudget=measured)
        return report
    except (Exception,SystemExit):
        if attempted:
            save("v6_activation_failed_rollback_attempt")
            r.restore_failed_activation(request,get,g,binding,after,before,caller,revision,active_id)
            save("v6_activation_failed_rolled_back",gateway="manual",timerKind="staged",timerStatus="PAUSED",
                 permanentMonitorEnabled=False,recurringDeliveryVerified=False)
        else:
            save("v6_promotion_not_started",gateway="manual",automaticModeEnabled=False)
        raise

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
    def readiness_guard():
        actual,_,_,actual_caller,actual_route,current=r.inventory(get)
        require(r.gateway_binding(actual)==binding and actual_caller==caller and actual_route=="manual"
                and r.timer_kind(current,caller)=="staged" and current.get("status")=="PAUSED",
                "Manual gateway or stopped timer changed during readiness preflight")
    manual=confirm_manual_readiness(request,readiness_guard,save)
    revision=manual["revision"]
    v=stage(request,get,settings,bundle,env,binding,revision,save)
    active_id=v["id"];source=verified_source(v,env,settings.get("GITHUB_SHA"))
    save("v6_runtime_identity_confirmed",candidateVersion=active_id,runtimeSourceSha=source,
         workflowSourceSha=settings.get("GITHUB_SHA"))
    path=TRIGGERS+"/"+r.LIVE_TRIGGER
    rows={};attempted=False
    def verify(kind,status="ACTIVE",cron=None,route_kind="manual"):
        actual,_,_,actual_caller,actual_route,t=r.inventory(get)
        require(r.gateway_binding(actual)==binding and actual_caller==caller and actual_route==route_kind,"Gateway or invoker changed")
        require(r.candidate(get)["id"]==active_id and r.warm_source(r.candidate(get),env)==source,"V6 alias changed")
        require(r.timer_kind(t,caller)==kind and t.get("status")==status,"V6 timer rule or status changed")
        if cron is not None:require(r.finite_warm_slots(t["rule"]["timer"]["cronExpression"])==r.finite_warm_slots(cron),"Finite slots changed")
        return t
    def read_slot(slot,kind,cron=None):
        guard=lambda:verify(kind,cron=cron)
        state,row=read_expected_slot(request,guard,revision,source,slot,save)
        remember(rows,row)
        measured=budget(list(rows.values()))
        save("v6_actual_timer_observation",timerSamples=list(rows.values()),timerBudget=measured,realTimerDeliveryVerified=kind=="live3v6")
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
        require(action=="activate-v6" and settings.get("AUTO_QR_CONFIRM")==r.WARM_CONFIRM,"Recurring activation requires the unchanged whole-account billing review gate")
        # No recurring resource can be started before the finite evidence and
        # explicit whole-account review. No new resource or route at this step.
        save("v6_recurring_requested",permanentMonitorEnabled=False)
        r.patch_timer(request,get,caller,r.live_rule(caller,3,r.WARM_PROFILE),"live3v6")
        resume("live3v6")
        active_at=int(time.time()*1000)
        acceptance_slots=recurring_acceptance_slots(active_at)
        first=acceptance_slots[0]
        warmup_slots=list(range((active_at//STEP+1)*STEP,first,STEP))
        save("v6_recurring_forced_main",timerKind="live3v6",timerStatus="ACTIVE",
             permanentMonitorEnabled=True,recurringActivationAt=active_at,
             recurringPropagationMs=RECURRING_PROPAGATION_MS,
             recurringWarmupSlots=warmup_slots,recurringAcceptanceSlots=list(acceptance_slots),
             recurringDeliveryVerified=False)
        # Keep the existing manual route and force_main while the update
        # propagates. Startup slots may or may not arrive and are not
        # qualification evidence, nor zero-duration budget measurements.
        # The same strict bounded readback applies to each of the two
        # predetermined slots after this window; no skipped acceptance slot.
        last=None
        for slot in acceptance_slots:
            state=read_slot(slot,"live3v6")
            last=slot
            require(budget(list(rows.values()))["withinTarget"],"Recurring v6 observation exceeds compute target")
        require(last==first+STEP and state.get("healthy",0)>=2,"Recurring timer did not establish two clean observations")
        save("v6_recurring_delivery_verified",recurringDeliveryVerified=True)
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
        measured=budget(list(rows.values()))
        require(measured["withinTarget"] and status["healthy"]>=2,"Readiness or budget changed during public smoke")
        save("v6_promoted_force_main",gateway="automatic",timerKind="live3v6",timerStatus="ACTIVE",permanentMonitorEnabled=True,realTimerDeliveryVerified=True,publicStatusVerified=True,automaticModeEnabled=False,realPurchaseVerified=False,wholeAccountBillingVerified=False,timerSamples=list(rows.values()),timerBudget=measured)
        return report
    except (Exception,SystemExit):
        if attempted:
            save("v6_activation_failed_rollback_attempt")
            r.restore_failed_activation(request,get,g,binding,after,before,caller,revision,active_id)
            save("v6_activation_failed_rolled_back",gateway="manual",timerKind="staged",timerStatus="PAUSED",permanentMonitorEnabled=False)
        raise
