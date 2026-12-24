"""Guarded release on the existing warm v6 alias. No new function or schedule.

One optional permanent rollback pin (only with capacity); otherwise reuse a
pre-existing non-live named pin. Notice release may reassign only the exact old
help rollback pin after separate explicit approval and inventory checks.
No payment, owner mode, gateway, timer, DNS, IAM or MAX subscription changes.
"""
import datetime as dt
import json
import re
import time
from urllib.request import Request,build_opener
from urllib.error import HTTPError

import reserve_auto_release as r
from reserve_auto_stage import publish_request
from reserve_auto_prepare import tag_capacity,exact_manual,invoke,object_body,verify_candidate
from reserve_auto_recovery import FAILED_TAG,FAILED_DESC,FAILED_TEST,FAILED_START,TRIGGER_ID
from reserve_active_manual import current,read_max,public_verify
from reserve_live_activation import versions,owner
from reserve_manual_deploy import NoRedirect,environment
from reserve_rollout_preflight import version,valid_id,FUNCTIONS,QR_HOST

ROLLBACK_TAG="max-help-v6-rollback"
NOTICE_PIN="max-notice-v6-rollback"
# Exact versions from failed release 106 and read-only recovery inspection 107.
# This recovery action never builds, publishes or reassigns a rollback pin.
RESUME_PREVIOUS="d4ekb0fj98ev42b8nrn0"
RESUME_PREVIOUS_SOURCE="ccafcd8eadb0b059bee053698f7295cb7cfdaa59"
RESUME_CANDIDATE="d4eq6n70sskm8tem6rr1"
RESUME_SOURCE="81f5dd15b0144cf0c69abfcb755fec06fed5d792"
SETTLE_DELAYS=(8,15,20,20)
PRIMARY="https://"+"хвостмаркет.рф".encode("idna").decode("ascii")+"/api/max/webhook"


def primary_guard(settings,opener_factory=lambda:build_opener(NoRedirect)):
    secret=settings.get("RESERVE_MAIN_MAX_WEBHOOK_SECRET","")
    r.require(re.fullmatch(r"[A-Za-z0-9_-]{5,256}",secret or ""),"Primary recovery secret unavailable")
    try:
        req=Request(PRIMARY,data=b'{"update_type":"reserve_customer_help_preflight_noop"}',
                    headers={"X-Max-Bot-Api-Secret":secret,"Content-Type":"application/json"},method="POST")
        with opener_factory().open(req,timeout=10) as response:
            raw=response.read(2049)
            ok=response.status==200 and len(raw)<=2048 and json.loads(raw)=={"ok":True,"reserveCustomerHelpIsolated":True}
    except Exception:ok=False
    r.require(ok,"New Amvera MAX isolation guard not confirmed; no cloud writes")


def max_guard(request):
    s=read_max(request)
    r.require(s.get("identityVerified") is True and s.get("available") is True and
        s.get("count")==2 and s.get("otherCount")==0 and s.get("primaryKind")=="current_domain" and
        all(s.get(k) is True for k in ("primaryEvents","manualPresent","manualEvents")),"Exact parallel MAX subscriptions not confirmed")


def pins(rows):
    tag_capacity(rows,r.FID,ROLLBACK_TAG)
    return {tag:v["id"] for v in rows for tag in v.get("tags",[]) if tag not in ("$latest",r.LIVE_TAG)}


def rollback_pin(rows,old):
    p=pins(rows)
    existing=sorted(k for k,v in p.items() if v==old)
    if existing:return existing[0],False
    r.require(ROLLBACK_TAG not in p,"Rollback pin already belongs to another version")
    r.require(tag_capacity(rows,r.FID,ROLLBACK_TAG)["freeForCandidate"],"No free rollback tag capacity; leave live router unchanged")
    return ROLLBACK_TAG,True


