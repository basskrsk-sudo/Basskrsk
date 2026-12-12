"""One finite trial using the existing paused bootstrap, never live state.

The trial tag is private and not referenced by any gateway. The timer has
exactly six UTC minute slots on one date, even if the runner is terminated.
"""
import base64
import datetime as dt
import json
import re
import secrets
import time
from reserve_auto_prepare import inventory,invoke,object_body,verify_candidate,tag_capacity,write_report
from reserve_auto_stage_guard import NAME,PURPOSE,matches,rule as bootstrap_rule,single_date,TAG as BOOTSTRAP_TAG,PAYLOAD as BOOTSTRAP_PAYLOAD
from reserve_live_activation import TRIGGERS,versions,owner,timer_diagnostics,TIMER,CRON,timers
from reserve_rollout_preflight import FUNCTIONS,QR_ID,GATEWAYS,FOLDER,private_access,spec,version,domains,valid_id
from reserve_integrated_deploy import wait,require,RUNTIME

PINNED="auto-qr-v1-874ea71e1304"
PINNED_DESC="Automatic QR candidate 874ea71e1304"
PAYLOAD="reserve-auto-minute-v1"
COUNT=6
DISPOSABLE_PURPOSE='reserve-qr-finite-trial'
DISPOSABLE_PREFIX='hvostmarket-auto-qr-trial-'

def schedule(now):
    require(now.tzinfo is not None,"UTC clock required")
    start=now.astimezone(dt.timezone.utc).replace(second=0,microsecond=0)+dt.timedelta(minutes=7)
    if start.minute>54:start=(start+dt.timedelta(hours=1)).replace(minute=0)
    require(2026<=start.year<=2099,"Invalid trial calendar year")
    minutes=",".join(str(start.minute+i) for i in range(COUNT))
    return start,f"{minutes} {start.hour} {start.day} {start.month} ? {start.year}"

def trial_rule(fid,caller,tag,cron):
    return {"timer":{"cronExpression":cron,"payload":PAYLOAD,"invokeFunction":{"functionId":fid,"functionTag":tag,"serviceAccountId":caller}}}

def six_slots(cron):
    # Only an exact six-minute contiguous list or equivalent closed range.
    # No wildcard, step, recurring year, or ambiguous day-of-week.
    if not isinstance(cron,str):return None
    parts=cron.split()
    if len(parts)!=6 or parts[4]!="?":return None
    minute,hour,day,month,_,year=parts
    if not all(re.fullmatch(r"\d{1,2}",p) for p in (hour,day)) or not re.fullmatch(r"\d{4}",year):return None
    months={m:i+1 for i,m in enumerate(("JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"))}
    if re.fullmatch(r"\d{1,2}",month):month=int(month)
    else:month=months.get(month.upper())
    if not month:return None
    if re.fullmatch(r"\d{1,2}-\d{1,2}",minute):
        a,b=map(int,minute.split("-"))
        if b-a!=5:return None
        minutes=list(range(a,b+1))
    else:
        vals=minute.split(",")
        if len(vals)!=COUNT or not all(re.fullmatch(r"\d{1,2}",p) for p in vals):return None
        minutes=sorted(map(int,vals))
    if minutes!=list(range(minutes[0],minutes[0]+COUNT)) or not 0<=minutes[0]<=54:return None
    if not 2026<=int(year)<=2099:return None
    try:return tuple(dt.datetime(int(year),month,int(day),int(hour),m,tzinfo=dt.timezone.utc) for m in minutes)
    except ValueError:return None

