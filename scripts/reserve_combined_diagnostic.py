"""Finite isolated QR observer diagnostic; never modifies serving routes.

Only explicit reviewed dispatch may publish a credential-free private version.
Existing aliases, IAM, triggers, mode, database and payments stay unchanged.
"""
import base64
import datetime as dt
import hashlib
import io
import time
import zipfile
from pathlib import Path
from reserve_auto_prepare import digest,invoke,object_body,tag_capacity,write_report
from reserve_auto_release import (inventory,candidate,consistent_status,gateway_binding,timer_kind,main_mode,
    SERIAL_VERSION,SERIAL_SOURCE,combined_source,manual_status,PROBE_NAMES,PROBE_CODES)
from reserve_auto_recovery import FID,OLD_SPEC
from reserve_rollout_preflight import FUNCTIONS,version,valid_id
from reserve_live_activation import versions,owner
from reserve_integrated_deploy import require,wait

CONFIRM="REVIEWED_BILLING_FOR_SIX_READ_ONLY_CLOUD_PROBES"
ACTION="reserve-combined-diagnostic"
PREFIX="Isolated combined QR diagnostic "
WARM_PREFIX="Isolated warm-first QR diagnostic "
WARM_PROFILE="warm-first-v1"
WARM_ACTION="diagnostic-warm"
# Exact previously verified v5 from run 49456262464; no floating new candidate.
WARM_BASE_ID="d4e4s8frl1sss7lfqbin"
WARM_BASE_SOURCE="323bd7db04f84219f0b4fc24e7b102f6607de014"
COUNT=6
INTERVAL=75
FILES={"index.js":"reserve-combined-diagnostic.cjs","reserve-health-observer.cjs":"reserve-health-observer.cjs"}
DECISIONS={"keep_main","hold","candidate_reserve"}
CLASSES={"healthy","uncertain","main_unavailable","main_storage_failure","main_unreachable"}


def authorize(settings):
    require(settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch" and
            settings.get("AUTO_QR_CONFIRM")==CONFIRM,"Review actual cloud billing before finite diagnostic")
    require(settings.get("AUTO_QR_ACTION") in ("diagnostic",WARM_ACTION),"Unexpected diagnostic action")


def bundle(root):
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,"w",compression=zipfile.ZIP_DEFLATED) as z:
        for name,src in FILES.items():
            raw=(Path(root)/"scripts"/src).read_bytes()
            require(0<len(raw)<=100000,"Diagnostic source missing or oversized")
            info=zipfile.ZipInfo(name,date_time=(2026,1,1,0,0,0))
            info.compress_type=zipfile.ZIP_DEFLATED
            z.writestr(info,raw)
    return buf.getvalue()


def identity(raw):
    sha=hashlib.sha256(raw).hexdigest()
    return sha,"$latest"


def env_for(sha,warm=False):
    env={"RESERVE_COMBINED_DIAGNOSTIC":"1","RESERVE_COMBINED_DIAGNOSTIC_SHA256":sha}
    if warm:env["RESERVE_COMBINED_DIAGNOSTIC_PROFILE"]=WARM_PROFILE
    return env


def exact_version(v,sha,tag,warm=False):
    return (v.get("functionId")==FID and valid_id(v.get("id")) and v.get("status")=="ACTIVE" and
            tag in v.get("tags",[]) and (not warm or v.get("tags")==[tag]) and
            v.get("description")== (WARM_PREFIX if warm else PREFIX)+sha and
            v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and
            str(v.get("resources",{}).get("memory"))=="268435456" and
            v.get("executionTimeout") in ("60s","60.000s") and
            v.get("environment")==env_for(sha,warm) and not v.get("serviceAccountId") and
            not any(v.get(k) for k in ("secrets","mounts","storageMounts","connectivity")))


def scan(data):
    require(isinstance(data,dict) and set(data)==set(PROBE_NAMES),"Invalid diagnostic scan")
    result={}
    for name in PROBE_NAMES:
        p=data[name]
        require(isinstance(p,dict) and p.get("state") in ("ok","down","unknown") and
                isinstance(p.get("code"),str) and p["code"] in PROBE_CODES and
                type(p.get("ms")) is int and 0<=p["ms"]<=60000,"Invalid diagnostic probe")
        result[name]={k:p[k] for k in ("state","code","ms")}
    return result


