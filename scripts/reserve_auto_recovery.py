"""Repair only the exact interrupted QR trial of 12 Dec; refresh live catalog.

No new resources, permissions, payment operations, DNS, gateway, live routing
state or tag deletion. A mismatched trigger is reported, not overwritten.
"""
import datetime as dt
import json
import re
import subprocess
import tempfile
import time
from pathlib import Path
from reserve_auto_prepare import digest,invoke,object_body,verify_candidate,write_report,FUNCTION_NAME,exact_manual
from reserve_auto_stage_guard import NAME,matches,rule as bootstrap_rule,safe_references,finite_single_cron,TAG as BOOTSTRAP_TAG
from reserve_auto_trial import exact_trial,paused_reset_allowed,timer_readback,restore_bootstrap
from reserve_integrated_deploy import require,wait
from reserve_live_activation import TRIGGERS,timers
from reserve_manual_deploy import environment,integration,extend,TAG as MANUAL_TAG,same_spec
from reserve_rollout_preflight import FUNCTIONS,GATEWAYS,FOLDER,QR_ID,QR_HOST,cloud_list,by_name,private_access,spec,domains,version
from reserve_catalog_sync import publish_catalog,transport as catalog_transport,META,OBJECT,LIMIT,bucket_privacy_issue,stamp

FID="d4evql0kgdemm0qgkbde"
TRIGGER_ID="a1s87hoq3lp1v68im5it"
OLD_SPEC="8ce65bccbf349efc754dc9765490c70517a7a4435e1212090fd81ec6ed25e7a8"
MANUAL_VERSION="d4enda99dr303lo6c9tr"
INCIDENT_VERSION="d4evrl69kvuvtqudg5de"
FAILED_TAG="auto-qr-trial-670b6368adc9"
FAILED_DESC="Finite isolated QR trial 670b6368adc9"
FAILED_TEST="e09f34dc0c0ae0b55b4513a8e314e909"
FAILED_START=dt.datetime(2026,12,12,2,25,tzinfo=dt.timezone.utc)
FAILED_CRON="25,26,27,28,29,30 2 12 12 ? 2026"
ORIGINAL_CRON="0 0 14 12 ? 2026"

def known_mixed_paused(t,caller):
    # Observed in run 48923761696: schedule/payload changed, tag stayed at
    # qr-redirect. Permit resetting the same tag on this exact stopped timer.
    if not isinstance(t,dict) or t.get("status")!="PAUSED":return False
    try:
        checks=timer_readback(t,FID,caller,FAILED_TAG,FAILED_CRON,TRIGGER_ID)
        timer=t["rule"]["timer"]
        action=timer.get("invokeFunction") or timer.get("invokeFunctionWithRetry")
        return checks["tag"] is False and all(checks[k] is True for k in ("identity","labels","schedule","ruleShape","actionShape","function","invoker","payload","retry","dlq")) and action.get("functionTag")==BOOTSTRAP_TAG
    except (KeyError,TypeError,AttributeError):return False

def classify(t,caller):
    if t.get("id")!=TRIGGER_ID:return "unexpected"
    status=t.get("status")
    if status not in ("ACTIVE","PAUSED"):return "unexpected"
    if matches(t,FID,caller,False):return "bootstrap_"+status.lower()
    if exact_trial(t,FID,caller,FAILED_TAG,FAILED_CRON,TRIGGER_ID):return "failed_trial_"+status.lower()
    if known_mixed_paused(t,caller):return "known_mixed_paused"
    if paused_reset_allowed(t,FID,caller,FAILED_TAG,TRIGGER_ID):return "known_paused_reset"
    return "unexpected"