def notice_pin(get,rows,old,env):
    p=pins(rows);ident=old["id"]
    existing=sorted(k for k,v in p.items() if v==ident)
    if existing:return existing[0],False,None
    if NOTICE_PIN not in p and tag_capacity(rows,r.FID,NOTICE_PIN)["freeForCandidate"]:
        return NOTICE_PIN,True,None
    previous=r.help_predecessor(old)
    r.require(previous and p.get(ROLLBACK_TAG)==previous and
        [k for k,v in p.items() if v==previous]==[ROLLBACK_TAG],
        "No free notice rollback tag; existing pins preserved")
    target=version(get,r.FID,ROLLBACK_TAG)
    r.require(target["id"]==previous and target.get("tags")==[ROLLBACK_TAG] and
        r.warm_source(target,env) and not r.help_predecessor(target) and not r.notice_predecessor(target),
        "Old help rollback version differs")
    policy=get(FUNCTIONS+"/functions/"+r.FID+"/scalingPolicies?pageSize=100")
    values=policy.get("scalingPolicies",[]) if isinstance(policy,dict) else None
    r.require(isinstance(policy,dict) and set(policy)<={"scalingPolicies","nextPageToken"} and
        not policy.get("nextPageToken") and isinstance(values,list) and len(values)<=100 and
        all(isinstance(p,dict) and p.get("functionId")==r.FID and isinstance(p.get("tag"),str) and
            p["tag"]!=ROLLBACK_TAG for p in values),"Old rollback scaling policy not excluded")
    return ROLLBACK_TAG,True,previous


