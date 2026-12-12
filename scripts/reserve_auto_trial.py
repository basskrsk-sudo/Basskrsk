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
from reserve_auto_stage_guard import NAME,PURPOSE,matches,rule as bootstrap_rule
from reserve_live_activation import TRIGGERS,versions,owner,timer_diagnostics,TIMER,CRON
from reserve_rollout_preflight import FUNCTIONS,QR_ID,GATEWAYS,private_access,spec,version,domains
from reserve_integrated_deploy import wait,require,RUNTIME

PINNED="auto-qr-v1-874ea71e1304"
PINNED_DESC="Automatic QR candidate 874ea71e1304"
PAYLOAD="reserve-auto-minute-v1"
COUNT=6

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

def exact_trial(t,fid,caller,tag,cron,ident):
    # Compare exact finite schedule and all action/retry/DLQ security fields.
    import copy
    if t.get("id")!=ident or t.get("name")!=NAME or t.get("labels")!={"project":"hvostmarket","purpose":PURPOSE}:return False
    try:
        if six_slots(cron) is None or six_slots(t["rule"]["timer"]["cronExpression"])!=six_slots(cron):return False
        normalized=copy.deepcopy(t)
        normalized["name"]=TIMER
        normalized["labels"]={"project":"hvostmarket","purpose":"reserve-payment-maintenance"}
        normalized["rule"]["timer"]["cronExpression"]=CRON
        expected=trial_rule(fid,caller,tag,CRON)
        return all(v for k,v in timer_diagnostics(normalized,expected).items() if k!="active")
    except (KeyError,TypeError,AttributeError):return False