def safe_readback(t,caller):
    rule=t.get("rule")
    timer=rule.get("timer") if isinstance(rule,dict) else None
    timer=timer if isinstance(timer,dict) else {}
    action=timer.get("invokeFunction") or timer.get("invokeFunctionWithRetry")
    action=action if isinstance(action,dict) else {}
    return {"classification":classify(t,caller),"status":t.get("status") if t.get("status") in ("ACTIVE","PAUSED","CREATING") else "unknown",
        "expectedId":t.get("id")==TRIGGER_ID,"expectedFolder":t.get("folderId")==FOLDER,
        "expectedName":t.get("name")==NAME,"expectedFunction":action.get("functionId")==FID,
        "expectedInvoker":action.get("serviceAccountId")==caller,"knownTag":action.get("functionTag") in (FAILED_TAG,"qr-redirect"),
        "knownPayload":timer.get("payload") in ("reserve-auto-minute-v1","reserve-auto-minute-bootstrap-v1"),
        "pausedResetAllowed":paused_reset_allowed(t,FID,caller,FAILED_TAG,TRIGGER_ID),
        "trialRuleChecks":timer_readback(t,FID,caller,FAILED_TAG,FAILED_CRON,TRIGGER_ID)}

def wait_readback(get,path,predicate):
    deadline=time.monotonic()+300
    while True:
        t=get(path)
        if predicate(t):return t
        require(time.monotonic()<deadline,"Exact trigger readback not confirmed")
        time.sleep(2)

