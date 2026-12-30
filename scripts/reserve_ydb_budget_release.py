"""Guarded release of only the reviewed YDB optimizations on warm-v6 QR.
No payment, owner mode, timer, DNS, gateway, IAM or subscription writes.
Never activate on push. Retain the serving version before alias movement.
"""
import copy
import hashlib
import re
import time
import zipfile
from urllib.parse import urlsplit

import reserve_auto_release as r
from reserve_active_manual import public_verify
from reserve_auto_prepare import exact_manual, invoke, object_body, tag_capacity
from reserve_auto_stage import publish_request
from reserve_live_activation import versions
from reserve_manual_deploy import environment
from reserve_max_help_release import (pins, primary_guard, max_guard, cloud_noop,
    settled_status, same_runtime, RESUME_CANDIDATE, RESUME_SOURCE, RESUME_PREVIOUS, ROLLBACK_TAG)
from reserve_health_hotfix import ready
from reserve_release_plan import RUNTIME, SERVING_VERSION, SERVING_SOURCE, git_blob
from reserve_rollout_preflight import FUNCTIONS, version, valid_id

ACTIONS=("budget-preflight","budget-enable")
CONFIRM="REVIEWED_ACCOUNT_BILLING_AND_YDB_BUDGET_RELEASE"
ROTATE_CONFIRM="REVIEWED_ACCOUNT_BILLING_AND_YDB_BUDGET_RELEASE_REPLACE_OLD_ROLLBACK"
PIN="ydb-budget-v6-rollback"
# Exact accepted live source plus ONLY the two reviewed performance blobs.
EXPECTED={("index.js" if p.endswith("/reserve-auto-router.cjs") else p.split("/")[-1]):sha for p,sha in RUNTIME.items()}
EXPECTED.update({"index.js":"ad43ef68dd67ad09043ad445724c0cf10a1f5f50","reserve-ydb-store.cjs":"1e557b611b2397b57a038fad05973ed633d8f0ad"})

# Exact live snapshot from read-only gateway audit 52773339174,
# 2026-12-30 14:46 UTC. Do not repin automatically or use this as a
# reconstructed manual rollback. The audit itself did not authorize writes.
AUDITED_GATEWAY_SHA256="618e4176b63f6e9d56c19c09be806a115c20cfb95c96358fca8a7002b91c811b"

def budget_gateway_pair(actual):
    """Recognize only the audited attached-domain automatic spec for
    the YDB-only release. All other states use the original exact guard."""
    if r.digest(actual)!=AUDITED_GATEWAY_SHA256:
        return r.gateway_pair(actual)
    r.require(set(actual)=={"openapi","info","paths","servers"},
              "Audited gateway root differs")
    r.require(set(actual.get("paths",{}))==r.OLD|r.NEW|{r.STATUS},
              "Audited gateway routes differ")
    servers=actual.get("servers")
    r.require(isinstance(servers,list) and len(servers)==2,"Audited servers differ")
    hosts=set()
    for row in servers:
        r.require(isinstance(row,dict) and isinstance(row.get("url"),str),"Invalid audited server")
        u=urlsplit(row["url"])
        r.require(u.scheme=="https" and u.hostname and not u.username and not u.password
                  and u.port is None and not u.query and not u.fragment and u.path in ("","/"),
                  "Unexpected audited server URL")
        hosts.add(r.idna(u.hostname.rstrip(".")))
    r.require(hosts=={r.QR_HOST,r.NEW_HOST},"Audited servers are not the two known QR hosts")
    old=copy.deepcopy(actual)
    old["paths"].pop(r.STATUS)
    for path in r.NEW:
        route=old["paths"][path]
        r.require(isinstance(route,dict) and set(route)==({"post"} if path==r.HOOK else {"get","head"}),
                  "Audited route methods differ")
        for op in route.values():
            r.require(isinstance(op,dict) and isinstance(op.get(r.EXT),dict)
                      and op[r.EXT].get("tag")==r.LIVE_TAG,"Audited live tag differs")
            op[r.EXT]["tag"]=r.MANUAL_TAG
    caller=r.integration(old,r.FID)
    wanted=r.proposal(old,r.FID,r.LIVE_TAG)
    wanted["paths"][r.STATUS]["x-yc-apigateway-cors"]={"origin":False}
    r.require(r.same_spec(actual,wanted),"Audited gateway semantics differ")
    # No manual rollback spec is claimed. This path does not write a gateway.
    return None,copy.deepcopy(actual),caller,"automatic"

def current(get):
    g,_,actual,caller,route,t=r.inventory(get,gateway_pair_fn=budget_gateway_pair)
    binding=r.gateway_binding(g)
    if r.digest(actual)==AUDITED_GATEWAY_SHA256:
        r.require(binding is not None,"Audited custom QR binding missing")
    v=r.candidate(get)
    r.require(route=="automatic" and r.timer_kind(t,caller)=="live3v6" and
              t.get("status")=="ACTIVE" and bool(r.warm_source(v)),
              "Only the exact active v6 QR controller is supported")
    return g,actual,caller,t,binding,v