def summarize(body,sha,warm=False):
    require(body.get("diagnosticOnly") is True and body.get("readOnly") is True and
            type(body.get("paymentsCreated")) is int and body["paymentsCreated"]==0 and
            body.get("bundleSha256")==sha and type(body.get("durationMs")) is int and
            0<=body["durationMs"]<=60000,"Diagnostic runtime identity or bounds differ")
    r=body.get("observation")
    require(isinstance(r,dict) and r.get("decision") in DECISIONS and
            r.get("main_classification") in CLASSES and r.get("confirmation") in CLASSES|{None} and
            type(r.get("combinedFallback")) is bool and r.get("dns_changed") is False and
            r.get("reserve_form_only") is True and r.get("mode")=="observe_only","Invalid diagnostic observation")
    if warm:
        require(body.get("profile")==WARM_PROFILE and r.get("warmFirst") is True and
                type(r.get("combinedSkipped")) is bool,"Warm-first runtime not confirmed")
    first=scan(r.get("first"))
    second=scan(r["second"]) if r.get("second") is not None else None
    initial=scan(r["combinedFirst"]) if r.get("combinedFirst") is not None else None
    return {"durationMs":body["durationMs"],"decision":r["decision"],
            "mainClassification":r["main_classification"],"confirmation":r["confirmation"],
            "combinedFallback":r["combinedFallback"],"first":first,"second":second,
            **({"profile":WARM_PROFILE,"combinedSkipped":r["combinedSkipped"]} if warm else {}),
            "combinedFirst":initial,"mainHealthy":r["decision"]=="keep_main",
            "reserveFormReady":first["reserve"]["state"]=="ok" and
              (second is None or second["reserve"]["state"]=="ok") and
              (initial is None or initial["reserve"]["state"]=="ok")}


def collect(probe,save,clock=time.monotonic,sleep=time.sleep):
    rows=[]
    for i in range(COUNT):
        start=clock()
        row=probe()
        row.update(round=i+1,at=dt.datetime.now(dt.timezone.utc).isoformat())
        rows.append(row)
        save(rows)
        if i+1<COUNT:sleep(max(0,INTERVAL-(clock()-start)))
    return rows


