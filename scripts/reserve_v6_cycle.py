"""One finite private full v6 measurement, no live routes/timers/mode writes."""
import base64
import hashlib
import re
import secrets
import time
from reserve_auto_release import inventory,candidate,combined_source,consistent_status,gateway_binding,timer_kind,main_mode,manual_status,PROBE_NAMES,PROBE_CODES
from reserve_auto_recovery import FID,OLD_SPEC
from reserve_auto_prepare import digest,invoke,object_body,tag_capacity,write_report
from reserve_combined_diagnostic import WARM_BASE_ID,WARM_BASE_SOURCE,exact_version as exact_diagnostic
from reserve_rollout_preflight import FUNCTIONS,version,valid_id
from reserve_live_activation import versions,owner
from reserve_integrated_deploy import require,wait,RUNTIME
from reserve_auto_budget import ten_minute_candidate_projection

ACTION="trial-v6"
CONFIRM="REVIEWED_BILLING_FOR_SIX_ISOLATED_V6_CYCLES"
PREFIX="Isolated full v6 cycle "
PROFILE="warm-first-v6"
PREDECESSOR_ID="d4eulv2jemvm3i5f0khq"
PREDECESSOR_SHA="319d1c502cf36f4d1fc5436a1121555422990b8efd4cca3efbdff7ecea999050"
# Run 56 published one version and verified cleanup after six slots.
# Only one successor after readback of its expired empty namespace.
RUN56_ID="d4el1u9q4m5sirm11tnl"
RUN56_SHA="43002d91b6c508a36d88b5989a73f0b794e166f91f487052325edb1329356d98"
RUN56_SOURCE="7202249ff243396d897776db42fa369810ceddb4"
RUN56_START=1797342840000
RUN56_DURATIONS=(1876,2150,2234,6964,1831,2458)
MAINTENANCE_CODES={"ready","missing","invalid","stale","in_progress","pair_transition","read_error","invalid_event","heartbeat_failed","poll_failed","outbox_failed","incomplete","unconfirmed"}
COUNT=6
STEP=180000
AGE=75000
DB_KEYS=("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")
TAG="$latest"

