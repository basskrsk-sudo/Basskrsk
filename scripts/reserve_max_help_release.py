"""Guarded release on the existing warm v6 alias. No new function or schedule.

One optional permanent rollback pin (only with capacity); otherwise reuse a
pre-existing non-live named pin. Never delete or overwrite a rollback pin.
No payment, owner mode, gateway, timer, DNS, IAM or MAX subscription changes.
"""
import json
import re
import time
from urllib.request import Request,build_opener
from urllib.error import HTTPError

import reserve_auto_release as r
from reserve_auto_stage import publish_request
from reserve_auto_prepare import tag_capacity,exact_manual,invoke,object_body
from reserve_active_manual import current,read_max,public_verify
from reserve_live_activation import versions,owner
from reserve_manual_deploy import NoRedirect,environment
from reserve_rollout_preflight import version,valid_id,FUNCTIONS,QR_HOST

ROLLBACK_TAG="max-help-v6-rollback"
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


def healthy(s):
    return (s.get("mode")=="auto" and s.get("target")=="main" and
            s.get("telemetryFresh") is True and s.get("sampleProfile")==r.WARM_PROFILE and
            s.get("sampleMain")=="healthy" and s.get("sampleReserveReady") is True and
            s.get("mainHealthy") is True and s.get("reserveReady") is True)


def same_runtime(s,baseline):
    return s.get("mode")==baseline["mode"] and s.get("revision")==baseline["revision"]


def cloud_noop(secret,opener_factory=lambda:build_opener(NoRedirect)):
    try:
        req=Request("https://"+QR_HOST+r.HOOK,data=b'{"update_type":"reserve_customer_help_cloud_preflight_noop"}',
                    headers={"X-Max-Bot-Api-Secret":secret,"Content-Type":"application/json"},method="POST")
        with opener_factory().open(req,timeout=12) as res:
            raw=res.read(2049)
            return res.status==200 and len(raw)<=2048 and json.loads(raw)=={"ok":True,"customerHelpEnabled":True}
    except Exception:return False


def operate(request,get,settings,bundle,action,save,report):
    r.require(action in r.HELP_ACTIONS and settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Manual help operation required")
    r.require(action=="help-preflight" or settings.get("AUTO_QR_CONFIRM")==r.HELP_CONFIRM,"Explicit review required")
    state=current(get);g,spec,caller,t,binding,old=state
    old_id=old["id"];fixed= (spec,caller,t["id"],t["rule"],binding)
    env=environment(get,settings);exact_manual(get,r.FID,env)
    source=r.warm_source(old,env)
    r.require(source,"Current live configuration differs")
    baseline=r.consistent_status(request,get,old_id)
    rows=versions(get,r.FID);original_pins=pins(rows)
    latest=version(get,r.FID,"$latest")
    enabled=r.help_predecessor(old) is not None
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
        previous=r.help_predecessor(old)
        names=[k for k,v in original_pins.items() if v==previous]
        r.require(names,"Previous version pin missing")
        target=version(get,r.FID,names[0])
        r.require(target["id"]==previous and r.warm_source(target,env) and r.help_predecessor(target) is None,"Previous version differs")
        # No requirement for healthy checkout during rollback. Readback of
        # exact configuration and owner revision is still mandatory.
        guard(old_id,False)
        save("help_rollback_requested",aliasMoveOutcome="unconfirmed",rollbackVersion=previous)
        r.wait(get,request(FUNCTIONS+"/versions/"+previous+":setTag",{"tag":r.LIVE_TAG},label="Restore exact previous QR version"))
        guard(previous,False)
        save("help_rolled_back",aliasMoveOutcome="confirmed",customerHelpEnabled=False)
        return report

    r.require(healthy(baseline),"Healthy automatic main and ready reserve required")
    primary_guard(settings);max_guard(request)
    public_verify("main",binding)
    if enabled:
        guard(old_id)
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Live customer help no-op not confirmed")
        save("help_already_enabled",customerHelpEnabled=True,publicHelpVerified=True)
        return report
    pin,add_pin=rollback_pin(rows,old_id)
    sha=settings.get("GITHUB_SHA","")
    r.require(re.fullmatch(r"[a-f0-9]{40}",sha or ""),"Invalid release source")
    expected={**r.warm_env(env,sha),"RESERVE_MAX_CUSTOMER_HELP":"1"}
    description=r.WARM_HELP_DESC+sha+" "+old_id
    def candidate_matches(v):
        return r.warm_source(v,env)==sha and r.help_predecessor(v)==old_id and v.get("description")==description and v.get("environment")==expected and v.get("tags")==["$latest"]
    r.require(latest["id"]==old_id or candidate_matches(latest),"Unexpected latest version; inspect before publication")
    guard(old_id)
    save("help_preflight_complete",primaryIsolationVerified=True,maxSubscriptionsVerified=True,
         publicMainVerified=True,rollbackPin=pin,rollbackPinNeedsCreation=add_pin,
         candidateAlreadyPublished=latest["id"]!=old_id)
    if action=="help-preflight":return report
    if add_pin:
        guard(old_id)
        save("help_rollback_pin_requested",rollbackPinOutcome="unconfirmed")
        r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":pin},label="Preserve exact current QR version"))
        expected_pins[pin]=old_id
        guard(old_id)
        r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin readback differs")
        save("help_rollback_pin_verified",rollbackPinOutcome="confirmed",newCustomTagsCreated=1)
    if latest["id"]==old_id:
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
    try:
        # Metadata can converge before invocation routing. A short bounded
        # read-only check, no extra timer or synthetic customer message.
        for attempt in range(3):
            guard(new_id,True,False)
            b=object_body(invoke(request,r.FID,r.LIVE_TAG,{"action":"reserve-auto-status"}))
            if b.get("status",{}).get("sourceSha")==sha:break
            if attempt==2:raise SystemExit("Serving runtime source not confirmed")
            time.sleep(8)
        guard(new_id)
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Live helper no-op not confirmed")
        public_verify("main",binding);max_guard(request);guard(new_id)
    except (Exception,SystemExit):
        # A known acknowledged move may be rolled back, but never overwrite
        # concurrent infrastructure or owner changes. Do not retry a write.
        try:
            guard(new_id,False,False)
            st=r.read_status_retry(request)
            r.require(same_runtime(st,baseline),"Owner mode changed during release")
            r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin changed")
            save("help_recovery_requested",aliasMoveOutcome="rollback_unconfirmed")
            r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":r.LIVE_TAG},label="Restore previous QR version after failed verification"))
            guard(old_id,False)
            save("help_recovery_confirmed",aliasMoveOutcome="rolled_back",customerHelpEnabled=False)
        except (Exception,SystemExit):
            save("help_recovery_unconfirmed",aliasMoveOutcome="inspect_required")
        raise SystemExit("MAX help post-release verification failed; see safe report") from None
    save("help_enabled",aliasMoveOutcome="confirmed",customerHelpEnabled=True,publicHelpVerified=True,realCustomerDeliveryVerified=False)
    return report