def run(request,settings,root,report_path):
    authorize(settings)
    warm=settings.get("AUTO_QR_ACTION")==WARM_ACTION
    base_id=WARM_BASE_ID if warm else SERIAL_VERSION
    prefix=WARM_PREFIX if warm else PREFIX
    get=lambda url:request(url,label="Read-only cloud inspection")
    report={"operation":WARM_ACTION if warm else "diagnostic","activationAuthorized":False,"billingVerifiedByApi":False,
            "newFunctionResourcesCreated":0,"newCloudVersionsCreated":0,"gatewayChanged":False,
            "dnsChanged":False,"timerChanged":False,"modeChanged":False,"paymentsCreated":0,
            "permanentMonitorEnabled":False,"maxInvocations":COUNT,"observations":[]}
    def save(stage,**fields):
        report.update(stage=stage,**fields)
        write_report(report_path,report)
    def guard():
        g,before,_,caller,route,t=inventory(get)
        require(route=="manual" and digest(before)==OLD_SPEC and timer_kind(t,caller)=="staged" and
                t.get("status")=="PAUSED","Diagnostic requires exact manual gateway and stopped timer")
        current=candidate(get)
        require(current["id"]==base_id and
                (combined_source(current)==WARM_BASE_SOURCE if warm else
                 current.get("environment",{}).get("RESERVE_AUTO_SOURCE_SHA")==SERIAL_SOURCE),
                "Pinned live alias differs")
        return gateway_binding(g)
    save("diagnostic_preflight")
    binding=guard()
    status=consistent_status(request,get,base_id)
    revision=status["revision"]
    require(main_mode(status,revision),"Explicit forced main required")
    raw=bundle(root)
    sha,tag=identity(raw)
    # Run 42 stopped before publishing because the conservative tag cap
    # already includes $latest. Reuse that automatically moved tag only;
    # all named aliases remain unchanged. inventory() proves the exact
    # manual gateway and both paused timers reference named aliases.
    rows=versions(get,FID)
    capacity=tag_capacity(rows,FID,tag)
    require(capacity["candidateExists"],"Existing latest tag unavailable")
    latest=version(get,FID,tag)
    require(owner(rows,tag)==latest["id"],"Latest tag inventory differs")
    named_pins={t:v["id"] for v in rows for t in v.get("tags",[]) if t!="$latest"}
    existing=latest["id"]
    save("diagnostic_tag_preflight",tagCapacity=capacity,diagnosticTag=tag)
    def verify_named_pins():
        current_rows=versions(get,FID)
        cap=tag_capacity(current_rows,FID,tag)
        require(cap["candidateExists"] and
                {t:v["id"] for v in current_rows for t in v.get("tags",[]) if t!="$latest"}==named_pins,
                "Named version pins changed")
        return current_rows
    if not exact_version(latest,sha,tag,warm):
        # Only the exact named predecessor may own latest at publication.
        # The older diagnostic is retained; one new warm publication at most.
        require(latest["id"]==base_id and (not warm or combined_source(latest)==WARM_BASE_SOURCE),
                "Unexpected latest version; inspect before publication")
        require(not any(str(v.get("description","")).startswith(prefix) for v in rows),
                "Existing diagnostic publication differs; inspect instead of creating another")
        require(guard()==binding,"Gateway binding changed before publication")
        require(owner(verify_named_pins(),tag)==base_id and version(get,FID,tag)["id"]==base_id,
                "Latest version changed before publication")
        payload={"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler",
                 "description":prefix+sha,"resources":{"memory":"268435456"},"executionTimeout":"60s",
                 "content":base64.b64encode(raw).decode(),"environment":env_for(sha,warm),
                 "logOptions":{"disabled":True}}
        save("diagnostic_publication_requested",publicationOutcome="unconfirmed")
        result=wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one isolated diagnostic version"))
        require(valid_id(result.get("id")),"Diagnostic version publication not confirmed")
        existing=result["id"]
        save("diagnostic_published",newCloudVersionsCreated=1,diagnosticVersion=existing,publicationOutcome="confirmed")
    def verify():
        require(guard()==binding,"Serving gateway or paused timer changed")
        v=version(get,FID,tag)
        require(v["id"]==existing and exact_version(v,sha,tag,warm) and owner(verify_named_pins(),tag)==existing,
                "Diagnostic alias or version changed")
    verify()
    save("diagnostic_ready",diagnosticVersion=existing,bundleSha256=sha)
    def probe():
        verify()
        body=object_body(invoke(request,FID,tag,{"action":ACTION}))
        return summarize(body,sha,warm=True) if warm else summarize(body,sha)
    observed=collect(probe,lambda r:save("diagnostic_observing",observations=list(r),invocations=len(r)))
    verify()
    final=consistent_status(request,get,base_id,revision)
    require(main_mode(final,revision),"Owner mode changed during diagnostic")
    manual=manual_status(request)
    require(main_mode(manual,revision),"Manual mode readback differs")
    if warm:
        from reserve_auto_budget import ten_minute_candidate_projection
        save("warm_first_timing_projection",timingProjection=ten_minute_candidate_projection(
            [row["durationMs"] for row in observed]),projectionExcludesSdkAndState=True)
    save("diagnostic_complete",observations=observed,invocations=len(observed),
         allMainHealthy=all(r["mainHealthy"] for r in observed),
         allReserveFormsReady=all(r["reserveFormReady"] for r in observed),
         fallbackCount=sum(r["combinedFallback"] for r in observed),
         finalManualMainHealthy=manual["mainHealthy"],finalManualReserveReady=manual["reserveReady"],
         realPaymentVerified=False,automaticActivationVerified=False,
         budgetAcceptanceVerified=False,recurringScheduleVerified=False)
    return report