def authorize(settings):
    require(settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch" and settings.get("AUTO_QR_ACTION")==ACTION and settings.get("AUTO_QR_CONFIRM")==CONFIRM,"Explicit billing review required for six isolated v6 cycles")
    source=settings.get("GITHUB_SHA","")
    require(bool(re.fullmatch(r"[a-f0-9]{40}",source)),"Invalid trial source")
    return source

def db_env(v):
    e=v.get("environment",{})
    out={k:e.get(k) for k in DB_KEYS}
    require(out[DB_KEYS[0]]=="grpcs://ydb.serverless.yandexcloud.net:2135" and isinstance(out[DB_KEYS[1]],str) and re.fullmatch(r"/ru-central1/[a-z0-9]{20}/etn61avdo771bma82st2",out[DB_KEYS[1]]) and out[DB_KEYS[2]]=="hvostmarket-reserve-catalog-b1ga2ubagm7oghmjb5i1","Pinned database/catalog identity differs")
    return out

def trial_env(db,source,sha,test_id,start):
    require(re.fullmatch(r"[a-f0-9]{32}",test_id or "") and type(start) is int and start>0 and start%STEP==0,"Invalid finite trial window")
    return {**db,"RESERVE_V6_TRIAL":"1","RESERVE_V6_TRIAL_ID":test_id,"RESERVE_V6_TRIAL_START":str(start),"RESERVE_V6_TRIAL_SOURCE":source,"RESERVE_V6_TRIAL_BUNDLE":sha}

def exact_trial(v,env,sha):
    return (v.get("functionId")==FID and valid_id(v.get("id")) and v.get("status")=="ACTIVE" and
            v.get("tags")==[TAG] and v.get("description")==PREFIX+sha and
            v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and v.get("serviceAccountId")==RUNTIME and
            str(v.get("resources",{}).get("memory"))=="268435456" and v.get("executionTimeout") in ("60s","60.000s") and
            v.get("environment")==env and not any(v.get(k) for k in ("secrets","mounts","storageMounts","connectivity")))

def identity(body,env,sha):
    require(body.get("profile")==PROFILE and body.get("sourceSha")==env["RESERVE_V6_TRIAL_SOURCE"] and body.get("bundleSha256")==sha and body.get("testId")==env["RESERVE_V6_TRIAL_ID"],"Full v6 runtime identity differs")

def sample(body,env,sha,slot,start):
    identity(body,env,sha)
    require(type(body.get("slot")) is int and body["slot"]==slot and body.get("at")==start+slot*STEP and type(body.get("durationMs")) is int and 0<=body["durationMs"]<=60000,"Missing or invalid timed slot")
    flags=body.get("readiness")
    require(isinstance(flags,dict) and set(flags)=={"form","catalog","maintenance"} and all(type(v) is bool for v in flags.values()) and type(body.get("reserveReady")) is bool and all(flags.values())==body["reserveReady"],"Invalid reserve readiness")
    require(body.get("main") in ("healthy","uncertain","down") and type(body.get("warmFallback")) is bool,"Invalid main observation")
    codes=body.get("probeCodes")
    require(isinstance(codes,dict) and set(codes)=={"first","second"} and isinstance(codes["first"],dict),"Invalid probe evidence")
    for scan in (codes["first"],codes["second"]):
        if scan is None:continue
        require(isinstance(scan,dict) and set(scan)==set(PROBE_NAMES) and all(isinstance(v,str) and v in PROBE_CODES for v in scan.values()),"Invalid probe code")
    if body["main"]=="healthy":
        require(not body["warmFallback"] and codes["second"] is None and all(codes["first"][k]=="ok" for k in ("live","health","checkout")),"Unconfirmed healthy slot")
    out={k:body[k] for k in ("slot","at","durationMs","main","reserveReady","readiness","warmFallback","probeCodes")}
    m=body.get("maintenanceEvidence")
    if m is not None:
        require(isinstance(m,dict) and set(m)=={"first","final","retried","ready"} and
                isinstance(m["first"],str) and m["first"] in MAINTENANCE_CODES and isinstance(m["final"],str) and m["final"] in MAINTENANCE_CODES and
                type(m["retried"]) is bool and type(m["ready"]) is bool and m["ready"]==(m["final"]=="ready")==flags["maintenance"] and
                (m["retried"] and m["first"] in {"in_progress","pair_transition","read_error"} or not m["retried"] and m["first"]==m["final"]),"Invalid maintenance evidence")
        out["maintenanceEvidence"]=m
    return out

def wait_until(target,clock=time.time,sleep=time.sleep):
    while True:
        seconds=target/1000-clock()
        if seconds<=0:return
        sleep(min(seconds,30))

def collect(start,verify,probe,save,clock=time.time,sleep=time.sleep):
    rows=[]
    for slot in range(COUNT):
        at=start+slot*STEP
        wait_until(at-15000,clock,sleep)
        verify()
        wait_until(at,clock,sleep)
        require(0<=int(clock()*1000)-at<=AGE,"V6 invocation missed its finite slot")
        row=probe(slot)
        rows.append(row)
        save(rows)
        if not row["reserveReady"]:
            raise SystemExit("Full-cycle reserve readiness not confirmed")
    return rows

def run(request,settings,bundle,report_path):
    source=authorize(settings)
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Invalid full-cycle bundle")
    raw=bundle.read_bytes();sha=hashlib.sha256(raw).hexdigest()
    get=lambda url:request(url,label="Read-only v6 trial inspection")
    report={"operation":ACTION,"activationAuthorized":False,"billingVerifiedByApi":False,"realTimerDeliveryVerified":False,"newFunctionResourcesCreated":0,"newCloudVersionsCreated":0,"newTriggersCreated":0,"gatewayChanged":False,"dnsChanged":False,"modeChanged":False,"timerChanged":False,"paymentsCreated":0,"permanentMonitorEnabled":False,"maxCycleInvocations":COUNT,"observations":[]}
    def save(stage,**fields):
        report.update(stage=stage,**fields);write_report(report_path,report)
    def guard():
        g,before,_,caller,route,t=inventory(get)
        require(route=="manual" and digest(before)==OLD_SPEC and timer_kind(t,caller)=="staged" and t.get("status")=="PAUSED","V6 trial requires exact manual gateway and stopped timer")
        v=candidate(get)
        require(v["id"]==WARM_BASE_ID and combined_source(v)==WARM_BASE_SOURCE,"Pinned v5 differs")
        return gateway_binding(g),db_env(v)
    save("v6_trial_preflight")
    binding,db=guard()
    status=consistent_status(request,get,WARM_BASE_ID)
    revision=status["revision"]
    require(main_mode(status,revision),"Forced main required")
    manual=manual_status(request)
    require(main_mode(manual,revision) and manual["mainHealthy"] and manual["reserveReady"],"Main or reserve not ready")
    rows=versions(get,FID)
    require(tag_capacity(rows,FID,TAG)["candidateExists"],"Existing latest slot missing")
    pins={t:v["id"] for v in rows for t in v.get("tags",[]) if t!=TAG}
    latest=version(get,FID,TAG)
    require(owner(rows,TAG)==latest["id"],"Latest tag mismatch")
    def verify_pins():
        r=versions(get,FID)
        require(tag_capacity(r,FID,TAG)["candidateExists"] and {t:v["id"] for v in r for t in v.get("tags",[]) if t!=TAG}==pins,"Named pins changed")
        return r
    def verify_base():
        require(guard()==(binding,db),"Serving state changed")
        verify_pins()
    if latest.get("description")==PREFIX+sha:
        old=latest.get("environment",{})
        start_raw=old.get("RESERVE_V6_TRIAL_START","")
        require(isinstance(start_raw,str) and re.fullmatch(r"[0-9]{13}",start_raw),"Unexpected prior trial window")
        start=int(start_raw)
        env=trial_env(db,source,sha,old.get("RESERVE_V6_TRIAL_ID"),start)
        require(exact_trial(latest,env,sha),"Existing full-cycle version differs")
        require(int(time.time()*1000)<start-15000,"Existing trial window started or expired; inspect rather than repeat")
    else:
        prior_id=latest.get("id")
        prior_trials=[v for v in rows if str(v.get("description","")).startswith(PREFIX)]
        if prior_id==RUN56_ID:
            previous=latest.get("environment",{})
            previous_env=trial_env(db,RUN56_SOURCE,RUN56_SHA,previous.get("RESERVE_V6_TRIAL_ID"),RUN56_START)
            require(exact_trial(latest,previous_env,RUN56_SHA) and len(prior_trials)==1 and prior_trials[0]["id"]==RUN56_ID,"Run 56 predecessor differs")
            require(int(time.time()*1000)>=RUN56_START+COUNT*STEP+AGE+60000,"Previous trial is not expired")
            previous_status=object_body(invoke(request,FID,TAG,{"action":"v6-status","testId":previous_env["RESERVE_V6_TRIAL_ID"]}))
            identity(previous_status,previous_env,RUN56_SHA)
            require(previous_status.get("samples")==[],"Previous isolated namespace not empty")
            save("v6_trial_previous_cleanup_verified",priorTrialVersion=RUN56_ID,priorTimingProjection=ten_minute_candidate_projection(list(RUN56_DURATIONS)))
        else:
            require(prior_id==PREDECESSOR_ID and exact_diagnostic(latest,PREDECESSOR_SHA,TAG,True),"Unexpected latest predecessor; inspect before publication")
            require(not prior_trials,"Prior full-cycle publication exists; inspect before creating another")
        now=int(time.time()*1000)
        start=((now+300000+STEP-1)//STEP)*STEP
        env=trial_env(db,source,sha,secrets.token_hex(16),start)
        verify_base()
        require(owner(verify_pins(),TAG)==prior_id and version(get,FID,TAG)["id"]==prior_id,"Latest changed before publication")
        save("v6_trial_publication_requested",publicationOutcome="unconfirmed",startAt=start)
        result=wait(get,request(FUNCTIONS+"/versions",{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":PREFIX+sha,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,"content":base64.b64encode(raw).decode(),"environment":env,"logOptions":{"disabled":True}},label="Publish one isolated v6 full cycle"))
        latest=version(get,FID,TAG)
        require(valid_id(result.get("id")) and latest["id"]==result["id"] and exact_trial(latest,env,sha),"Trial publication not confirmed")
        save("v6_trial_published",newCloudVersionsCreated=1,publicationOutcome="confirmed")
    ident=latest["id"]
    def verify():
        verify_base()
        v=version(get,FID,TAG)
        require(v["id"]==ident and exact_trial(v,env,sha) and owner(verify_pins(),TAG)==ident,"Trial version changed")
    def verify_slot():
        verify()
        current=consistent_status(request,get,WARM_BASE_ID,revision)
        require(main_mode(current,revision),"Owner mode changed during finite trial")
    def action(name,slot=None):
        body=object_body(invoke(request,FID,TAG,{"action":name,"testId":env["RESERVE_V6_TRIAL_ID"],**({"slot":slot} if slot is not None else {})}))
        identity(body,env,sha)
        return body
    verify()
    require(action("v6-status").get("samples")==[],"New test namespace not empty")
    require(int(time.time()*1000)<start-15000,"Finite trial start missed")
    save("v6_trial_ready",trialVersion=ident,bundleSha256=sha,startAt=start,endAt=start+COUNT*STEP)
    observed=[]
    cleanup_needed=False
    def probe(slot):
        nonlocal cleanup_needed
        cleanup_needed=True
        row=sample(action("v6-cycle",slot),env,sha,slot,start)
        require("maintenanceEvidence" in row,"New diagnostic evidence missing")
        return row
    def record(data):
        observed[:]=data
        save("v6_trial_observing",observations=list(data),invocations=len(data),partialTimingProjection=ten_minute_candidate_projection([r["durationMs"] for r in data]))
    try:
        collect(start,verify_slot,probe,record)
        verify()
        stored=action("v6-status").get("samples")
        require(isinstance(stored,list) and len(stored)==COUNT and all(s.get("at")==r["at"] and s.get("main")==r["main"] and s.get("reserveReady")==r["reserveReady"] and s.get("readiness")==r["readiness"] for s,r in zip(stored,observed)),"Stored finite slots differ")
        forecast=ten_minute_candidate_projection([r["durationMs"] for r in observed])
        save("v6_trial_measured",timingProjection=forecast,storedSlotsVerified=True)
        require(forecast["withinComputeTarget"] and all(r["main"]=="healthy" and r["reserveReady"] and not r["warmFallback"] for r in observed),"Full v6 cycle did not meet health/budget target")
    finally:
        if cleanup_needed:
            wait_until(start+COUNT*STEP+AGE+60000)
            verify()
            require(action("v6-cleanup").get("cleaned") is True,"Exact test cleanup not confirmed")
            require(action("v6-status").get("samples")==[],"Test records remain")
            save("v6_trial_cleaned",testCleanupConfirmed=True)
    verify()
    final=consistent_status(request,get,WARM_BASE_ID,revision)
    require(main_mode(final,revision),"Owner mode changed during finite trial")
    save("v6_trial_complete",fullCycleTimingVerified=True,budgetAcceptanceVerified=False,automaticActivationVerified=False,realPaymentVerified=False)
    return report
