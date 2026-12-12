"""Stage exactly one private live QR version and one finite paused timer.

Never enable a recurring schedule, change gateway/DNS/mode/IAM, or create
a payment. The new timer initially points to a new alias on the already
pinned read-only incident version. Its distinct staging payload is rejected
by the live handler even if the runner is interrupted. A later operation
must independently authorize billing and activation.
"""
import base64
import copy
import datetime as dt
import json
import re
import time
from urllib.parse import urlencode

from reserve_auto_prepare import (digest,exact_manual,invoke,object_body,proposal,
    tag_capacity,write_report,FUNCTION_NAME,PRODUCT)
from reserve_auto_recovery import FID,TRIGGER_ID,OLD_SPEC,MANUAL_VERSION,INCIDENT_VERSION
from reserve_auto_stage_guard import NAME as BOOTSTRAP_NAME,matches as bootstrap_matches,single_date,finite_single_cron
from reserve_integrated_deploy import require,wait,RUNTIME
from reserve_live_activation import TRIGGERS,versions,owner,timers,TIMER,CRON,timer_diagnostics
from reserve_manual_deploy import integration,environment,MAIN,HOOK,safe_status
from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,QR_HOST,cloud_list,by_name,private_access,spec,domains,version,valid_id

LIVE_TAG="auto-qr-live-v1"
STAGE_NAME="hvostmarket-reserve-qr-live-minute-v1"
STAGE_PURPOSE="reserve-auto-router-live-v1"
STAGE_PAYLOAD="reserve-auto-minute-stage-v1"
LIVE_PAYLOAD="reserve-auto-minute-v1"
TRIAL_TAG="auto-qr-trial-be0e68c0ad00"
TRIAL_VERSION="d4ei9ejgo8cogd9vfcpp"
DESC_PREFIX="Prepared automatic QR live v1 "
MEMORY="268435456"

def staged_rule(fid,caller,cron):
    require(all(valid_id(x) for x in (fid,caller)) and single_date(cron),"Invalid bounded stage rule")
    return {"timer":{"cronExpression":cron,"payload":STAGE_PAYLOAD,
      "invokeFunction":{"functionId":fid,"functionTag":LIVE_TAG,"serviceAccountId":caller}}}

def staged_matches(t,fid,caller,ident=None,paused=True):
    try:
        if not isinstance(t,dict) or not valid_id(t.get("id")) or (ident is not None and t["id"]!=ident):return False
        if t.get("name")!=STAGE_NAME or t.get("folderId")!=FOLDER or t.get("labels")!={"project":"hvostmarket","purpose":STAGE_PURPOSE}:return False
        if t.get("status") not in (("PAUSED",) if paused else ("PAUSED","ACTIVE","CREATING")):return False
        cron=t["rule"]["timer"]["cronExpression"]
        if not single_date(cron):return False
        wanted=staged_rule(fid,caller,cron)
        normalized=copy.deepcopy(t)
        normalized["name"]=TIMER
        normalized["labels"]={"project":"hvostmarket","purpose":"reserve-payment-maintenance"}
        normalized["rule"]["timer"]["cronExpression"]=CRON
        wanted["timer"]["cronExpression"]=CRON
        return all(v for k,v in timer_diagnostics(normalized,wanted).items() if k!="active")
    except (Exception,SystemExit):return False

def references(rows,caller,allow_stage_active=False):
    refs=[t for t in rows if t.get("name") in (BOOTSTRAP_NAME,STAGE_NAME) or FID in json.dumps(t)]
    old=[t for t in refs if t.get("name")==BOOTSTRAP_NAME]
    new=[t for t in refs if t.get("name")==STAGE_NAME]
    require(len(old)==1 and old[0].get("id")==TRIGGER_ID and bootstrap_matches(old[0],FID,caller),"Original paused bootstrap differs")
    require(len(new)<=1 and len(refs)==len(old)+len(new),"Unknown or duplicate QR trigger")
    if new:require(staged_matches(new[0],FID,caller,paused=not allow_stage_active),"New QR timer is not an exact bounded stage")
    return old[0],new[0] if new else None

def exact_live(v,trigger,env=None):
    if not isinstance(v,dict) or not valid_id(trigger):return False
    e=v.get("environment")
    return (v.get("functionId")==FID and valid_id(v.get("id")) and v.get("status")=="ACTIVE"
      and isinstance(v.get("description"),str) and re.fullmatch(re.escape(DESC_PREFIX)+r"[a-f0-9]{40}",v["description"]) is not None
      and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and v.get("serviceAccountId")==RUNTIME
      and str(v.get("resources",{}).get("memory"))==MEMORY and v.get("executionTimeout") in ("60s","60.000s")
      and not v.get("secrets") and not v.get("storageMounts") and not v.get("mounts") and not v.get("connectivity")
      and isinstance(e,dict) and e.get("RESERVE_AUTO_ROUTER")=="1" and e.get("RESERVE_AUTO_TRIGGER_ID")==trigger
      and e.get("RESERVE_MANUAL_ROUTER")=="1" and e.get("EMERGENCY_ENABLED")=="0" and e.get("EMERGENCY_EXPECT_TEST")=="1"
      and (env is None or e==env))