def summarize(samples,start):
    first=int(start.timestamp()//60)
    require(isinstance(samples,list) and len(samples)<=COUNT,"Invalid trial samples")
    require(all(isinstance(s,dict) and type(s.get("slot")) is int and first<=s["slot"]<first+COUNT
        and s.get("main") in ("healthy","down","uncertain") and type(s.get("reserveReady")) is bool
        and type(s.get("durationMs")) is int and 0<=s["durationMs"]<=60000 for s in samples),"Invalid trial sample")
    for s in samples:
        flags=s.get("readiness")
        require(isinstance(flags,dict) and set(flags)=={"form","catalog","maintenance"} and all(type(v) is bool for v in flags.values()) and all(flags.values())==s["reserveReady"],"Invalid trial readiness evidence")
    slots=[s["slot"] for s in samples]
    require(slots==sorted(set(slots)),"Duplicate or unordered trial samples")
    duration=[s["durationMs"] for s in samples]
    return {"samples":samples,"expected":COUNT,"complete":slots==list(range(first,first+COUNT)),
            "allReserveReady":len(samples)==COUNT and all(s["reserveReady"] for s in samples),
            "notReadyCounts":{k:sum(not s["readiness"][k] for s in samples) for k in ("form","catalog","maintenance")},
            "maxObservedHandlerMs":max(duration,default=0),
            "projectedHandlerGiBHours30dAtMean":round((sum(duration)/len(duration))*0.25*43200/3600000,3) if duration else None,
            "projectionExcludesColdStartAndOtherCharges":True}

def run(request,bundle,settings,report_path):
    require(settings.get("GITHUB_EVENT_NAME") in ("push","workflow_dispatch"),"Unexpected trial event")
    get,fid,g,caller,_,_,env,before,_,old,manual,ts,state,inv=inventory(request,settings)
    # Persist the real manual readiness components even if a later guard fails.
    write_report(report_path,{"stage":"read_only_preflight","before":inv,"liveRoutingChanged":False,"dnsChanged":False,"paymentsCreated":0,"permanentMonitorEnabled":False})
    candidates=[t for t in ts if matches(t,fid,caller)]
    require(len(candidates)==1,"Exact paused bootstrap required")
    trigger=candidates[0];ident=trigger["id"];path=TRIGGERS+"/"+ident
    # Delivery and health can be diagnosed while reserve is unavailable.
    # This never permits production activation: all six observations must
    # still confirm reserve readiness for successful acceptance.
    if not state["reserveReady"]:
        print("Reserve preflight unready; isolated diagnostic trial only",flush=True)
    require(verify_candidate(get,fid,PINNED,PINNED_DESC,{**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":ident}).get("id"),"Existing private candidate unavailable")
    sha=settings.get("GITHUB_SHA","")
    require(bool(re.fullmatch(r"[a-f0-9]{40}",sha)),"Unexpected workflow SHA")
    tag="auto-qr-trial-"+sha[:12];description="Finite isolated QR trial "+sha[:12]
    rows=versions(get,fid)
    require(owner(rows,tag) is None and tag_capacity(rows,fid,tag)["freeForCandidate"],"Trial tag already exists or quota exhausted; no tags removed")
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Trial bundle missing or oversized")
    test_id=secrets.token_hex(16)
    start,cron=schedule(dt.datetime.now(dt.timezone.utc))
    end=start+dt.timedelta(minutes=COUNT)
    report={"stage":"preflight","trialTag":tag,"triggerId":ident,"testId":test_id,
        "startUtc":start.isoformat(),"endUtc":end.isoformat(),"cron":cron,"liveRoutingChanged":False,"dnsChanged":False,
        "paymentsCreated":0,"permanentMonitorEnabled":False,"before":inv}
    write_report(report_path,report)
    trial_env={k:env[k] for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")}
    trial_env.update({"RESERVE_AUTO_TRIGGER_ID":ident,"RESERVE_AUTO_TRIAL_ID":test_id,"RESERVE_AUTO_TRIAL_START":str(int(start.timestamp()*1000))})
    published=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler",
        "description":description,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,
        "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":trial_env,"logOptions":{"disabled":True},"tag":[tag]},label="Publish private isolated finite trial"))
    candidate=verify_candidate(get,fid,tag,description,trial_env)
    require(candidate["id"]==published.get("id") and private_access(get,fid),"Trial version identity not verified")
    def action(name):
        return object_body(invoke(request,fid,tag,{"action":name,"testId":test_id}))
    require(action("trial-status").get("samples")==[],"New test namespace not empty")
    require(invoke(request,fid,tag,{"httpMethod":"GET","path":"/q"}).get("statusCode")==503,"Trial HTTP guard failed")
    require(spec(get,g)==before and matches(get(path),fid,caller),"Gateway or paused bootstrap changed")
    old_rule=bootstrap_rule(fid,caller,trigger["rule"]["timer"]["cronExpression"])
    wanted=trial_rule(fid,caller,tag,cron)
    changed=False
    def report_stage(stage,**fields):
        report.update(stage=stage,**fields);write_report(report_path,report)
    try:
        require(dt.datetime.now(dt.timezone.utc)<start-dt.timedelta(seconds=45),"Publication missed start window; leave bootstrap unchanged")
        changed=True
        report_stage("retarget_requested",candidateVersion=candidate["id"])
        wait(get,request(path,{"updateMask":"rule","rule":wanted},label="Set exact six-slot trial",method="PATCH"))
        current=get(path)
        report_stage("retarget_readback",trialRuleMatches=exact_trial(current,fid,caller,tag,cron,ident),bootstrapMatches=matches(current,fid,caller,False),triggerStatus=current.get("status") if current.get("status") in ("PAUSED","ACTIVE","CREATING") else "unknown")
        require(exact_trial(current,fid,caller,tag,cron,ident) and current.get("status") in ("PAUSED","ACTIVE"),"Trial rule readback failed")
        if current["status"]=="PAUSED":
            wait(get,request(path+":resume",{},label="Resume finite isolated trial"))
        current=get(path)
        require(exact_trial(current,fid,caller,tag,cron,ident) and current.get("status")=="ACTIVE","Trial activation not confirmed")
        report_stage("finite_trial_active",candidateVersion=candidate["id"])
        deadline=end+dt.timedelta(seconds=90)
        while dt.datetime.now(dt.timezone.utc)<deadline:
            time.sleep(min(20,max(1,(deadline-dt.datetime.now(dt.timezone.utc)).total_seconds())))
            current=get(path)
            require(exact_trial(current,fid,caller,tag,cron,ident) and current.get("status")=="ACTIVE","Trial timer changed unexpectedly")
            result=summarize(action("trial-status").get("samples"),start)
            report_stage("collecting",trial=result)
            if result["complete"]:break
        result=summarize(action("trial-status").get("samples"),start)
        report_stage("observed",trial=result)
    except (Exception,SystemExit) as exc:
        msg=str(exc)
        reason=msg if isinstance(exc,SystemExit) and re.fullmatch(r"[A-Za-z0-9;: .,_-]{1,160}",msg) else type(exc).__name__
        report_stage("trial_error_before_restore",trialError=reason)
        raise
    finally:
        if changed:
            current=get(path)
            report_stage("restore_readback",trialRuleMatches=exact_trial(current,fid,caller,tag,cron,ident),bootstrapMatches=matches(current,fid,caller,False),triggerStatus=current.get("status") if current.get("status") in ("PAUSED","ACTIVE","CREATING") else "unknown")
            if exact_trial(current,fid,caller,tag,cron,ident):
                if current.get("status")=="ACTIVE":
                    wait(get,request(path+":pause",{},label="Pause exact finite trial"))
                current=get(path)
                require(exact_trial(current,fid,caller,tag,cron,ident) and current.get("status")=="PAUSED","Trial pause not confirmed; finite calendar still limits calls")
                wait(get,request(path,{"updateMask":"rule","rule":old_rule},label="Restore original paused bootstrap",method="PATCH"))
                current=get(path)
                # Some providers may activate on update: only the old finite,
                # read-only bootstrap is targeted; pause it if necessary.
                if matches(current,fid,caller,False) and current.get("status")=="ACTIVE":
                    wait(get,request(path+":pause",{},label="Restore bootstrap paused state"))
            require(matches(get(path),fid,caller),"Original paused bootstrap not confirmed; manual inspection required")
            report_stage("bootstrap_restored",bootstrapPaused=True)
    require(spec(get,g)==before and not domains(get(GATEWAYS+"/"+QR_ID)) and private_access(get,fid),"Live gateway or access changed")
    require(version(get,fid,"manual-qr-v4")["id"]==manual["id"] and version(get,fid,"qr-redirect")["id"]==old["id"],"Serving tag changed")
    # Leave only bounded isolated rows until the entire delivery and execution
    # window ends, then clean only the exact random test namespace.
    cleanup_at=end+dt.timedelta(minutes=3)
    while dt.datetime.now(dt.timezone.utc)<cleanup_at:
        time.sleep(min(20,max(1,(cleanup_at-dt.datetime.now(dt.timezone.utc)).total_seconds())))
    require(matches(get(path),fid,caller),"Bootstrap changed before cleanup")
    require(action("trial-cleanup").get("cleaned") is True,"Isolated cleanup not confirmed")
    report_stage("trial_finished",testRowsCleaned=True)
    require(report.get("trial",{}).get("complete"),"Real consecutive minute deliveries not confirmed")
    require(report["trial"]["allReserveReady"],"Reserve readiness was not confirmed throughout the trial")
    print("Finite isolated trial verified; production automation, DNS, billing and real purchase acceptance remain separate",flush=True)
    return report