def recover(request,settings,report_path):
    get=lambda url:request(url,label="Read-only recovery inspection")
    report={"stage":"recovery_inspection","dnsChanged":False,"liveRoutingChanged":False,"paymentsCreated":0,"permanentMonitorEnabled":False}
    write_report(report_path,report)
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),FUNCTION_NAME)
    require(f and f.get("id")==FID and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-qr-router" and private_access(get,FID),"Unexpected private QR function")
    g=get(GATEWAYS+"/"+QR_ID)
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST and not domains(g) and not g.get("attachedDomains"),"Unexpected QR gateway")
    before=spec(get,g);caller=integration(before,FID)
    require(digest(before)==OLD_SPEC and same_spec(before,extend(before,FID,MANUAL_TAG)),"Live gateway spec differs from interrupted trial")
    env=environment(get,settings)
    require(exact_manual(get,FID,env)["id"]==MANUAL_VERSION,"Manual serving version changed")
    old=version(get,FID,"qr-redirect")
    require(old["id"]==INCIDENT_VERSION and old.get("environment")=={"RESERVE_QR_REDIRECT_ENABLED":"1"},"Original incident version changed")
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(FID not in json.dumps(spec(get,other)),"Other gateway references QR function")
    refs=[t for t in timers(get) if t.get("name")==NAME or FID in json.dumps(t)]
    require(len(refs)==1 and refs[0].get("id")==TRIGGER_ID,"Unknown trigger inventory")
    path=TRIGGERS+"/"+TRIGGER_ID
    current=get(path);kind=classify(current,caller)
    report.update(readback=safe_readback(current,caller));write_report(report_path,report)
    require(kind!="unexpected","Unknown trigger state; no writes")
    # Prove the failed tag is the isolated entrypoint's exact known configuration
    # before changing its trigger or invoking test cleanup.
    previous_env={k:env[k] for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")}
    previous_env.update({"RESERVE_AUTO_TRIGGER_ID":TRIGGER_ID,"RESERVE_AUTO_TRIAL_ID":FAILED_TEST,"RESERVE_AUTO_TRIAL_START":str(int(FAILED_START.timestamp()*1000))})
    require(verify_candidate(get,FID,FAILED_TAG,FAILED_DESC,previous_env).get("id"),"Failed private trial version not verified")
    if kind.endswith("_active"):
        require(spec(get,g)==before and classify(get(path),caller)==kind,"Trigger changed before pause")
        wait(get,request(path+":pause",{},label="Pause exact known trigger"))
        current=wait_readback(get,path,lambda t:classify(t,caller)==kind.replace("_active","_paused"))
        kind=classify(current,caller)
    if kind in ("failed_trial_paused","known_paused_reset","known_mixed_paused"):
        require(spec(get,g)==before and get(path)==current,"Trigger changed before restoration")
        now=dt.datetime.now(dt.timezone.utc)
        original=dt.datetime(2026,12,14,tzinfo=dt.timezone.utc)
        cron=ORIGINAL_CRON if now<original else finite_single_cron(now)
        wanted=bootstrap_rule(FID,caller,cron)
        if kind=="known_mixed_paused":
            # The target tag is already qr-redirect. No target update is
            # attempted, only the original bounded schedule and payload.
            wait(get,request(path,{"updateMask":"rule","rule":wanted},label="Restore known mixed paused bootstrap",method="PATCH"))
            current=wait_readback(get,path,lambda t:classify(t,caller) in ("bootstrap_active","bootstrap_paused"))
            if classify(current,caller)=="bootstrap_active":
                wait(get,request(path+":pause",{},label="Pause restored bounded bootstrap"))
                current=wait_readback(get,path,lambda t:classify(t,caller)=="bootstrap_paused")
        else:
            restore_bootstrap(request,get,path,current,FID,caller,FAILED_TAG,FAILED_CRON,TRIGGER_ID,wanted)
        current=get(path)
        report.update(restoredReadback=safe_readback(current,caller));write_report(report_path,report)
    require(classify(get(path),caller)=="bootstrap_paused" and safe_references(timers(get),FID,caller),"Paused bootstrap not verified")
    require(spec(get,g)==before and private_access(get,FID),"Live gateway or access changed")
    report.update(stage="bootstrap_restored",bootstrapPaused=True);write_report(report_path,report)
    # The previous trial can only have written six isolated rows. Wait-free:
    # if its delivery/execution window has not expired, do not clean it yet.
    if dt.datetime.now(dt.timezone.utc)>=FAILED_START+dt.timedelta(minutes=9):
        body=object_body(invoke(request,FID,FAILED_TAG,{"action":"trial-status","testId":FAILED_TEST}))
        samples=body.get("samples")
        require(isinstance(samples,list) and len(samples)<=6,"Previous trial samples not verified")
        report["previousTrialSamples"]=len(samples)
        require(object_body(invoke(request,FID,FAILED_TAG,{"action":"trial-cleanup","testId":FAILED_TEST})).get("cleaned") is True,"Prior isolated cleanup not confirmed")
        report["previousTrialCleaned"]=True
    else:report["previousTrialCleaned"]=False
    report["stage"]="recovery_finished";write_report(report_path,report)
    return report

DIAGNOSTIC=re.compile(rb"Catalog diagnostic: (points|products|advisors|catalog|validation) (http_[1-5][0-9]{2}|timeout|transport|response_size|json|invalid_shape|invalid_values|unexpected)")

def safe_catalog_failure(error,stderr,step):
    if isinstance(error,subprocess.TimeoutExpired):
        return {"stage":step,"reason":"process_timeout"}
    if isinstance(error,OSError):
        return {"stage":step,"reason":"process_unavailable"}
    if stderr is not None:
        match=DIAGNOSTIC.fullmatch(stderr.strip()) if len(stderr)<=256 else None
        if match:
            return {"stage":match.group(1).decode("ascii"),"reason":match.group(2).decode("ascii")}
    return {"stage":step,"reason":"unclassified"}

def saved_catalog(iam,script,workspace,directory,runner=subprocess.run,request=catalog_transport,now=None):
    """Read/validate only the existing private object; never log its contents.
    No primary-site calls, changes, or substitution for a fresh snapshot.
    """
    now=now or dt.datetime.now(dt.timezone.utc)
    try:
        code,_,meta=request("GET",META,iam)
        if code!=200 or bucket_privacy_issue(json.loads(meta)):
            return {"verified":False,"reason":"privacy_unconfirmed"}
        code,_,raw=request("GET",OBJECT,iam)
        if code!=200 or not raw or len(raw)>LIMIT:
            return {"verified":False,"reason":"object_unavailable"}
        created=stamp(raw)
        age=(now-created).total_seconds()
        if not -60<=age<=14*86400:
            return {"verified":False,"reason":"expired_or_future"}
        # Reuse the same strict price, identity and advisor validator as the
        # publisher; file is temporary, not a workflow artifact.
        path=Path(directory)/"previous.json"
        path.write_bytes(raw)
        runner(["node",str(script),"--validate-snapshot",str(path)],cwd=workspace,
            stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=30)
        value=json.loads(raw)
        return {"verified":True,"ageMinutes":max(0,int(age//60)),
                "withinAutoCatalogLimit":age<=12*3600,
                "points":len(value["points"]),"variants":len(value["variants"])}
    except (Exception,SystemExit):
        return {"verified":False,"reason":"unavailable_or_invalid"}

def refresh_catalog(iam,workspace,tmp,runner=subprocess.run,publisher=publish_catalog,previous=saved_catalog):
    workspace=Path(workspace);tmp=Path(tmp)
    script=workspace/"scripts/build-emergency-payment.cjs"
    require(script.is_file(),"Catalog snapshot script unavailable")
    # No stale or synthetic fallback, no publication if collection/validation fails.
    # Use the existing conditional PUT, privacy, ETag and readback checks.
    with tempfile.TemporaryDirectory(prefix="reserve-refresh-",dir=tmp) as d:
        path=Path(d)/"catalog.json"
        step="collection"
        with tempfile.TemporaryFile() as err:
            try:
                with path.open("wb") as out:
                    runner(["node",str(script),"--snapshot"],cwd=workspace,stdout=out,stderr=err,check=True,timeout=60)
                step="validation"
                err.seek(0);err.truncate()
                runner(["node",str(script),"--validate-snapshot",str(path)],cwd=workspace,stdout=subprocess.DEVNULL,stderr=err,check=True,timeout=30)
            except (OSError,subprocess.SubprocessError) as error:
                err.seek(0)
                diagnostic=safe_catalog_failure(error,err.read(257),step)
                print("Reserve catalog collection: "+json.dumps(diagnostic,sort_keys=True),flush=True)
                retained=previous(iam,script,workspace,d,runner=runner)
                print("Retained catalog readback: "+json.dumps(retained,sort_keys=True),flush=True)
                raise SystemExit("Live catalog collection or validation failed; existing catalog unchanged") from None
        publisher(iam,FOLDER,path)


def ensure_fresh_catalog(iam,workspace,tmp,previous=saved_catalog,refresh=refresh_catalog):
    """Verify a recent private snapshot before any recurring monitor starts.
    Keep the 12-hour readiness limit; require <4 hours at acceptance start.
    Refresh once only if needed. No synthetic data or relaxed validator.
    """
    workspace=Path(workspace);tmp=Path(tmp)
    script=workspace/"scripts/build-emergency-payment.cjs"
    require(script.is_file(),"Catalog snapshot script unavailable")
    def inspect():
        with tempfile.TemporaryDirectory(prefix="reserve-check-",dir=tmp) as d:
            return previous(iam,script,workspace,d)
    def fresh(result):
        return result.get("verified") is True and result.get("withinAutoCatalogLimit") is True and type(result.get("ageMinutes")) is int and 0<=result["ageMinutes"]<240
    before=inspect()
    print("Preactivation catalog readback: "+json.dumps(before,sort_keys=True),flush=True)
    if fresh(before):
        return {**before,"refreshed":False}
    refresh(iam,workspace,tmp)
    after=inspect()
    print("Preactivation catalog readback after refresh: "+json.dumps(after,sort_keys=True),flush=True)
    require(fresh(after),"Fresh private catalog not confirmed; monitor remains paused")
    return {**after,"refreshed":True}
