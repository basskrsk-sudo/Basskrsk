"""One-shot private MAX registration, using existing disabled staging only."""
import base64
import json
import re
import time
from urllib.parse import urlencode

from reserve_integrated_deploy import FID, max_environment, target, unique_tag, wait, require
from reserve_rollout_preflight import FUNCTIONS, private_access, version, valid_id
from reserve_live_activation import timers

PRIMARY = {"https://"+host+"/api/max/webhook" for raw in
           ("хвостмаркет.рф","тайга-корм.рф","tajga-basskrsk.msk1.amvera.tech")
           for host in (raw,raw.encode("idna").decode("ascii"))}
REQUIRED = {"bot_started","message_created","message_callback"}


def original_snapshot(result):
    original=result.get("original")
    require(result.get("ok") is True and type(result.get("alreadyAttached")) is bool
            and isinstance(original,dict) and set(original)=={"primary","types"}
            and original.get("primary") in PRIMARY,"Native MAX preflight not confirmed")
    types=original["types"]
    require(types is None or isinstance(types,list) and len(types)<=100
            and all(isinstance(t,str) and re.fullmatch(r"[a-z_]{1,60}",t) for t in types)
            and types==sorted(set(types)) and REQUIRED.issubset(types),"Unexpected original MAX events")
    return original,result["alreadyAttached"]


def attach_report(result):
    flags=("ok","primaryPreserved","manualRegistered","alreadyAttached","attempted","rolledBack","rollbackRequired")
    safe={k:result.get(k) is True for k in flags}
    safe["modeUnchanged"]=result.get("modeChanged") is False
    safe["noPayments"]=type(result.get("realPayments")) is int and result["realPayments"]==0
    safe["noMessages"]=type(result.get("realMessages")) is int and result["realMessages"]==0
    if result.get("stage") in ("preflight","identity","primary_guard","reserve_guard","inventory_changed","attach","parallel_not_verified","rollback","done"):
        safe["stage"]=result["stage"]
    return safe


# Distinguish an unavailable readback from a confirmed configuration mismatch.
# The latter always rolls back immediately. Never replay a registration POST.
def verify_parallel(invoke,primary_secret,original,*,sleep=time.sleep,report=print,attempts=4):
    for i in range(attempts):
        try:
            observed,attached=original_snapshot(invoke({"action":"reserve-native-max-preflight","primarySecret":primary_secret}))
        except (Exception,SystemExit):
            if i+1==attempts:
                raise SystemExit("Independent MAX readback unavailable after bounded retries") from None
            report("Independent MAX readback unavailable; retry "+str(i+2)+"/"+str(attempts))
            sleep(3*(i+1))
            continue
        if observed!=original or not attached:
            report("Independent MAX readback mismatch: "+json.dumps({"primaryMatches":observed==original,"manualPresent":attached}))
            raise SystemExit("Final subscription readback mismatch")
        report("Independent MAX readback verified: exact original and both authenticated receivers")
        return
    raise SystemExit("Independent MAX readback not confirmed")


def run_attachment(invoke,primary_secret,*,sleep=time.sleep,report=print,attempts=25,deadline=None,clock=time.monotonic):
    # The primary application deploys independently; never register a second
    # subscription until the exact new authenticated no-op is observed.
    require(isinstance(primary_secret,str) and re.fullmatch(r"[A-Za-z0-9_-]{5,256}",primary_secret),"Primary recovery secret unavailable")
    original=None
    for i in range(attempts):
        require(deadline is None or clock()<deadline,"Native MAX preflight deadline reached; no subscriptions changed")
        try:
            original,already=original_snapshot(invoke({"action":"reserve-native-max-preflight","primarySecret":primary_secret}))
            break
        except (Exception,SystemExit):
            if i+1==attempts:
                raise SystemExit("Native MAX preflight not confirmed; no subscriptions changed") from None
            sleep(10)
    report("Native MAX preflight verified: exact original snapshot, both authenticated receivers, bound identity")
    if already:
        report("Native MAX parallel subscription already verified; no registration write")
        return {"ok":True,"primaryPreserved":True,"manualRegistered":True,"alreadyAttached":True}
    require(deadline is None or clock()<deadline,"Native MAX attachment deadline reached; no subscriptions changed")
    safe=None
    try:
        result=invoke({"action":"reserve-native-max-attach","primarySecret":primary_secret,"original":original})
        require(isinstance(result,dict) and type(result.get("attempted")) is bool,
                "Attachment result unconfirmed")
        safe=attach_report(result)
        report("Native MAX attach: "+json.dumps(safe,sort_keys=True))
        require(all(safe[k] for k in ("ok","primaryPreserved","manualRegistered","modeUnchanged","noPayments","noMessages"))
                and not safe["rollbackRequired"],"Parallel subscription not confirmed")
        verify_parallel(invoke,primary_secret,original,sleep=sleep,report=report)
    except (Exception,SystemExit):
        if safe is not None and not safe["attempted"]:
            raise SystemExit("Native MAX attachment stopped before mutation; inspect current subscriptions") from None
        if safe is None:
            # The cloud call may still be running after a transport failure.
            # Wait out its bounded 120-second execution window before recovery.
            report("Attachment response ambiguous; allow the bounded cloud invocation to terminate before recovery")
            sleep(125)
        # Reconcile from the in-memory original snapshot; never blindly repeat attachment.
        for n in range(3):
            try:
                restored=invoke({"action":"reserve-native-max-restore","primarySecret":primary_secret,"original":original})
                require(restored.get("ok") is True and restored.get("primaryPreserved") is True
                        and restored.get("manualRegistered") is False,"Original subscription not confirmed")
                report("Original MAX subscription restored and independently verified; attachment not activated")
                break
            except (Exception,SystemExit):
                if n==2:
                    raise SystemExit("MAX RECOVERY UNCONFIRMED: inspect primary subscription immediately") from None
                sleep(5)
        raise SystemExit("Parallel MAX attachment rejected; original configuration restored") from None
    report("Both MAX subscriptions verified; independent native command delivery requires owner smoke test")
    return safe