def retired_trial(request,get,env,rows,old_id,now=None):
    """Only the exact historical failed finite trial; never any live pin.
    Caller must independently verify the exact active gateway/timer inventory.
    This check is read-only and refuses a nonempty isolated namespace.
    """
    now=now or dt.datetime.now(dt.timezone.utc)
    r.require(now>=FAILED_START+dt.timedelta(days=1),"Failed trial retirement window not reached")
    ident=owner(rows,FAILED_TAG)
    r.require(valid_id(ident) and ident!=old_id,"Known failed trial tag not available")
    r.require(next(v for v in rows if v["id"]==ident).get("tags")==[FAILED_TAG],"Failed trial has other version tags")
    expected={k:env[k] for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET")}
    expected.update(RESERVE_AUTO_TRIGGER_ID=TRIGGER_ID,RESERVE_AUTO_TRIAL_ID=FAILED_TEST,
                    RESERVE_AUTO_TRIAL_START=str(int(FAILED_START.timestamp()*1000)))
    trial=verify_candidate(get,r.FID,FAILED_TAG,FAILED_DESC,expected)
    r.require(trial["id"]==ident and trial.get("tags")==[FAILED_TAG],"Failed trial identity or tags changed")
    policy=get(FUNCTIONS+"/functions/"+r.FID+"/scalingPolicies?pageSize=100")
    r.require(isinstance(policy,dict) and set(policy)<={"scalingPolicies","nextPageToken"},"Unexpected scaling policy response")
    values=policy.get("scalingPolicies",[])
    r.require(isinstance(values,list) and len(values)<=100 and not policy.get("nextPageToken") and
        all(isinstance(p,dict) and p.get("functionId")==r.FID and isinstance(p.get("tag"),str) and p["tag"]!=FAILED_TAG for p in values),"Failed trial scaling policy not excluded")
    body=object_body(invoke(request,r.FID,FAILED_TAG,{"action":"trial-status","testId":FAILED_TEST}))
    r.require(body.get("samples")==[],"Failed trial namespace not empty; no retirement")
    return ident


def retirement_inspection(request,get,settings,old):
    # Inspection is best-effort: do not make serving QR status depend on a
    # historical test function or its permissions. Never print environment.
    try:
        rows=versions(get,r.FID)
        cap=tag_capacity(rows,r.FID,ROLLBACK_TAG)
        from reserve_release_plan import capacity
        result={**capacity(rows,old["id"],cap["limitAssumed"]),
                "tagCount":cap["total"],"conservativeLimit":cap["limitAssumed"],
                "rollbackTagAvailable":any(v==old["id"] for v in pins(rows).values()) or cap["freeForCandidate"],
                "failedTrialEligible":False}
        if not result["rollbackTagAvailable"] and ROLLBACK_TAG not in pins(rows) and owner(rows,FAILED_TAG):
            state=current(get)
            r.require(state[-1]["id"]==old["id"],"Serving version changed")
            env=environment(get,settings);exact_manual(get,r.FID,env)
            r.require(r.warm_source(old,env),"Current live configuration differs")
            ident=retired_trial(request,get,env,rows,old["id"])
            r.require(current(get)[-1]["id"]==old["id"] and pins(versions(get,r.FID))==pins(rows),"Cloud inventory changed")
            result.update(failedTrialEligible=True,retirementTag=FAILED_TAG,retirementVersion=ident)
        return result
    except (Exception,SystemExit):
        return {"available":False,"failedTrialEligible":False,"reason":"retirement_not_verified"}


def healthy(s):
    return (s.get("mode")=="auto" and s.get("target")=="main" and
            s.get("telemetryFresh") is True and s.get("sampleProfile")==r.WARM_PROFILE and
            s.get("sampleMain")=="healthy" and s.get("sampleReserveReady") is True and
            s.get("mainHealthy") is True and s.get("reserveReady") is True)


def same_runtime(s,baseline):
    return s.get("mode")==baseline["mode"] and s.get("revision")==baseline["revision"]


def settled_status(request,guard,wanted,expected_source,stale_source,baseline,check_health=True,consecutive=2):
    """Bounded reads after alias movement; tolerate only the exact old source
    or existing allowlisted transient status errors. No writes or health probes.
    """
    r.require(consecutive in (1,2) and expected_source!=stale_source,"Invalid convergence expectation")
    streak=0
    for attempt in range(len(SETTLE_DELAYS)+1):
        guard(wanted,False,False)
        try:
            s=r.read_status(request)
        except r.TransientPrivateStatus as error:
            streak=0
            print("MAX alias convergence: transient "+error.reason,flush=True)
        else:
            r.require(same_runtime(s,baseline),"Owner revision changed during alias convergence")
            r.require(s.get("sourceSha") in (expected_source,stale_source),"Unexpected source during alias convergence")
            if check_health:r.require(healthy(s),"Health changed during alias convergence")
            if s.get("sourceSha")==expected_source:
                streak+=1
                if streak>=consecutive:
                    guard(wanted,False,False)
                    return s
            else:
                streak=0
                print("MAX alias convergence: exact previous runtime still responding",flush=True)
        if attempt<len(SETTLE_DELAYS):time.sleep(SETTLE_DELAYS[attempt])
    raise SystemExit("Expected MAX runtime not confirmed after bounded convergence reads")


def cloud_noop(secret,opener_factory=lambda:build_opener(NoRedirect)):
    try:
        req=Request("https://"+QR_HOST+r.HOOK,data=b'{"update_type":"reserve_customer_help_cloud_preflight_noop"}',
                    headers={"X-Max-Bot-Api-Secret":secret,"Content-Type":"application/json"},method="POST")
        with opener_factory().open(req,timeout=12) as res:
            raw=res.read(2049)
            return res.status==200 and len(raw)<=2048 and json.loads(raw)=={"ok":True,"customerHelpEnabled":True}
    except Exception:return False


def operate(request,get,settings,bundle,action,save,report):
    r.require(action in r.HELP_ACTIONS+r.NOTICE_ACTIONS and settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Manual MAX operation required")
    confirmation=settings.get("AUTO_QR_CONFIRM")
    notice=action in r.NOTICE_ACTIONS
    resume=action=="notice-resume"
    if notice:
        r.require(confirmation==r.NOTICE_RESUME_CONFIRM if resume else
            (action=="notice-preflight" or confirmation==r.NOTICE_CONFIRM or
            action=="notice-enable" and confirmation==r.NOTICE_ROTATE_CONFIRM),"Explicit notice review required")
        action="help-enable" if resume else "help-"+action.split("-",1)[1]
        original_save=save
        def save(stage,**fields):
            if "customerHelpEnabled" in fields:fields["routeNoticesEnabled"]=fields["customerHelpEnabled"]
            fields["customerHelpEnabled"]=True
            if "realCustomerDeliveryVerified" in fields:fields["realNoticeDeliveryVerified"]=fields.pop("realCustomerDeliveryVerified")
            original_save(stage.replace("help_","notice_",1),**fields)
    else:
        r.require(action=="help-preflight" or confirmation==r.HELP_CONFIRM or
            action=="help-enable" and confirmation==r.HELP_RETIRE_CONFIRM,"Explicit review required")
    predecessor=r.notice_predecessor if notice else r.help_predecessor
    state=current(get);g,spec,caller,t,binding,old=state
    old_id=old["id"];fixed= (spec,caller,t["id"],t["rule"],binding)
    env=environment(get,settings);exact_manual(get,r.FID,env)
    source=r.warm_source(old,env)
    r.require(source,"Current live configuration differs")
    r.require((r.help_predecessor(old) or r.notice_predecessor(old)) if notice else not r.notice_predecessor(old),
        "Notice release requires existing help; roll back notices before rolling back help")
    if resume:
        r.require((old_id,source) in ((RESUME_PREVIOUS,RESUME_PREVIOUS_SOURCE),(RESUME_CANDIDATE,RESUME_SOURCE)),
            "Recovery 106 live version differs; no cloud writes")
    baseline=r.consistent_status(request,get,old_id)
    rows=versions(get,r.FID);original_pins=pins(rows)
    latest=version(get,r.FID,"$latest")
    enabled=predecessor(old) is not None
    save("help_inventory",readOnly=action=="help-preflight",customerHelpEnabled=enabled,
         previousVersion=old_id,mode=baseline["mode"],revision=baseline["revision"],
         newCloudVersionsCreated=0,newCustomTagsCreated=0,modeChanged=False,realMessages=0,
         paymentsCreated=0,gatewaysChanged=False,triggersChanged=False,subscriptionsChanged=False)
    expected_pins=dict(original_pins)

    def guard(wanted,check_health=True,read_runtime=True):
        _,s,c,timer,b,v=current(get)
        r.require((s,c,timer["id"],timer["rule"],b)==fixed and v["id"]==wanted,"Live gateway, timer or alias changed")
        r.require(pins(versions(get,r.FID))==expected_pins,"Named version pins changed")
        r.require(r.warm_source(v,env),"Live runtime configuration differs")
        if read_runtime:
            st=r.consistent_status(request,get,wanted)
            r.require(same_runtime(st,baseline),"Owner revision changed; no further writes")
            if check_health:r.require(healthy(st),"Healthy automatic main and ready reserve required")
        return v

    if action=="help-rollback":
        r.require(enabled,"No active customer help release to roll back")
        previous=predecessor(old)
        names=[k for k,v in original_pins.items() if v==previous]
        r.require(names,"Previous version pin missing")
        target=version(get,r.FID,names[0])
        r.require(target["id"]==previous and r.warm_source(target,env) and not r.notice_predecessor(target)
            and bool(r.help_predecessor(target))==notice,"Previous version differs")
        # No requirement for healthy checkout during rollback. Readback of
        # exact configuration and owner revision is still mandatory.
        guard(old_id,False)
        save("help_rollback_requested",aliasMoveOutcome="unconfirmed",rollbackVersion=previous)
        r.wait(get,request(FUNCTIONS+"/versions/"+previous+":setTag",{"tag":r.LIVE_TAG},label="Restore exact previous QR version"))
        guard(previous,False)
        if notice:r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Restored customer help not confirmed")
        save("help_rolled_back",aliasMoveOutcome="confirmed",customerHelpEnabled=False)
        return report

    r.require(healthy(baseline),"Healthy automatic main and ready reserve required")
    primary_guard(settings);max_guard(request)
    public_verify("main",binding)
    def notice_status(tag,source):
        b=object_body(invoke(request,r.FID,tag,{"action":"reserve-route-notice-status"}))
        r.require(b=={"ok":True,"routeNoticesEnabled":True,"customerHelpEnabled":True,"sourceSha":source},"Notice runtime not confirmed")
    if notice:r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Existing customer help not confirmed")
    if enabled:
        if resume:
            r.require(old_id==RESUME_CANDIDATE and predecessor(old)==RESUME_PREVIOUS and
                original_pins.get(ROLLBACK_TAG)==RESUME_PREVIOUS and
                version(get,r.FID,ROLLBACK_TAG)["id"]==RESUME_PREVIOUS,
                "Recovery 106 rollback pin differs; no cloud writes")
        guard(old_id)
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Live customer help no-op not confirmed")
        if notice:notice_status(r.LIVE_TAG,source)
        save("help_already_enabled",customerHelpEnabled=True,publicHelpVerified=True)
        return report
    retirement=None
    rotation=None
    try:
        if notice:pin,add_pin,rotation=notice_pin(get,rows,old,env)
        else:pin,add_pin=rollback_pin(rows,old_id)
    except SystemExit:
        if notice:raise
        # Never reclaim an arbitrary tag, a rollback pin or a serving version.
        # Full inventory without the exact old failed trial remains blocked.
        cap=tag_capacity(rows,r.FID,ROLLBACK_TAG)
        if cap["freeForCandidate"] or ROLLBACK_TAG in original_pins or FAILED_TAG not in original_pins:raise
        guard(old_id)
        retirement=retired_trial(request,get,env,rows,old_id)
        pin,add_pin=ROLLBACK_TAG,True
        save("help_retirement_candidate_verified",retirementTag=FAILED_TAG,retirementVersion=retirement,
             retirementApprovalRequired=True,retiredTestMayBeAutomaticallyDeleted=True)
        if action!="help-preflight":
            r.require(confirmation==r.HELP_RETIRE_CONFIRM,"Explicit old failed trial retirement confirmation required; no cloud writes")
    sha=RESUME_SOURCE if resume else settings.get("GITHUB_SHA","")
    r.require(re.fullmatch(r"[a-f0-9]{40}",sha or ""),"Invalid release source")
    expected={**r.warm_env(env,sha),"RESERVE_MAX_CUSTOMER_HELP":"1",**({"RESERVE_AUTO_ROUTE_NOTICES":"1"} if notice else {})}
    description=(r.WARM_NOTICE_DESC if notice else r.WARM_HELP_DESC)+sha+" "+old_id
    def candidate_matches(v):
        return r.warm_source(v,env)==sha and predecessor(v)==old_id and v.get("description")==description and v.get("environment")==expected and v.get("tags")==["$latest"]
    r.require(latest["id"]==old_id or candidate_matches(latest),"Unexpected latest version; inspect before publication")
    if resume:
        r.require(old_id==RESUME_PREVIOUS and latest["id"]==RESUME_CANDIDATE and candidate_matches(latest)
            and not add_pin and rotation is None and retirement is None and pin==ROLLBACK_TAG
            and version(get,r.FID,pin)["id"]==old_id,
            "Recovery 106 exact candidate or existing rollback pin missing; no cloud writes")
    guard(old_id)
    save("help_preflight_complete",primaryIsolationVerified=True,maxSubscriptionsVerified=True,
         publicMainVerified=True,rollbackPin=pin,rollbackPinNeedsCreation=add_pin,
         candidateAlreadyPublished=latest["id"]!=old_id,retirementRequired=retirement is not None,
         **({"resumeExistingVersionOnly":True,"candidateVersion":latest["id"],"candidateSource":sha} if resume else {}),
         **({"rollbackReplacementRequired":rotation is not None,"oldRollbackVersion":rotation,
             "oldRollbackMayBecomeObsolete":rotation is not None} if notice else {}))
    if action=="help-preflight":return report
    if rotation is not None:
        r.require(confirmation==r.NOTICE_ROTATE_CONFIRM,"Explicit old help rollback replacement required; no cloud writes")
    if retirement is not None:
        # Only an explicitly authorized release may remove this one known
        # expired test tag. No DELETE version request. It may become obsolete.
        guard(old_id)
        r.require(version(get,r.FID,"$latest")["id"]==latest["id"],"Latest changed before retirement")
        r.require(retired_trial(request,get,env,versions(get,r.FID),old_id)==retirement,"Failed trial changed")
        guard(old_id)
        save("help_retirement_requested",retirementOutcome="unconfirmed")
        r.wait(get,request(FUNCTIONS+"/versions/"+retirement+":removeTag",{"tag":FAILED_TAG},label="Retire only exact expired failed QR trial tag"))
        del expected_pins[FAILED_TAG]
        guard(old_id)
        r.require(tag_capacity(versions(get,r.FID),r.FID,ROLLBACK_TAG)["freeForCandidate"],"Capacity not confirmed after retirement")
        save("help_retirement_confirmed",retirementOutcome="confirmed",retiredTestTags=1)
    if add_pin:
        guard(old_id)
        if notice:
            r.require(version(get,r.FID,"$latest")["id"]==latest["id"],"Latest changed before rollback pin")
            r.require(notice_pin(get,versions(get,r.FID),old,env)==(pin,add_pin,rotation),"Notice rollback plan changed")
            guard(old_id)
        save("help_rollback_pin_requested",rollbackPinOutcome="unconfirmed")
        r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":pin},label="Preserve exact current QR version"))
        expected_pins[pin]=old_id
        guard(old_id)
        r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin readback differs")
        save("help_rollback_pin_verified",rollbackPinOutcome="confirmed",newCustomTagsCreated=int(rotation is None),
            **({"oldRollbackReplaced":rotation is not None} if notice else {}))
    if latest["id"]==old_id:
        r.require(not resume,"Recovery must never create a new version")
        guard(old_id)
        r.require(version(get,r.FID,"$latest")["id"]==old_id,"Latest changed before publication")
        payload=publish_request(bundle,expected,sha);payload["description"]=description
        save("help_publication_requested",publicationOutcome="unconfirmed")
        published=r.wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one unreferenced MAX help version"))
        latest=version(get,r.FID,"$latest")
        r.require(valid_id(published.get("id")) and published["id"]==latest["id"],"Publication not confirmed; inspect")
        save("help_version_published",publicationOutcome="confirmed",newCloudVersionsCreated=1,candidateVersion=latest["id"])
    r.require(candidate_matches(latest),"Unexpected candidate version")
    new_id=latest["id"]
    def private_checks():
        r.require(version(get,r.FID,"$latest")["id"]==new_id,"Candidate latest changed")
        b=object_body(invoke(request,r.FID,"$latest",{"action":"reserve-customer-help-status"}))
        r.require(b=={"ok":True,"customerHelpEnabled":True,"sourceSha":sha},"New helper runtime not confirmed")
        if notice:notice_status("$latest",sha)
        s=r.read_status_retry(request,"$latest")
        r.require(s.get("sourceSha")==sha and same_runtime(s,baseline) and healthy(s),"New runtime status differs")
        unsigned=invoke(request,r.FID,"$latest",{"httpMethod":"POST","path":r.HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
        r.require(unsigned.get("statusCode")==401,"Unsigned MAX event accepted")
    private_checks()
    guard(old_id);primary_guard(settings);max_guard(request);private_checks();guard(old_id)
    r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin missing")
    save("help_alias_move_requested",aliasMoveOutcome="unconfirmed",candidateVersion=new_id)
    # No blind retry on an ambiguous setTag outcome; inspect via a new run.
    r.wait(get,request(FUNCTIONS+"/versions/"+new_id+":setTag",{"tag":r.LIVE_TAG},label="Move existing live alias to verified MAX help version"))
    save("help_alias_move_acknowledged",aliasMoveOutcome="acknowledged")
    post_check="runtime_convergence"
    try:
        # For notices, tolerate only the exactly known previous runtime
        # until the same-profile alias has converged. Do not replay writes.
        if notice:
            settled_status(request,guard,new_id,sha,source,baseline)
        else:
            for attempt in range(3):
                guard(new_id,True,False)
                b=object_body(invoke(request,r.FID,r.LIVE_TAG,{"action":"reserve-auto-status"}))
                if b.get("status",{}).get("sourceSha")==sha:break
                if attempt==2:raise SystemExit("Serving runtime source not confirmed")
                time.sleep(8)
            guard(new_id)
        post_check="public_help_noop"
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Live helper no-op not confirmed")
        post_check="private_notice_status"
        if notice:notice_status(r.LIVE_TAG,sha)
        post_check="public_qr_routes"
        public_verify("main",binding)
        post_check="max_subscription_inventory"
        max_guard(request)
        post_check="final_runtime"
        if notice:settled_status(request,guard,new_id,sha,source,baseline,consecutive=1)
        else:guard(new_id)
    except (Exception,SystemExit):
        # A fixed check label is safe to log; never log raw exceptions.
        save("help_post_check_failed",failedCheck=post_check)
        recovery_check="rollback_inventory"
        try:
            guard(new_id,False,False)
            st=r.read_status_retry(request)
            r.require(same_runtime(st,baseline),"Owner mode changed during release")
            if notice:r.require(st.get("sourceSha") in (sha,source),"Unknown runtime before rollback")
            r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin changed")
            save("help_recovery_requested",aliasMoveOutcome="rollback_unconfirmed")
            recovery_check="rollback_alias_write"
            r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":r.LIVE_TAG},label="Restore previous QR version after failed verification"))
            recovery_check="rollback_runtime_convergence"
            if notice:settled_status(request,guard,old_id,source,sha,baseline,check_health=False)
            else:guard(old_id,False)
            recovery_check="rollback_public_help_noop"
            if notice:r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Recovered customer help not confirmed")
            save("help_recovery_confirmed",aliasMoveOutcome="rolled_back",customerHelpEnabled=False)
        except (Exception,SystemExit):
            save("help_recovery_unconfirmed",aliasMoveOutcome="inspect_required",recoveryFailedCheck=recovery_check)
        raise SystemExit("MAX help post-release verification failed; see safe report") from None
    save("help_enabled",aliasMoveOutcome="confirmed",customerHelpEnabled=True,publicHelpVerified=True,realCustomerDeliveryVerified=False)
    return report