def timer_readback(t,fid,caller,tag,cron,ident):
    """Fixed diagnostic fields only; no arbitrary cloud values or secrets."""
    import copy
    out={"identity":False,"labels":False,"schedule":False,"ruleShape":False,
         "actionShape":False,"function":False,"tag":False,"invoker":False,
         "payload":False,"retry":False,"dlq":False}
    if not isinstance(t,dict):return out
    out["identity"]=t.get("id")==ident and valid_id(ident) and t.get("name")==NAME and t.get("folderId")==FOLDER
    out["labels"]=t.get("labels")=={"project":"hvostmarket","purpose":PURPOSE}
    try:
        actual=t["rule"]["timer"]["cronExpression"]
        out["schedule"]=six_slots(cron) is not None and six_slots(actual)==six_slots(cron)
        # Cron syntax and retry fields are nonsensitive, but allow only
        # documented characters and bounded lengths before logging.
        if isinstance(actual,str) and re.fullmatch(r"[0-9A-Za-z*?,/ #\-]{1,100}",actual):out["actualCron"]=actual
        normalized=copy.deepcopy(t)
        normalized["name"]=TIMER
        normalized["labels"]={"project":"hvostmarket","purpose":"reserve-payment-maintenance"}
        normalized["rule"]["timer"]["cronExpression"]=CRON
        wanted=trial_rule(fid,caller,tag,CRON)
        checks=timer_diagnostics(normalized,wanted)
        for key in ("ruleShape","actionShape","function","tag","invoker","payload","retry","dlq"):
            out[key]=checks[key]
        action=t["rule"]["timer"].get("invokeFunction") or t["rule"]["timer"].get("invokeFunctionWithRetry")
        retry=action.get("retrySettings") if isinstance(action,dict) else None
        if isinstance(retry,dict):
            n=retry.get("retryAttempts")
            if type(n) is int and 0<=n<=5 or isinstance(n,str) and re.fullmatch(r"[0-5]",n):out["retryAttempts"]=int(n)
            interval=retry.get("interval")
            if isinstance(interval,str) and re.fullmatch(r"\d{1,2}(?:\.\d{1,9})?s",interval):out["retryInterval"]=interval
    except (KeyError,TypeError,AttributeError,ValueError):pass
    return out

def paused_reset_allowed(t,fid,caller,tag,ident):
    """A narrowly scoped repair guard, NEVER a permission to activate.

    The known stopped test trigger may be reset to the original bounded
    bootstrap even if the old cron has unexpected normalization. Require the
    exact resource, label set, sole invocation and known tag/payload pair,
    with no external action/DLQ. Unknown ACTIVE or unrelated resources are
    never written. Caller separately verifies versions and gateway pins.
    """
    if not isinstance(t,dict) or not all(valid_id(x) for x in (ident,fid,caller)):return False
    if t.get("status")!="PAUSED" or t.get("id")!=ident or t.get("folderId")!=FOLDER or t.get("name")!=NAME or t.get("labels")!={"project":"hvostmarket","purpose":PURPOSE}:return False
    rule=t.get("rule")
    if not isinstance(rule,dict) or set(rule)!={"timer"}:return False
    timer=rule["timer"]
    if not isinstance(timer,dict) or set(timer)-{"cronExpression","payload","invokeFunction","invokeFunctionWithRetry"}:return False
    cron=timer.get("cronExpression")
    if not isinstance(cron,str) or not re.fullmatch(r"[0-9A-Za-z*?,/ #\-]{1,100}",cron):return False
    names=[k for k in ("invokeFunction","invokeFunctionWithRetry") if k in timer]
    if len(names)!=1:return False
    action=timer[names[0]]
    if not isinstance(action,dict) or set(action)-{"functionId","functionTag","serviceAccountId","retrySettings","deadLetterQueue"}:return False
    if action.get("functionId")!=fid or action.get("serviceAccountId")!=caller:return False
    if (action.get("functionTag"),timer.get("payload")) not in ((tag,PAYLOAD),(BOOTSTRAP_TAG,BOOTSTRAP_PAYLOAD)):return False
    if action.get("deadLetterQueue") not in (None,{},{"queueId":"","serviceAccountId":""}):return False
    # Retry differences are only tolerated for RESET of an already-paused
    # resource; the new rule explicitly uses invokeFunction (once).
    retry=action.get("retrySettings")
    if retry not in (None,{}):
        if not isinstance(retry,dict) or set(retry)-{"retryAttempts","interval"}:return False
        n=retry.get("retryAttempts",0)
        if not (type(n) is int and 0<=n<=5 or isinstance(n,str) and re.fullmatch(r"[0-5]",n)):return False
        interval=retry.get("interval","0s")
        if not isinstance(interval,str) or not re.fullmatch(r"\d{1,2}(?:\.\d{1,9})?s",interval) or float(interval[:-1])>60:return False
    return True