# Only disposable, expired acceptance tags of this exact private staging
# function may be retired. The migration manager is eligible only after its
# private invocation expiry plus a ten-minute margin. Other native managers
# and rollback/serving tags are excluded. Never delete a version or $latest.
EXPIRED_TESTS={
    "integrated":("integrated","RESERVE_INTEGRATED_CANDIDATE","RESERVE_INTEGRATED_EXPIRES"),
    "control":("failover control","RESERVE_CONTROL_CANDIDATE","RESERVE_CONTROL_EXPIRES"),
    "minute-test":("actual minute monitor","RESERVE_MONITOR_TRIAL","RESERVE_MONITOR_EXPIRES"),
    "native-max-migrate":("native MAX migration","RESERVE_NATIVE_MAX_MIGRATE","RESERVE_NATIVE_MAX_EXPIRES"),
}
CREATE_LABEL="Create one expiring private native MAX manager"
DEFAULT_TAG_QUOTA=10


def tag_inventory(rows):
    result={}
    for v in rows:
        require(v.get("functionId")==FID and valid_id(v.get("id")),"Unexpected staging version identity")
        tags=v.get("tags",[])
        require(isinstance(tags,list) and all(isinstance(t,str) and re.fullmatch(r"[$A-Za-z0-9_-]{1,63}",t) for t in tags),"Unexpected staging tag inventory")
        for t in tags:
            require(t not in result,"Duplicate staging tag")
            result[t]=v["id"]
    require("$latest" in result,"Staging latest tag missing")
    return result


def expired_test_tags(rows,now_ms):
    candidates=[]
    for v in rows:
        tags=v.get("tags",[])
        if v.get("functionId")!=FID or not valid_id(v.get("id")) or v.get("status")!="ACTIVE" or not isinstance(tags,list) or len(tags)!=1:
            continue
        tag=tags[0]
        if not isinstance(tag,str):continue
        match=re.fullmatch(r"(integrated|control|minute-test|native-max-migrate)-([a-f0-9]{12})-[1-9][0-9]{0,19}-[1-9][0-9]{0,8}",tag)
        if not match:continue
        kind,sha=match.groups()
        desc,flag,expiry_key=EXPIRED_TESTS[kind]
        env=v.get("environment",{})
        if v.get("description")!="Disabled checkout staging "+desc+" "+sha or not isinstance(env,dict):
            continue
        if any(env.get(k)!=expected for k,expected in (("EMERGENCY_ENABLED","0"),("EMERGENCY_EXPECT_TEST","1"),("RESERVE_STAGE_ONLY","1"),(flag,"1"))):
            continue
        expires=env.get(expiry_key)
        if not isinstance(expires,str) or not re.fullmatch(r"[1-9][0-9]{12}",expires) or int(expires)>now_ms-600000:
            continue
        if v.get("secrets") or any(k.startswith(("YOOKASSA_","YUKASSA_","EMERGENCY_SHOP","EMERGENCY_SECRET","EMERGENCY_SIGNING")) for k in env):
            continue
        candidates.append((int(expires),tag,v["id"]))
    return sorted(candidates)


def inspect_staging(get):
    rows=target(get)
    require(not any(FID in json.dumps(t) for t in timers(get)),"A trigger references disabled staging")
    return rows