def verify_bundle(bundle):
    r.require(bundle is not None and bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Budget bundle unavailable")
    with zipfile.ZipFile(bundle) as z:
        names=z.namelist()
        r.require(len(names)==len(set(names)) and set(names)==set(EXPECTED)|{"package.json","package-lock.json"},"Unexpected budget bundle members")
        r.require(all(0<z.getinfo(n).file_size<=2000000 for n in names),"Unexpected budget bundle member size")
        for name,sha in EXPECTED.items():
            r.require(git_blob(z.read(name))==sha,"Unreviewed source: "+name)
        import json
        manifest=json.loads(z.read("package.json"));lock=json.loads(z.read("package-lock.json"))
        r.require(manifest.get("dependencies")=={"ydb-sdk":"5.11.1"} and lock.get("packages",{}).get("node_modules/ydb-sdk",{}).get("version")=="5.11.1","SDK version changed")
    return hashlib.sha256(bundle.read_bytes()).hexdigest()

def rollback_plan(get,rows,old,env):
    p=pins(rows);ident=old["id"]
    existing=sorted(k for k,v in p.items() if v==ident)
    if existing:return existing[0],False,None
    if PIN not in p and tag_capacity(rows,r.FID,PIN)["freeForCandidate"]:
        return PIN,True,None
    # Only the previous, known December 21 notice runtime may lose its label.
    # No version is deleted. This still requires separate explicit approval.
    r.require(r.notice_predecessor(old)==RESUME_CANDIDATE and p.get(ROLLBACK_TAG)==RESUME_CANDIDATE
        and [k for k,v in p.items() if v==RESUME_CANDIDATE]==[ROLLBACK_TAG],"No safe rollback tag capacity")
    previous=version(get,r.FID,ROLLBACK_TAG)
    r.require(previous["id"]==RESUME_CANDIDATE and previous.get("tags")==[ROLLBACK_TAG]
        and r.warm_source(previous,env)==RESUME_SOURCE and r.notice_predecessor(previous)==RESUME_PREVIOUS,"Historical rollback identity differs")
    policy=get(FUNCTIONS+"/functions/"+r.FID+"/scalingPolicies?pageSize=100")
    values=policy.get("scalingPolicies",[]) if isinstance(policy,dict) else None
    r.require(isinstance(policy,dict) and set(policy)<={"scalingPolicies","nextPageToken"}
        and not policy.get("nextPageToken") and isinstance(values,list) and len(values)<=100
        and all(isinstance(p,dict) and p.get("functionId")==r.FID and isinstance(p.get("tag"),str) and p["tag"]!=ROLLBACK_TAG for p in values),"Rollback tag scaling policy not excluded")
    return ROLLBACK_TAG,True,RESUME_CANDIDATE

def operate(request,get,settings,bundle,action,save,report):
    r.require(action in ACTIONS and settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Manual budget operation required")
    read_only=action=="budget-preflight"
    confirmation=settings.get("AUTO_QR_CONFIRM")
    r.require(read_only or confirmation in (CONFIRM,ROTATE_CONFIRM),"Review actual whole-account billing first")
    _,spec,caller,t,binding,old=current(get)
    fixed=(spec,caller,t["id"],t["rule"],binding)
    env=environment(get,settings);exact_manual(get,r.FID,env)
    source=r.warm_source(old,env);old_id=old["id"]
    r.require(old_id==SERVING_VERSION and source==SERVING_SOURCE and r.notice_predecessor(old)==RESUME_CANDIDATE,"Exact December 24 baseline required")
    rows=versions(get,r.FID);expected_pins=pins(rows)
    latest=version(get,r.FID,"$latest")
    pin,add_pin,rotation=rollback_plan(get,rows,old,env)
    save("budget_preflight",readOnly=read_only,previousVersion=old_id,previousSource=source,rollbackPin=pin,
        rollbackPinNeedsCreation=add_pin,rollbackReplacementRequired=rotation is not None,oldRollbackVersion=rotation,
        newCloudVersionsCreated=0,newCustomTagsCreated=0,gatewayChanged=False,timerChanged=False,modeChanged=False,paymentsCreated=0,subscriptionsChanged=False)
    if read_only:return report
    r.require(rotation is None or confirmation==ROTATE_CONFIRM,"Exact older rollback replacement requires explicit review")
    bundle_hash=verify_bundle(bundle)
    sha=settings.get("GITHUB_SHA","")
    r.require(re.fullmatch(r"[a-f0-9]{40}",sha or "") and sha!=source,"Invalid budget release source")
    expected={**old["environment"],"RESERVE_AUTO_SOURCE_SHA":sha}
    description=r.WARM_NOTICE_DESC+sha+" "+old_id
    def matches(v):
        return r.warm_source(v,env)==sha and r.notice_predecessor(v)==old_id and v.get("description")==description and v.get("environment")==expected and v.get("tags")==["$latest"]
    r.require(latest["id"]==old_id or matches(latest),"Unexpected latest; inspect before publication")
    baseline=r.consistent_status(request,get,old_id)
    r.require(ready(baseline),"Fresh automatic route and reserve readiness required")
    def guard(wanted,check_health=True,read_runtime=True):
        _,s,c,timer,b,v=current(get)
        r.require((s,c,timer["id"],timer["rule"],b)==fixed and v["id"]==wanted and r.warm_source(v,env),"Live routing identity changed")
        r.require(pins(versions(get,r.FID))==expected_pins,"Named version pins changed")
        if read_runtime:
            st=r.consistent_status(request,get,wanted)
            r.require(same_runtime(st,baseline),"Owner revision changed")
            if check_health:r.require(ready(st),"Route or reserve not ready")
            return st
    def public_check(wanted):
        for _ in range(2):
            s=guard(wanted)
            try:public_verify(s["target"],binding)
            except SystemExit:
                after=guard(wanted)
                if after["target"]==s["target"]:raise
            else:
                after=guard(wanted)
                if after["target"]==s["target"]:return after
        raise SystemExit("Public routing did not converge")
    guard(old_id);max_guard(request)
    r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"Existing MAX help not confirmed")
    public_check(old_id);primary_guard(settings);guard(old_id)
    if add_pin:
        r.require(version(get,r.FID,"$latest")["id"]==latest["id"] and rollback_plan(get,versions(get,r.FID),old,env)==(pin,add_pin,rotation),"Rollback inventory changed")
        save("budget_pin_requested",rollbackPinOutcome="unconfirmed")
        r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":pin},label="Preserve exact current QR runtime"))
        expected_pins[pin]=old_id
        guard(old_id)
        r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin readback differs")
        save("budget_pin_verified",rollbackPinOutcome="confirmed",newCustomTagsCreated=int(rotation is None),oldRollbackReplaced=rotation is not None)
    if latest["id"]==old_id:
        guard(old_id)
        r.require(version(get,r.FID,"$latest")["id"]==old_id,"Latest changed")
        payload=publish_request(bundle,expected,sha);payload["description"]=description
        save("budget_publish_requested",publicationOutcome="unconfirmed",bundleSha256=bundle_hash)
        published=r.wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one unreferenced YDB budget candidate"))
        latest=version(get,r.FID,"$latest")
        r.require(valid_id(published.get("id")) and published["id"]==latest["id"],"Publication not confirmed")
        save("budget_published",publicationOutcome="confirmed",newCloudVersionsCreated=1,candidateVersion=latest["id"])
    r.require(matches(latest),"Unexpected candidate version")
    new_id=latest["id"]
    def private_checks():
        r.require(version(get,r.FID,"$latest")["id"]==new_id,"Candidate changed")
        b=object_body(invoke(request,r.FID,"$latest",{"action":"reserve-route-notice-status"}))
        r.require(b=={"ok":True,"routeNoticesEnabled":True,"customerHelpEnabled":True,"sourceSha":sha},"Candidate notice identity differs")
        s=r.read_status_retry(request,"$latest")
        r.require(s.get("sourceSha")==sha and same_runtime(s,baseline) and ready(s),"Candidate state differs")
        unsigned=invoke(request,r.FID,"$latest",{"httpMethod":"POST","path":r.HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
        r.require(unsigned.get("statusCode")==401,"Unsigned MAX event accepted")
    private_checks();guard(old_id);max_guard(request);guard(old_id)
    r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin missing")
    save("budget_alias_requested",aliasMoveOutcome="unconfirmed")
    r.wait(get,request(FUNCTIONS+"/versions/"+new_id+":setTag",{"tag":r.LIVE_TAG},label="Move existing live alias to budget version"))
    save("budget_alias_acknowledged",aliasMoveOutcome="acknowledged")
    try:
        settled_status(request,guard,new_id,sha,source,baseline,check_health=False)
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"MAX help not confirmed")
        max_guard(request)
        s=public_check(new_id)
    except (Exception,SystemExit):
        save("budget_postcheck_failed")
        try:
            guard(new_id,False,False)
            st=r.read_status_retry(request)
            r.require(same_runtime(st,baseline) and st.get("sourceSha") in (source,sha),"Owner revision or source changed")
            r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin changed")
            save("budget_rollback_requested",aliasMoveOutcome="rollback_unconfirmed")
            r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":r.LIVE_TAG},label="Restore exact previous QR runtime"))
            settled_status(request,guard,old_id,source,sha,baseline,check_health=False)
            save("budget_rolled_back",aliasMoveOutcome="rolled_back")
        except (Exception,SystemExit):
            save("budget_rollback_unconfirmed",aliasMoveOutcome="inspect_required")
        raise SystemExit("Budget release postcheck failed; inspect safe report") from None
    save("budget_serving",aliasMoveOutcome="confirmed",status=s,realPurchaseVerified=False,actualRUSavingsVerified=False)
    return report