def wait_trigger(get,path,predicate):
    deadline=time.monotonic()+35
    while True:
        t=get(path)
        if predicate(t):return t
        require(time.monotonic()<deadline,"Expected trigger readback not confirmed")
        time.sleep(2)

def restore_bootstrap(request,get,path,current,fid,caller,tag,cron,ident,old_rule):
    # A verified active trial is stopped first. For an unexpected readback,
    # only a known already-PAUSED trigger may be repaired.
    if current.get("status")=="ACTIVE" and exact_trial(current,fid,caller,tag,cron,ident):
        wait(get,request(path+":pause",{},label="Pause exact finite trial"))
        current=wait_trigger(get,path,lambda t:t.get("status")=="PAUSED" and exact_trial(t,fid,caller,tag,cron,ident))
    if matches(current,fid,caller):return current
    if current.get("status")=="ACTIVE" and matches(current,fid,caller,False):
        wait(get,request(path+":pause",{},label="Pause exact original bootstrap"))
        return wait_trigger(get,path,lambda t:matches(t,fid,caller))
    require(paused_reset_allowed(current,fid,caller,tag,ident),"Original paused bootstrap not confirmed; manual inspection required")
    require(get(path)==current,"Trigger changed before safe reset")
    wait(get,request(path,{"updateMask":"rule","rule":old_rule},label="Restore exact finite read-only bootstrap",method="PATCH"))
    current=wait_trigger(get,path,lambda t:matches(t,fid,caller,False) and t.get("status") in ("PAUSED","ACTIVE"))
    if current["status"]=="ACTIVE":
        wait(get,request(path+":pause",{},label="Pause restored finite bootstrap"))
        current=wait_trigger(get,path,lambda t:matches(t,fid,caller))
    require(matches(current,fid,caller),"Restored bootstrap not confirmed paused")
    return current

def exact_trial(t,fid,caller,tag,cron,ident):
    report=timer_readback(t,fid,caller,tag,cron,ident)
    return all(report[k] is True for k in ("identity","labels","schedule","ruleShape","actionShape","function","tag","invoker","payload","retry","dlq"))