def check_pins(get):
    require(private_access(get,FID),"QR function privacy unconfirmed")
    require(version(get,FID,"qr-redirect")["id"]==INCIDENT_VERSION and version(get,FID,"manual-qr-v4")["id"]==MANUAL_VERSION and version(get,FID,TRIAL_TAG)["id"]==TRIAL_VERSION,"Existing pinned versions changed")

def inventory(get):
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),FUNCTION_NAME)
    require(f and f.get("id")==FID and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-qr-router","Unexpected QR function")
    g=get(GATEWAYS+"/"+QR_ID)
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST and not domains(g) and not g.get("attachedDomains"),"Unexpected QR gateway")
    before=spec(get,g);caller=integration(before,FID)
    require(digest(before)==OLD_SPEC,"Working gateway specification differs")
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(FID not in json.dumps(spec(get,other)),"Other gateway references QR function")
    check_pins(get)
    rows=versions(get,FID);cap=tag_capacity(rows,FID,LIVE_TAG)
    old,new=references(timers(get),caller,allow_stage_active=True)
    require(bootstrap_matches(get(TRIGGERS+"/"+TRIGGER_ID),FID,caller),"Bootstrap readback differs")
    if new:
        new=get(TRIGGERS+"/"+new["id"])
        require(staged_matches(new,FID,caller,new["id"],paused=False),"Staged timer readback differs")
    current=owner(rows,LIVE_TAG)
    require(new is None or current is not None,"Staged timer has no pinned alias")
    if current is not None and current!=INCIDENT_VERSION:
        require(new is not None and new.get("status")=="PAUSED" and exact_live(version(get,FID,LIVE_TAG),new["id"]),"Existing live tag is not the verified stopped candidate")
    require(cap["freeForCandidate"],"No spare tag; no existing tags removed")
    return g,before,caller,rows,cap,new,current

def pause_stage(request,get,t,caller):
    ident=t.get("id")
    require(staged_matches(t,FID,caller,ident,paused=False),"Unknown stage timer")
    path=TRIGGERS+"/"+ident
    deadline=time.monotonic()+300
    while True:
        t=get(path)
        require(staged_matches(t,FID,caller,ident,paused=False),"Stage timer changed; do not modify")
        if t["status"]=="PAUSED":return t
        if t["status"]=="ACTIVE":
            wait(get,request(path+":pause",{},label="Pause exact finite stage timer"))
            break
        require(time.monotonic()<deadline,"Stage timer creation not confirmed")
        time.sleep(2)
    while True:
        t=get(path)
        require(staged_matches(t,FID,caller,ident,paused=False),"Stage timer changed after pause")
        if t["status"]=="PAUSED":return t
        require(time.monotonic()<deadline,"Pause not confirmed; finite non-live payload remains")
        time.sleep(2)

def publish_request(bundle,env,sha):
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000 and re.fullmatch(r"[a-f0-9]{40}",sha or ""),"Invalid stage bundle or source SHA")
    # Do NOT assign a new tag here. The existing stable alias will be moved
    # only after the new private version and exact stopped trigger are verified.
    return {"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler",
      "description":DESC_PREFIX+sha,"resources":{"memory":MEMORY},"executionTimeout":"60s",
      "serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),
      "environment":env,"logOptions":{"disabled":True}}

