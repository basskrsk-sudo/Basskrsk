"""Explicit primary MAX migration using existing private disabled staging."""
import base64
import json
import re
import time
from urllib.parse import urlencode
from reserve_integrated_deploy import FID, max_environment, unique_tag, require
from reserve_rollout_preflight import FUNCTIONS, private_access, version
from reserve_native_max_deploy import create_native_version, inspect_staging

LEGACY={"https://"+h+"/api/max/webhook" for h in ("тайга-корм.рф","тайга-корм.рф".encode("idna").decode("ascii"))}
REQUIRED={"bot_started","message_created","message_callback"}
TRANSIENT={"identity_unavailable","inventory_unavailable","old_receiver_unconfirmed","new_receiver_unconfirmed","reserve_receiver_unconfirmed","request_unconfirmed"}
DIAGNOSTIC=TRANSIENT|{"invalid_secret","identity_mismatch","inventory_invalid","inventory_changed","configuration_guard","input_guard","deadline","migration_guard"}

class ReadOnlyUnavailable(Exception):
    pass

def safe_stage(value):
    return value if isinstance(value,str) and value in DIAGNOSTIC else "request_unconfirmed"

def preflight_snapshot(invoke,secret,sleep):
    for attempt in range(4):
        try:
            r=invoke({"action":"preflight","primarySecret":secret})
        except ReadOnlyUnavailable:
            if attempt==3:raise SystemExit("MAX preflight unavailable after four read-only attempts; no subscription writes") from None
            print("Read-only preflight temporarily unconfirmed; retry "+str(attempt+2)+"/4",flush=True)
            sleep(3*(attempt+1))
            continue
        # A returned but malformed or different snapshot is not a transport
        # failure. Refuse it instead of accepting a different inventory.
        return source_snapshot(r)
    raise SystemExit("MAX preflight unavailable; no subscription writes")

def source_snapshot(r):
    require(r.get("ok") is True and type(r.get("already")) is bool,"MAX preflight rejected")
    if r["already"]:return None
    o=r.get("original")
    require(isinstance(o,dict) and set(o)=={"primary","types"} and o["primary"] in LEGACY,"Original primary unconfirmed")
    t=o["types"]
    require(t is None or isinstance(t,list) and len(t)<=100 and all(isinstance(x,str) and re.fullmatch(r"[a-z_]{1,60}",x) for x in t) and t==sorted(set(t)) and REQUIRED.issubset(t),"Original events invalid")
    return o

def run(invoke,secret,action,sleep=time.sleep):
    require(action in ("preflight","migrate"),"Explicit action required")
    o=preflight_snapshot(invoke,secret,sleep)
    print("Authenticated receivers, bot identity and exact subscription inventory verified",flush=True)
    if o is None:
        print("Primary already on current domain; reserve verified",flush=True);return
    if action=="preflight":
        print("Read-only subscription preflight complete; no subscription writes",flush=True);return
    r=None
    try:
        r=invoke({"action":"migrate","primarySecret":secret,"original":o})
        require(type(r.get("attempted")) is bool,"Migration response unconfirmed")
    except (Exception,SystemExit):
        r=None
        print("Ambiguous invocation: allow bounded cloud call to terminate before reconciliation",flush=True)
        sleep(125)
    if r is not None and r["attempted"] is False:
        # No writes were attempted. Do not reconcile/restore from a potentially
        # stale snapshot, or issue another migration.
        if r.get("ok") is not True:
            raise SystemExit("Migration blocked before mutation: "+safe_stage(r.get("stage"))+"; no subscription writes")
        require(r.get("target") is True and r.get("restored") is False,"Already-migrated state unconfirmed")
        require(preflight_snapshot(invoke,secret,sleep) is None,"Already-migrated readback differs")
        print("Primary already moved; independent read-only confirmation passed",flush=True)
        return
    try:final=invoke({"action":"reconcile","primarySecret":secret,"original":o})
    except (Exception,SystemExit):
        raise SystemExit("MAX MIGRATION UNCONFIRMED: inspect subscriptions; do not change DNS or repeat blindly") from None
    if final.get("ok") is True and final.get("target") is True and final.get("restored") is False:
        print("Current domain and independent control verified; operator must verify actual ordinary MAX delivery",flush=True);return
    if final.get("restored") is True and final.get("target") is False:
        raise SystemExit("Migration rejected; previous primary and independent control restored and verified")
    raise SystemExit("MAX MIGRATION UNCONFIRMED: inspect subscriptions; do not change DNS or repeat blindly")

def deploy_migration(request,bundle,settings):
    action=settings.get("MIGRATION_ACTION")
    require(action in ("preflight","migrate"),"Explicit action required")
    get=lambda url:request(url,label="Read-only private staging inspection")
    rows=inspect_staging(get)
    tag="native-max-migrate-"+unique_tag(settings).removeprefix("integrated-")
    require(not any(tag in v.get("tags",[]) for v in rows),"Migration tag already exists")
    secret=settings.get("RESERVE_MAIN_MAX_WEBHOOK_SECRET","")
    require(re.fullmatch(r"[A-Za-z0-9_-]{5,256}",secret),"Primary recovery secret unavailable")
    expires=int(time.time()*1000)+14*60*1000
    env={"RESERVE_NATIVE_MAX_MIGRATE":"1","RESERVE_STAGE_ONLY":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_NATIVE_MAX_EXPIRES":str(expires),**max_environment(settings)}
    require(bundle.is_file() and 0<bundle.stat().st_size<=500000,"Unexpected migration bundle")
    v=create_native_version(request,get,{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":"Disabled checkout staging native MAX migration "+settings["GITHUB_SHA"][:12],"resources":{"memory":"134217728"},"executionTimeout":"120s","content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[tag]},tag)
    current=version(get,FID,tag)
    require(current.get("id")==v.get("id") and current.get("environment")==env and current.get("runtime")=="nodejs22" and current.get("entrypoint")=="index.handler" and not current.get("serviceAccountId") and not current.get("secrets") and private_access(get,FID),"Private manager configuration mismatch")
    print("Expiring private manager verified; no payment credentials, gateway or trigger references",flush=True)
    url="https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":tag,"integration":"raw"})
    def invoke(payload):
        readonly=payload["action"]=="preflight"
        try:
            raw=request(url,payload,label="Private MAX migration")
            r=json.loads(raw["body"])
            require(isinstance(r,dict),"Private migration response invalid")
        except (Exception,SystemExit):
            if readonly:raise ReadOnlyUnavailable("request_unconfirmed") from None
            raise SystemExit("Private migration response unconfirmed") from None
        if raw.get("statusCode")!=200:
            stage=safe_stage(r.get("stage"))
            print("Private MAX verification rejected; stage="+stage,flush=True)
            if readonly and stage in TRANSIENT:raise ReadOnlyUnavailable(stage)
            raise SystemExit("Private migration response rejected: "+stage)
        return r
    return run(invoke,secret,action)