def summarize(samples,start,trigger_id=None):
    first=int(start.timestamp()//60)
    require(isinstance(samples,list) and len(samples)<=COUNT,"Invalid trial samples")
    require(all(isinstance(s,dict) and type(s.get("slot")) is int and first<=s["slot"]<first+COUNT
        and s.get("main") in ("healthy","down","uncertain") and type(s.get("reserveReady")) is bool
        and type(s.get("durationMs")) is int and 0<=s["durationMs"]<=60000 for s in samples),"Invalid trial sample")
    for s in samples:
        flags=s.get("readiness")
        require(isinstance(flags,dict) and set(flags)=={"form","catalog","maintenance"} and all(type(v) is bool for v in flags.values()) and all(flags.values())==s["reserveReady"],"Invalid trial readiness evidence")
    if trigger_id is not None:
        require(valid_id(trigger_id) and all(s.get('triggerId')==trigger_id for s in samples),'Trial event identity does not match created timer')
    slots=[s["slot"] for s in samples]
    require(slots==sorted(set(slots)),"Duplicate or unordered trial samples")
    duration=[s["durationMs"] for s in samples]
    return {"samples":samples,"expected":COUNT,"complete":slots==list(range(first,first+COUNT)),
            "allReserveReady":len(samples)==COUNT and all(s["reserveReady"] for s in samples),
            "notReadyCounts":{k:sum(not s["readiness"][k] for s in samples) for k in ("form","catalog","maintenance")},
            "maxObservedHandlerMs":max(duration,default=0),
            "projectedHandlerGiBHours30dAtMean":round((sum(duration)/len(duration))*0.25*43200/3600000,3) if duration else None,
            "projectionExcludesColdStartAndOtherCharges":True}

def disposable_rule(fid,caller,tag,cron,test_id):
    require(bool(re.fullmatch(r"[a-f0-9]{32}",test_id)) and six_slots(cron) is not None,"Invalid finite trial rule")
    rule=trial_rule(fid,caller,tag,cron)
    rule["timer"]["payload"]="reserve-auto-minute-trial-v2:"+test_id
    return rule

def disposable_matches(row,name,ident,fid,caller,tag,cron,test_id):
    import copy
    if not isinstance(row,dict) or not valid_id(ident) or row.get("id")!=ident or row.get("name")!=name or row.get("folderId")!=FOLDER or row.get("labels")!={"project":"hvostmarket","purpose":DISPOSABLE_PURPOSE}:return False
    try:
        if row["rule"]["timer"]["payload"]!=disposable_rule(fid,caller,tag,cron,test_id)["timer"]["payload"]:return False
        normalized=copy.deepcopy(row)
        normalized["name"]=NAME
        normalized["labels"]={"project":"hvostmarket","purpose":PURPOSE}
        normalized["rule"]["timer"]["payload"]=PAYLOAD
        return exact_trial(normalized,fid,caller,tag,cron,ident)
    except (KeyError,TypeError,AttributeError,SystemExit):return False

def run(request,bundle,settings,report_path):
    require(settings.get("GITHUB_EVENT_NAME") in ("push","workflow_dispatch"),"Unexpected trial event")
    get,fid,g,caller,_,_,env,before,_,old,manual,ts,state,inv=inventory(request,settings)
    write_report(report_path,{"stage":"read_only_preflight","before":inv,"liveRoutingChanged":False,"dnsChanged":False,"paymentsCreated":0,"permanentMonitorEnabled":False})
    candidates=[t for t in ts if matches(t,fid,caller)]
    require(len(candidates)==1,"Exact paused bootstrap required")
    bootstrap=candidates[0];bootstrap_path=TRIGGERS+"/"+bootstrap["id"]
    require(verify_candidate(get,fid,PINNED,PINNED_DESC,{**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":bootstrap["id"]}).get("id"),"Existing private candidate unavailable")
    sha=settings.get("GITHUB_SHA","")
    require(bool(re.fullmatch(r"[a-f0-9]{40}",sha)),"Unexpected workflow SHA")
    tag="auto-qr-trial-"+sha[:12];description="Finite isolated QR trial "+sha[:12]
    name=DISPOSABLE_PREFIX+sha[:12]
    rows=versions(get,fid)
    require(owner(rows,tag) is None and tag_capacity(rows,fid,tag)["freeForCandidate"],"Trial tag already exists or quota exhausted; no tags removed")
    require(not any(t.get("name")==name for t in ts),"Disposable timer already exists; inspect before retry")
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Trial bundle missing or oversized")
    test_id=secrets.token_hex(16)
    start,cron=schedule(dt.datetime.now(dt.timezone.utc))
    end=start+dt.timedelta(minutes=COUNT)
    report={"stage":"preflight","trialTag":tag,"trialName":name,"testId":test_id,"bootstrapId":bootstrap["id"],
        "startUtc":start.isoformat(),"endUtc":end.isoformat(),"cron":cron,"liveRoutingChanged":False,"dnsChanged":False,
        "paymentsCreated":0,"permanentMonitorEnabled":False,"before":inv}
    write_report(report_path,report)
    trial_env={k:env[k] for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")}
    trial_env.update({"RESERVE_AUTO_TRIAL_DISPOSABLE":"1","RESERVE_AUTO_TRIAL_ID":test_id,"RESERVE_AUTO_TRIAL_START":str(int(start.timestamp()*1000))})
    published=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler",
        "description":description,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,
        "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":trial_env,"logOptions":{"disabled":True},"tag":[tag]},label="Publish private isolated finite trial"))
    candidate=verify_candidate(get,fid,tag,description,trial_env)
    require(candidate["id"]==published.get("id") and private_access(get,fid),"Trial version identity not verified")
    def action(name):
        return object_body(invoke(request,fid,tag,{"action":name,"testId":test_id}))
    require(action("trial-status").get("samples")==[],"New test namespace not empty")
    require(invoke(request,fid,tag,{"httpMethod":"GET","path":"/q"}).get("statusCode")==503,"Trial HTTP guard failed")
    require(spec(get,g)==before and matches(get(bootstrap_path),fid,caller),"Gateway or paused bootstrap changed")
    wanted=disposable_rule(fid,caller,tag,cron,test_id)
    ident=None;path=None
    def report_stage(stage,**fields):
        report.update(stage=stage,**fields);write_report(report_path,report)
    def exact(t):
        return disposable_matches(t,name,ident,fid,caller,tag,cron,test_id)
    try:
        require(dt.datetime.now(dt.timezone.utc)<start-dt.timedelta(seconds=45),"Publication missed start window; leave bootstrap unchanged")
        require(not any(t.get("name")==name for t in timers(get)),"Disposable timer already exists")
        report_stage("create_disposable",candidateVersion=candidate["id"])
        created=wait(get,request(TRIGGERS,{"folderId":FOLDER,"name":name,
          "description":"Six calendar minutes, isolated private QR acceptance, no live state",
          "labels":{"project":"hvostmarket","purpose":DISPOSABLE_PURPOSE},"rule":wanted},label="Create one finite trial with pinned version"))
        require(valid_id(created.get("id")),"Disposable trigger identity not returned; inspect trial name")
        ident=created["id"];path=TRIGGERS+"/"+ident
        report_stage("disposable_created",triggerId=ident)
        current=wait_trigger(get,path,lambda t:exact(t) and t.get("status")=="ACTIVE")
        require(matches(get(bootstrap_path),fid,caller),"Original bootstrap changed")
        report_stage("finite_trial_active")
        deadline=end+dt.timedelta(seconds=90)
        while dt.datetime.now(dt.timezone.utc)<deadline:
            time.sleep(min(20,max(1,(deadline-dt.datetime.now(dt.timezone.utc)).total_seconds())))
            current=get(path)
            require(exact(current) and current.get("status")=="ACTIVE","Trial timer changed unexpectedly")
            result=summarize(action("trial-status").get("samples"),start,ident)
            report_stage("collecting",trial=result)
            if result["complete"]:break
        result=summarize(action("trial-status").get("samples"),start,ident)
        report_stage("observed",trial=result)
    except (Exception,SystemExit) as exc:
        msg=str(exc)
        reason=msg if isinstance(exc,SystemExit) and re.fullmatch(r"[A-Za-z0-9;: .,_-]{1,160}",msg) else type(exc).__name__
        report_stage("trial_error",trialError=reason)
        raise
    finally:
        if ident is not None:
            current=get(path)
            require(exact(current),"Disposable trigger differs; finite schedule and handler window limit execution")
            if current.get("status")=="ACTIVE":
                wait(get,request(path+":pause",{},label="Pause exact finite disposable trial"))
            current=wait_trigger(get,path,lambda t:exact(t) and t.get("status")=="PAUSED")
            report_stage("disposable_paused",bootstrapPaused=matches(get(bootstrap_path),fid,caller))
            # The handler also rejects delayed calls after the window.
            cleanup_at=end+dt.timedelta(minutes=3)
            while dt.datetime.now(dt.timezone.utc)<cleanup_at:
                time.sleep(min(20,max(1,(cleanup_at-dt.datetime.now(dt.timezone.utc)).total_seconds())))
            require(exact(get(path)) and get(path).get("status")=="PAUSED","Disposable trigger changed before cleanup")
            require(action("trial-cleanup").get("cleaned") is True,"Isolated cleanup not confirmed")
            current=get(path)
            require(exact(current) and current.get("status")=="PAUSED","Disposable trigger changed before removal")
            wait(get,request(path,label="Delete exact paused disposable trial",method="DELETE"))
            require(not any(t.get("id")==ident or t.get("name")==name for t in timers(get)),"Disposable trigger removal not confirmed")
            report_stage("disposable_removed",testRowsCleaned=True)
    require(spec(get,g)==before and not domains(get(GATEWAYS+"/"+QR_ID)) and private_access(get,fid),"Live gateway or access changed")
    require(version(get,fid,"manual-qr-v4")["id"]==manual["id"] and version(get,fid,"qr-redirect")["id"]==old["id"],"Serving tag changed")
    require(matches(get(bootstrap_path),fid,caller),"Original bootstrap changed")
    report_stage("trial_finished",bootstrapPaused=True)
    require(report.get("trial",{}).get("complete"),"Real consecutive minute deliveries not confirmed")
    require(report["trial"]["allReserveReady"],"Reserve readiness was not confirmed throughout the trial")
    print("Finite isolated trial verified; production automation, DNS, billing and real purchase acceptance remain separate",flush=True)
    return report
