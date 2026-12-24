"""One incident-specific hotfix of the already active warm-v6 notice router.
No mode, gateway, timer, DNS, payment or subscription writes. Never repurpose
arbitrary tags. The only possible tag replacement needs explicit approval.
"""
import hashlib
import json
import re
import time
import zipfile

import reserve_auto_release as r
from reserve_active_manual import current, public_verify
from reserve_auto_prepare import exact_manual, invoke, object_body, tag_capacity
from reserve_auto_stage import publish_request
from reserve_live_activation import versions
from reserve_manual_deploy import environment
from reserve_max_help_release import (pins, primary_guard, max_guard, cloud_noop,
    settled_status, same_runtime, RESUME_CANDIDATE, RESUME_SOURCE, RESUME_PREVIOUS,
    RESUME_PREVIOUS_SOURCE, ROLLBACK_TAG)
from reserve_rollout_preflight import FUNCTIONS, version, valid_id

HOTFIX_PIN="health-v6-rollback"
# Exact live 81f5dd1 bundle identities; only the observer and the private
# positive-only preflight action are allowed to differ.
BLOBS={
    "index.js":"dba23fd743cb676f3ab845a22976e889237cf294",
    "build-emergency-payment.cjs":"637e9dbba9001d426bb630e2d4700b9057a0dd0b",
    "reserve-cloud-entry.cjs":"dd9442323f809ec2025628e16ff8c0ecf1e1929e",
    "reserve-flow.cjs":"ddd7542cc4f8f41ca14e57ee54a9239c24c196f3",
    "reserve-event-journal.cjs":"b4ff50ab4c1c2b00dfbc77adf06cef351374d070",
    "reserve-ydb-store.cjs":"ae0b3d911e40955dbc5f794a1521d8e72875dfcc",
    "reserve-notification-outbox.cjs":"e414a2e33365623dac9f9686a7ec0bfba6fd89ba",
    "reserve-failover-control.cjs":"d097123f142d8814b265abab27195eb88cccba0b",
    "reserve-failover-max.cjs":"19bc7ae7fd35fb08abd36191cc17a7dfb3480e69",
    "reserve-qr-redirect.cjs":"0c7b901bd5d4b69573f7cc614cea6a38eaeb8ad9",
    "reserve-health-observer.cjs":"124ebc970eb3735ddce1be88d0053b62fa0f2126",
    "reserve-club-max-ingress.cjs":"82382e97fe14288a3bb1939e783145d737d69b98",
    "reserve-manual-router.cjs":"0879e185c2f9a457f22d3ff33f5348ad5c63a091",
}
PROBE_INSERT="     // Exact IAM-private, positive-only incident preflight. No storage, timer,\n     // payment, notification or owner-mode mutation; never reachable via HTTP.\n     if(event?.action==='reserve-health-hotfix-probe'&&Object.keys(event).length===1&&c.routeNotices){\n       const live=await probe(PROBES[0]);\n       if(live.state!=='ok')return json(200,{ok:true,sourceSha:c.sourceSha,ready:false});\n       const [pair,reserve]=await Promise.all([probeCombined(),probe(PROBES[3])]);\n       return json(200,{ok:true,sourceSha:c.sourceSha,ready:pair.health.state==='ok'&&pair.checkout.state==='ok'&&reserve.state==='ok'});\n     }\n"
def git_blob(raw):
    return hashlib.sha1(b"blob "+str(len(raw)).encode()+b"\x00"+raw).hexdigest()

def verify_runtime(name,raw):
    if name=="index.js":
        marker=PROBE_INSERT.encode()
        imported=b"observeWarmFirst,probe,probeCombined,PROBES}"
        r.require(raw.count(marker)==1 and raw.count(imported)==1,"Exact private probe patch required")
        raw=raw.replace(marker,b"",1).replace(imported,b"observeWarmFirst,probe,PROBES}",1)
    r.require(git_blob(raw)==BLOBS[name],"Unexpected runtime source: "+name)