def retire_one_expired_tag(request,get,rows,now_ms):
    before=tag_inventory(rows)
    candidates=expired_test_tags(rows,now_ms)
    if not candidates:
        return False
    candidate=candidates[0]
    _,tag,vid=candidate
    # Repeat the complete privacy/reference check and verify exact ownership
    # immediately before the single targeted tag mutation.
    latest=inspect_staging(get)
    require(tag_inventory(latest)==before and candidate in expired_test_tags(latest,now_ms),"Staging inventory changed; no tag removed")
    current=version(get,FID,tag)
    require(current.get("id")==vid and current.get("tags")==[tag] and expired_test_tags([current],now_ms)==[candidate],"Expired test tag not confirmed")
    wait(get,request(FUNCTIONS+"/versions/"+vid+":removeTag",{"tag":tag},label="Retire one expired isolated test tag"))
    after=tag_inventory(inspect_staging(get))
    expected={k:v for k,v in before.items() if k!=tag}
    require(after==expected,"Staging tag readback differs; stop before publication")
    print("Retired one expired private acceptance tag; all other tags and latest unchanged",flush=True)
    return True


def create_native_version(request,get,payload,tag,*,sleep=time.sleep,clock=time.time):
    retired=False
    for attempt in range(3):
        rows=inspect_staging(get)
        inventory=tag_inventory(rows)
        require(tag not in inventory,"Native MAX tag already exists; no duplicate publication")
        print("Private staging tag count: "+str(len(inventory)),flush=True)
        try:
            op=request(FUNCTIONS+"/versions",payload,label=CREATE_LABEL)
        except SystemExit as error:
            # Retry only an explicit HTTP 429 rejection, never an ambiguous
            # transport error or a failed operation with unknown outcome.
            if str(error)!=CREATE_LABEL+": HTTP 429" or attempt==2:
                raise
            if len(inventory)>=DEFAULT_TAG_QUOTA and not retired:
                retired=retire_one_expired_tag(request,get,rows,int(clock()*1000))
                require(retired,"Staging tag quota may be exhausted; no safely expired test tag available")
            else:
                print("Cloud rejected creation with HTTP 429; bounded retry without further tag removal",flush=True)
            sleep(10*(attempt+1))
            continue
        return wait(get,op)
    raise SystemExit("Native MAX version creation not confirmed")


def deploy_native(request,bundle,settings):
    get=lambda url:request(url,label="Read-only native MAX staging inspection")
    rows=inspect_staging(get)
    tag="native-max-"+unique_tag(settings).removeprefix("integrated-")
    require(not any(tag in v.get("tags",[]) for v in rows),"Native MAX tag already exists; use a new run")
    primary_secret=settings.get("RESERVE_MAIN_MAX_WEBHOOK_SECRET","")
    require(re.fullmatch(r"[A-Za-z0-9_-]{5,256}",primary_secret),"Primary recovery secret unavailable")
    expires=int(time.time()*1000)+14*60*1000
    env={"RESERVE_NATIVE_MAX_ATTACH":"1","RESERVE_STAGE_ONLY":"1","EMERGENCY_ENABLED":"0",
         "EMERGENCY_EXPECT_TEST":"1","RESERVE_NATIVE_MAX_EXPIRES":str(expires),
         **max_environment(settings)}
    require(bundle.is_file() and 0<bundle.stat().st_size<=500000,"Unexpected native MAX management bundle")
    v=create_native_version(request,get,{"functionId":FID,"runtime":"nodejs22",
        "entrypoint":"index.handler","description":"Disabled checkout staging native MAX "+settings["GITHUB_SHA"][:12],
        "resources":{"memory":"134217728"},"executionTimeout":"120s",
        "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,
        "logOptions":{"disabled":True},"tag":[tag]},tag)
    current=version(get,FID,tag)
    require(current.get("id")==v.get("id") and current.get("environment")==env and current.get("runtime")=="nodejs22"
            and current.get("entrypoint")=="index.handler" and not current.get("serviceAccountId")
            and not current.get("secrets") and private_access(get,FID),"Native MAX private manager configuration mismatch")
    print("Private disabled staging manager verified; no payment credentials, gateway or trigger references",flush=True)
    url="https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":tag,"integration":"raw"})
    def invoke(payload):
        raw=request(url,payload,label="Private native MAX management")
        try:
            result=json.loads(raw["body"])
            require(isinstance(result,dict),"Native MAX response invalid")
            if raw.get("statusCode")!=200:
                stage=result.get("stage")
                allowed=("guard","invalid_secret","identity_failed","invalid_inventory","unexpected_primary","unexpected_inventory","original_guard","primary_guard_failed","reserve_guard_failed","request_unconfirmed","http_failed","response_invalid")
                print("Private MAX verification rejected; stage="+(stage if isinstance(stage,str) and stage in allowed else "unconfirmed"),flush=True)
                raise SystemExit("Native MAX private invocation rejected")
            return result
        except (Exception,SystemExit):
            raise SystemExit("Native MAX management response unconfirmed") from None
    deadline=time.monotonic()+min(360,(expires-int(time.time()*1000))/1000-300)
    return run_attachment(invoke,primary_secret,deadline=deadline,report=lambda s:print(s,flush=True))