def stage(request,bundle,settings,report_path):
    action=settings.get("AUTO_QR_ACTION","inspect")
    require(action in ("inspect","stage") and settings.get("GITHUB_EVENT_NAME") in ("push","workflow_dispatch"),"Unexpected QR stage operation")
    get=lambda url:request(url,label="Read-only staged QR inspection")
    report={"readOnly":action=="inspect","stage":"inventory","liveRoutingChanged":False,"dnsChanged":False,
        "permanentMonitorEnabled":False,"paymentsCreated":0,"billingVerified":False,"activationAuthorized":False}
    def save(name,**fields):
        report.update(stage=name,**fields);write_report(report_path,report)
    save("inventory")
    g,before,caller,rows,cap,t,current=inventory(get)
    proposed=proposal(before,FID,LIVE_TAG)
    save("preflight",tagCapacity=cap,bootstrapPaused=True,stagedTimerPresent=t is not None,
      stagedTimerPaused=t is not None and t["status"]=="PAUSED",
      candidateTagged=current is not None and current!=INCIDENT_VERSION,
      beforeSpecSha256=digest(before),candidateSpecSha256=digest(proposed))
    if action=="inspect":return report
    env=environment(get,settings)
    require(exact_manual(get,FID,env)["id"]==MANUAL_VERSION,"Manual configuration changed")
    # Re-check all exact resources before every irreversible mutation.
    def guard(expect_tag,expect_trigger=None):
        require(spec(get,g)==before and not domains(get(GATEWAYS+"/"+QR_ID)),"Gateway changed; no further writes")
        check_pins(get)
        old,new=references(timers(get),caller,allow_stage_active=True)
        require(owner(versions(get,FID),LIVE_TAG)==expect_tag,"Live alias changed concurrently")
        require((new is None and expect_trigger is None) or (new is not None and new["id"]==expect_trigger),"Stage trigger inventory changed")
        if new:require(staged_matches(get(TRIGGERS+"/"+expect_trigger),FID,caller,expect_trigger),"Stage timer is not paused")
    if current is None:
        require(t is None and owner(rows,"$latest")==TRIAL_VERSION and cap["total"]==9,"Unexpected initial version inventory")
        guard(None)
        wait(get,request(FUNCTIONS+"/versions/"+INCIDENT_VERSION+":setTag",{"tag":LIVE_TAG},label="Pin new staging alias to read-only incident version"))
        require(owner(versions(get,FID),LIVE_TAG)==INCIDENT_VERSION and version(get,FID,LIVE_TAG)["id"]==INCIDENT_VERSION,"Staging alias not confirmed")
        current=INCIDENT_VERSION
        save("safe_alias_pinned")
    if t is None:
        guard(INCIDENT_VERSION)
        wanted=staged_rule(FID,caller,finite_single_cron(dt.datetime.now(dt.timezone.utc)))
        created=wait(get,request(TRIGGERS,{"folderId":FOLDER,"name":STAGE_NAME,
          "description":"Inactive automatic QR stage; one calendar date, non-live payload",
          "labels":{"project":"hvostmarket","purpose":STAGE_PURPOSE},"rule":wanted},label="Create one finite stage timer"))
        require(valid_id(created.get("id")),"Stage identity not returned; inspect by name")
        t=get(TRIGGERS+"/"+created["id"])
        require(t.get("id")==created["id"] and staged_matches(t,FID,caller,created["id"],paused=False),"Created stage timer differs")
        save("finite_timer_created",triggerId=t["id"])
    if t["status"]!="PAUSED":
        require(current==INCIDENT_VERSION,"Only the read-only staging alias may be paused here")
        t=pause_stage(request,get,t,caller)
    ident=t["id"];guard(current,ident)
    wanted_env={**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":ident}
    save("stage_timer_paused",triggerId=ident,stagedTimerPaused=True)
    if current==INCIDENT_VERSION:
        # Resume a previously published, still-unreferenced $latest candidate
        # only when its exact configuration matches. Never generate extra tags
        # or additional versions following an ambiguous partial operation.
        latest=version(get,FID,"$latest")
        if latest["id"]==TRIAL_VERSION:
            sha=settings.get("GITHUB_SHA","")
            payload=publish_request(bundle,wanted_env,sha)
            guard(INCIDENT_VERSION,ident)
            published=wait(get,request(FUNCTIONS+"/versions",payload,label="Publish private unreferenced live candidate"))
            require(valid_id(published.get("id")),"Published candidate ID unavailable")
            latest=version(get,FID,"$latest")
            require(latest["id"]==published["id"],"New version readback differs")
        require(exact_live(latest,ident,wanted_env),"Unreferenced live version not exactly verified")
        candidate_id=latest["id"]
        save("private_version_verified",candidateVersion=candidate_id)
        guard(INCIDENT_VERSION,ident)
        wait(get,request(FUNCTIONS+"/versions/"+candidate_id+":setTag",{"tag":LIVE_TAG},label="Assign new stable alias to verified private candidate"))
        require(owner(versions(get,FID),LIVE_TAG)==candidate_id,"Stable alias assignment not confirmed")
        current=candidate_id
    candidate=version(get,FID,LIVE_TAG)
    require(candidate["id"]==current and exact_live(candidate,ident,wanted_env),"Stable private candidate not verified")
    guard(current,ident)
    # Only read-only invocations. No synthetic timer event (which could write
    # a real sample), no MAX delivery, no payment. One existing manual health
    # check and one private QR GET, without extra retries.
    state=safe_status(object_body(invoke(request,FID,"manual-qr-v4",{"action":"reserve-manual-status"})))
    require(state["mode"]=="force_main" and state["target"]=="main" and state["mainHealthy"] and state["reserveReady"],"Main or reserve not ready; leave timer paused")
    status=object_body(invoke(request,FID,LIVE_TAG,{"action":"reserve-auto-status"})).get("status",{})
    require(status.get("mode")=="force_main" and status.get("revision")==state["revision"] and status.get("target")=="main","Private candidate mode differs")
    qr=invoke(request,FID,LIVE_TAG,{"httpMethod":"GET","path":PRODUCT,"queryStringParameters":{}})
    require(qr.get("statusCode")==302 and qr.get("headers",{}).get("Location")==MAIN+"/p/TEST/item","Private QR redirect failed")
    unsigned=invoke(request,FID,LIVE_TAG,{"httpMethod":"POST","path":HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(unsigned.get("statusCode")==401,"Unsigned MAX request not rejected")
    guard(current,ident)
    save("private_live_candidate_ready",candidateVersion=current,triggerId=ident,stagedTimerPaused=True,
        candidatePublic=False,privateAcceptance=True,tagCapacity=tag_capacity(versions(get,FID),FID,LIVE_TAG))
    return report