def verify_bundle(bundle):
    r.require(bundle is not None and bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Hotfix bundle unavailable")
    with zipfile.ZipFile(bundle) as z:
        names=z.namelist()
        r.require(len(names)==len(set(names)) and set(names)==set(BLOBS)|{"package.json","package-lock.json"},"Unexpected hotfix bundle members")
        r.require(all(0<z.getinfo(n).file_size<=2000000 for n in names),"Unexpected hotfix member size")
        for name in BLOBS:verify_runtime(name,z.read(name))
        manifest=json.loads(z.read("package.json"));lock=json.loads(z.read("package-lock.json"))
        r.require(manifest.get("dependencies")=={"ydb-sdk":"5.11.1"} and lock.get("packages",{}).get("node_modules/ydb-sdk",{}).get("version")=="5.11.1","SDK version changed")
    return hashlib.sha256(bundle.read_bytes()).hexdigest()

def ready(s):
    return (s.get("mode")=="auto" and s.get("target") in ("main","reserve") and
        s.get("telemetryFresh") is True and s.get("sampleProfile")==r.WARM_PROFILE and
        s.get("reserveReady") is True and s.get("sampleReserveReady") is True and
        (s.get("mainHealthy") is True if s["target"]=="main" else True))

def rollback_plan(get,rows,old,env):
    p=pins(rows);ident=old["id"]
    existing=sorted(k for k,v in p.items() if v==ident)
    if existing:return existing[0],False,None
    if HOTFIX_PIN not in p and tag_capacity(rows,r.FID,HOTFIX_PIN)["freeForCandidate"]:
        return HOTFIX_PIN,True,None
    # Full inventory: only the exact old notice predecessor can be replaced.
    r.require(r.notice_predecessor(old)==RESUME_PREVIOUS and p.get(ROLLBACK_TAG)==RESUME_PREVIOUS
        and [k for k,v in p.items() if v==RESUME_PREVIOUS]==[ROLLBACK_TAG],"No safe rollback tag capacity")
    previous=version(get,r.FID,ROLLBACK_TAG)
    r.require(previous["id"]==RESUME_PREVIOUS and previous.get("tags")==[ROLLBACK_TAG] and
        r.warm_source(previous,env)==RESUME_PREVIOUS_SOURCE and r.help_predecessor(previous) and
        not r.notice_predecessor(previous),"Exact old notice rollback not confirmed")
    policy=get(FUNCTIONS+"/functions/"+r.FID+"/scalingPolicies?pageSize=100")
    values=policy.get("scalingPolicies",[]) if isinstance(policy,dict) else None
    r.require(isinstance(policy,dict) and set(policy)<={"scalingPolicies","nextPageToken"} and
        not policy.get("nextPageToken") and isinstance(values,list) and len(values)<=100 and
        all(isinstance(p,dict) and p.get("functionId")==r.FID and isinstance(p.get("tag"),str) and
            p["tag"]!=ROLLBACK_TAG for p in values),"Old rollback scaling policy not excluded")
    return ROLLBACK_TAG,True,RESUME_PREVIOUS

def operate(request,get,settings,bundle,action,save,report):
    r.require(action in r.HOTFIX_ACTIONS and settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Manual incident operation required")
    read_only=action=="health-hotfix-preflight"
    confirmation=settings.get("AUTO_QR_CONFIRM")
    r.require(read_only or confirmation in (r.HOTFIX_CONFIRM,r.HOTFIX_ROTATE_CONFIRM),"Explicit incident approval required")
    _,spec,caller,t,binding,old=current(get)
    fixed=(spec,caller,t["id"],t["rule"],binding)
    env=environment(get,settings);exact_manual(get,r.FID,env)
    source=r.warm_source(old,env);old_id=old["id"]
    r.require(old_id==RESUME_CANDIDATE and source==RESUME_SOURCE and
        r.notice_predecessor(old)==RESUME_PREVIOUS,"Only the exact incident notice runtime may be repaired")
    baseline=r.consistent_status(request,get,old_id)
    r.require(ready(baseline),"Fresh automatic routing and ready reserve required")
    rows=versions(get,r.FID);expected_pins=pins(rows)
    latest=version(get,r.FID,"$latest")
    sha=settings.get("GITHUB_SHA","")
    r.require(re.fullmatch(r"[a-f0-9]{40}",sha or "") and sha!=source,"Invalid incident release source")
    expected={**old["environment"],"RESERVE_AUTO_SOURCE_SHA":sha}
    description=r.WARM_NOTICE_DESC+sha+" "+old_id
    def matches(v):
        return r.warm_source(v,env)==sha and r.notice_predecessor(v)==old_id and v.get("description")==description and v.get("environment")==expected and v.get("tags")==["$latest"]
    r.require(latest["id"]==old_id or matches(latest),"Unexpected latest; inspect before publication")
    pin,add_pin,rotation=rollback_plan(get,rows,old,env)
    def guard(wanted,check_health=True,read_runtime=True):
        _,s,c,timer,b,v=current(get)
        r.require((s,c,timer["id"],timer["rule"],b)==fixed and v["id"]==wanted and r.warm_source(v,env),
            "Live gateway, timer or alias changed")
        r.require(pins(versions(get,r.FID))==expected_pins,"Named version pins changed")
        if read_runtime:
            st=r.consistent_status(request,get,wanted)
            r.require(same_runtime(st,baseline),"Owner revision changed; no further writes")
            if check_health:r.require(ready(st),"Automatic route or reserve not ready")
            return st
    def public_check(wanted):
        # The scheduled monitor may recover between status and route reads.
        # Retry only on a verified target transition, never on a stable failure.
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
    public_check(old_id)
    save("health_hotfix_preflight",readOnly=read_only,previousVersion=old_id,
        previousSource=source,mode=baseline["mode"],target=baseline["target"],
        revision=baseline["revision"],rollbackPin=pin,rollbackPinNeedsCreation=add_pin,
        rollbackReplacementRequired=rotation is not None,oldRollbackVersion=rotation,
        newCloudVersionsCreated=0,newCustomTagsCreated=0,gatewayChanged=False,timerChanged=False,
        modeChanged=False,paymentsCreated=0,subscriptionsChanged=False)
    if read_only:return report
    r.require(rotation is None or confirmation==r.HOTFIX_ROTATE_CONFIRM,"Exact old rollback replacement requires explicit review")
    bundle_hash=verify_bundle(bundle)
    primary_guard(settings)
    guard(old_id)
    if add_pin:
        r.require(version(get,r.FID,"$latest")["id"]==latest["id"] and
            rollback_plan(get,versions(get,r.FID),old,env)==(pin,add_pin,rotation),"Rollback plan changed")
        guard(old_id)
        save("health_hotfix_pin_requested",rollbackPinOutcome="unconfirmed")
        r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":pin},label="Preserve exact incident runtime"))
        expected_pins[pin]=old_id
        guard(old_id)
        r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin readback differs")
        save("health_hotfix_pin_verified",rollbackPinOutcome="confirmed",
            newCustomTagsCreated=int(rotation is None),oldRollbackReplaced=rotation is not None)
    if latest["id"]==old_id:
        guard(old_id)
        r.require(version(get,r.FID,"$latest")["id"]==old_id,"Latest changed")
        payload=publish_request(bundle,expected,sha);payload["description"]=description
        save("health_hotfix_publish_requested",publicationOutcome="unconfirmed",bundleSha256=bundle_hash)
        published=r.wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one unreferenced health hotfix"))
        latest=version(get,r.FID,"$latest")
        r.require(valid_id(published.get("id")) and published["id"]==latest["id"],"Publication not confirmed")
        save("health_hotfix_published",publicationOutcome="confirmed",newCloudVersionsCreated=1,candidateVersion=latest["id"])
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
    private_checks()
    # Exactly one additional positive-only health probe from the candidate's
    # own Yandex runtime. Failed/ambiguous evidence never moves the alias.
    b=object_body(invoke(request,r.FID,"$latest",{"action":"reserve-health-hotfix-probe"}))
    r.require(b=={"ok":True,"sourceSha":sha,"ready":True},"Candidate cannot confirm primary checkout and reserve form; live alias unchanged")
    save("health_hotfix_candidate_verified",candidateHealthVerified=True)
    guard(old_id);max_guard(request);private_checks();guard(old_id)
    r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin missing")
    save("health_hotfix_alias_requested",aliasMoveOutcome="unconfirmed")
    r.wait(get,request(FUNCTIONS+"/versions/"+new_id+":setTag",{"tag":r.LIVE_TAG},label="Move existing live alias to health hotfix"))
    save("health_hotfix_alias_acknowledged",aliasMoveOutcome="acknowledged")
    try:
        settled_status(request,guard,new_id,sha,source,baseline,check_health=False)
        r.require(cloud_noop(env["RESERVE_MANUAL_SECRET"]),"MAX help not confirmed")
        max_guard(request)
        s=public_check(new_id)
    except (Exception,SystemExit):
        save("health_hotfix_postcheck_failed")
        try:
            guard(new_id,False,False)
            st=r.read_status_retry(request)
            r.require(same_runtime(st,baseline) and st.get("sourceSha") in (source,sha),"Owner revision or source changed")
            r.require(version(get,r.FID,pin)["id"]==old_id,"Rollback pin changed")
            save("health_hotfix_rollback_requested",aliasMoveOutcome="rollback_unconfirmed")
            r.wait(get,request(FUNCTIONS+"/versions/"+old_id+":setTag",{"tag":r.LIVE_TAG},label="Restore exact incident runtime"))
            settled_status(request,guard,old_id,source,sha,baseline,check_health=False)
            save("health_hotfix_rolled_back",aliasMoveOutcome="rolled_back")
        except (Exception,SystemExit):
            save("health_hotfix_rollback_unconfirmed",aliasMoveOutcome="inspect_required")
        raise SystemExit("Health hotfix postcheck failed; see safe report") from None
    save("health_hotfix_serving",aliasMoveOutcome="confirmed",status=s,
        automaticRecoveryConfirmed=s["target"]=="main" and s["healthy"]>=6,
        realPurchaseVerified=False)
    return report
