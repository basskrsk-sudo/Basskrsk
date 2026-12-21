"""Manual-only routing on the existing unattached QR gateway.
Preserves incident paths and primary bot subscription. No new resource or timer.
"""
import base64
import copy
import hashlib
import hmac
import json
import re
import time
from urllib.parse import urlencode,urlsplit,parse_qs
from urllib.request import Request,build_opener,HTTPRedirectHandler
from urllib.error import HTTPError

from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,QR_HOST,BUCKET,YDB,YDB_ID,cloud_list,by_name,private_access,version,spec,domains,valid_id,public_state,http
from reserve_integrated_deploy import RUNTIME,max_environment,wait,require
from reserve_live_activation import versions,owner,timers
from reserve_auto_stage_guard import safe_references

PREVIOUS_TAG="manual-qr-v2"
TAG="manual-qr-v4"
DESCRIPTION="Manual QR router v4"
NAME="hvostmarket-reserve-qr-router"
EXT="x-yc-apigateway-integration"
ANY="x-yc-apigateway-any-method"
MAIN="https://"+"хвостмаркет.рф".encode("idna").decode("ascii")
PAY="https://pay."+"хвостмаркет.рф".encode("idna").decode("ascii")
HOOK="/api/reserve-control/max-webhook"
NEW={"/q","/q/p/{point}/{product}",HOOK}
OLD={"/","/{rest+}"}


def integration(s,fid):
    require(set(s.get("paths",{})) in (OLD,OLD|NEW),"Unexpected QR gateway routes")
    callers=set()
    for path in OLD:
        route=s["paths"][path]
        require(isinstance(route,dict) and set(route)=={ANY},"Unexpected original QR operation")
        x=route[ANY].get(EXT,{})
        require(x.get("type")=="cloud_functions" and x.get("function_id")==fid and x.get("tag")=="qr-redirect" and valid_id(x.get("service_account_id")) and str(x.get("payload_format_version","1.0"))=="1.0","Original QR route not pinned")
        callers.add(x["service_account_id"])
    require(len(callers)==1,"Unexpected QR invoker")
    return next(iter(callers))


def extend(s,fid,tag=TAG):
    require(tag in (TAG,PREVIOUS_TAG),"Unexpected QR release tag")
    caller=integration(s,fid)
    out=copy.deepcopy(s)
    for p in NEW:out["paths"].pop(p,None)
    def operation(path):
        params=[{"name":n,"in":"path","required":True,"schema":{"type":"string"}} for n in ("point","product")] if path=="/q/p/{point}/{product}" else []
        r={"responses":{str(k):{"description":v} for k,v in ((200,"Webhook"),(302,"Temporary redirect"),(400,"Invalid input"),(401,"Unauthorized"),(503,"Unavailable"))},EXT:{"type":"cloud_functions","function_id":fid,"tag":tag,"service_account_id":caller,"payload_format_version":"1.0"}}
        if params:r["parameters"]=params
        return r
    for p in sorted(NEW):
        out["paths"][p]={k:operation(p) for k in (("post",) if p==HOOK else ("get","head"))}
    return out


PRODUCT_PATH="/q/p/{point}/{product}"


def normalize_path_parameter(v):
    # OAS 3.0 path parameters use simple serialization by default.
    # Preserve required=true, the string type, all constraints and extensions.
    # Never normalize unexpected names, locations, refs or non-string schemas.
    if v.get("in")!="path" or v.get("name") not in {"point","product"}:
        return
    if v.get("required") is not True:
        return
    schema=v.get("schema")
    if not isinstance(schema,dict) or schema.get("type")!="string":
        return
    if v.get("style")=="simple":
        v.pop("style")
    if v.get("explode") is False:
        v.pop("explode")
    # explode has no effect on a scalar; preserve non-default values anyway.
    for key in ("deprecated","allowReserved","allowEmptyValue"):
        if v.get(key) is False:
            v.pop(key)
    for key in ("nullable","readOnly","writeOnly","deprecated","uniqueItems"):
        if schema.get(key) is False:
            schema.pop(key)
    if type(schema.get("minLength")) is int and schema["minLength"]==0:
        schema.pop("minLength")
    if schema.get("format")=="":
        schema.pop("format")
    for key in ("title","description"):
        if isinstance(schema.get(key),str):
            schema.pop(key)


def parameter_shape(params):
    # Only the two public, fixed parameter names and a short allowlist of
    # structural field names are reported. Never print raw values or examples.
    if not isinstance(params,list):
        return {"list":False}
    rows=[]
    known={"name","in","required","schema","style","explode","deprecated","allowReserved",
           "allowEmptyValue","description","example","examples","content","$ref"}
    schema_known={"type","format","title","description","nullable","readOnly","writeOnly",
                  "deprecated","uniqueItems","minLength","maxLength","pattern","enum","default",
                  "additionalProperties","example","$ref","items"}
    for v in params[:4]:
        if not isinstance(v,dict):
            rows.append({"object":False})
            continue
        schema=v.get("schema")
        row={"name":v.get("name") if v.get("name") in ("point","product") else "unexpected",
             "path":v.get("in")=="path","required":v.get("required") is True,
             "fields":sorted(set(v)&known),"unknownFields":len(set(v)-known),
             "simple":v.get("style")=="simple","explodeFalse":v.get("explode") is False,
             "stringSchema":isinstance(schema,dict) and schema.get("type")=="string"}
        if isinstance(schema,dict):
            row["schemaFields"]=sorted(set(schema)&schema_known)
            row["unknownSchemaFields"]=len(set(schema)-schema_known)
            row["schemaEmptyFormat"]=schema.get("format")==""
        rows.append(row)
    return {"count":len(params),"rows":rows}


def normalized_spec(value):
    """Allow only non-runtime OpenAPI documentation and the v1 default."""
    out=copy.deepcopy(value)
    for path,route in out.get("paths",{}).items():
        if not isinstance(route,dict):
            continue
        for op in route.values():
            if not isinstance(op,dict) or not isinstance(op.get(EXT),dict):
                continue
            x=op[EXT]
            if str(x.get("payload_format_version","1.0"))=="1.0":
                x["payload_format_version"]="1.0"
            for key in ("summary","description","operationId"):
                if isinstance(op.get(key),str):
                    op.pop(key)
            # Do not discard headers, content, refs or other response semantics.
            responses=op.get("responses")
            if isinstance(responses,dict) and all(
                isinstance(k,str) and re.fullmatch(r"[1-5][0-9][0-9]|[1-5]XX|default",k)
                and isinstance(v,dict) and set(v)=={"description"} and isinstance(v["description"],str)
                for k,v in responses.items()
            ):
                op.pop("responses")
            params=op.get("parameters")
            if isinstance(params,list) and all(
                isinstance(v,dict) and isinstance(v.get("in"),str) and isinstance(v.get("name"),str)
                for v in params
            ):
                keys=[(v["in"],v["name"]) for v in params]
                if len(keys)==len(set(keys)):
                    for v in params:
                        if isinstance(v.get("description"),str):
                            v.pop("description")
                        if path==PRODUCT_PATH:
                            normalize_path_parameter(v)
                    op["parameters"]=sorted(params,key=lambda v:(v["in"],v["name"]))
    return out


def same_spec(actual,wanted):
    return normalized_spec(actual)==normalized_spec(wanted)


def report_difference(actual,wanted):
    # Fixed route/method labels and boolean field comparisons only; no raw spec.
    a,b=normalized_spec(actual),normalized_spec(wanted)
    ap,bp=a.get("paths",{}),b.get("paths",{})
    report={"sameRoot":{k:v for k,v in a.items() if k!="paths"}=={k:v for k,v in b.items() if k!="paths"},
            "unexpectedPathCount":len(set(ap)-set(bp)),"routes":{}}
    for path in sorted(OLD|NEW):
        x,y=ap.get(path),bp.get(path)
        row={"present":path in ap,"expected":path in bp,"equal":x==y}
        if isinstance(x,dict) and isinstance(y,dict):
            row["sameMethods"]=set(x)==set(y)
            row["methods"]={}
            for method in sorted({ANY,"get","head","post"}&set(y)):
                u,v=x.get(method),y[method]
                row["methods"][method]={"equal":u==v,
                    "sameFields":isinstance(u,dict) and set(u)==set(v),
                    "sameIntegration":isinstance(u,dict) and u.get(EXT)==v.get(EXT),
                    "sameParameters":isinstance(u,dict) and u.get("parameters")==v.get("parameters")}
                if path==PRODUCT_PATH and isinstance(u,dict) and u.get("parameters")!=v.get("parameters"):
                    row["methods"][method]["observedParameters"]=parameter_shape(actual["paths"][path][method].get("parameters"))
                    row["methods"][method]["expectedParameters"]=parameter_shape(wanted["paths"][path][method].get("parameters"))
        report["routes"][path]=row
    print("Manual gateway comparison: "+json.dumps(report,sort_keys=True),flush=True)


def await_spec(get,g,wanted,attempts=8,sleep=time.sleep):
    require(type(attempts) is int and 1<=attempts<=12,"Invalid readback limit")
    for n in range(attempts):
        actual=spec(get,g)
        if same_spec(actual,wanted):
            print("Manual gateway readback verified",flush=True)
            return actual
        if n+1<attempts:
            sleep(3)
    report_difference(actual,wanted)
    raise SystemExit("Manual gateway readback mismatch")


def environment(get,settings):
    db=get(YDB)
    require(db.get("id")==YDB_ID and db.get("folderId")==FOLDER and db.get("name")=="hvostmarket-reserve-events" and db.get("status")=="RUNNING" and "serverlessDatabase" in db,"Expected YDB unavailable")
    ep=urlsplit(db.get("endpoint",""));paths=parse_qs(ep.query).get("database",[])
    require(ep.scheme=="grpcs" and ep.netloc=="ydb.serverless.yandexcloud.net:2135" and len(paths)==1 and re.fullmatch(r"/ru-central1/[a-z0-9]{20}/"+YDB_ID,paths[0]),"Unexpected database endpoint")
    maxenv=max_environment(settings)
    secret=hmac.new(maxenv["EMERGENCY_MAX_BOT_TOKEN"].encode(),b"hvostmarket-reserve-manual-webhook-v1",hashlib.sha256).hexdigest()
    return {"RESERVE_MANUAL_ROUTER":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_YDB_ENDPOINT":"grpcs://"+ep.netloc,"RESERVE_YDB_DATABASE":paths[0],"RESERVE_CATALOG_BUCKET":BUCKET,"RESERVE_MANUAL_SECRET":secret,**maxenv}


def safe_status(r):
    s=r.get("status")
    require(isinstance(s,dict) and s.get("mode") in ("auto","force_main","force_reserve") and type(s.get("revision")) is int and s["revision"]>=0 and s.get("target")==("reserve" if s["mode"]=="force_reserve" else "main") and s.get("main") in ("healthy","down","uncertain") and all(type(s.get(k)) is bool for k in ("reserveReady","mainHealthy","catalog","maintenance")) and s.get("manualOnly") is True,"Unexpected manual status")
    checks=s.get("checks")
    require(isinstance(checks,dict) and set(checks)=={"live","health","checkout","reserve"} and all(v in ("ok","down","unknown") for v in checks.values()),"Unexpected probe report")
    return {k:s[k] for k in ("mode","revision","target","main","mainHealthy","reserveReady","catalog","maintenance","checks")}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None


def unauthorized():
    req=Request("https://"+QR_HOST+HOOK,data=b'{}',headers={"Content-Type":"application/json"},method="POST")
    try:
        with build_opener(NoRedirect).open(req,timeout=15) as r:return r.status
    except HTTPError as e:return e.code


def subscription_summary(value):
    require(isinstance(value,dict) and isinstance(value.get("subscriptions"),list)
            and len(value["subscriptions"])<=100,"Unexpected MAX subscription list")
    rows=value["subscriptions"]
    require(all(isinstance(r,dict) and isinstance(r.get("url"),str)
                and (r.get("update_types") is None or
                     isinstance(r["update_types"],list) and all(isinstance(t,str) for t in r["update_types"]))
                for r in rows),"Unexpected MAX subscription entries")
    matches=[r for r in rows if r["url"]=="https://"+QR_HOST+HOOK]
    require(len(matches)<=1,"Duplicate manual MAX subscription")
    types=matches[0].get("update_types") if matches else None
    return {"count":len(rows),"manualPresent":bool(matches),
            "messageCreated":None if types is None else "message_created" in types,
            "messageCallback":None if types is None else "message_callback" in types,
            "changed":False}


def inspect_max_subscriptions(token):
    try:
        req=Request("https://platform-api2.max.ru/subscriptions",headers={"Authorization":token,"Accept":"application/json"})
        with build_opener(NoRedirect).open(req,timeout=10) as r:
            raw=r.read(65537)
        require(len(raw)<=65536,"MAX subscription response too large")
        result=subscription_summary(json.loads(raw))
        print("MAX subscription inventory: "+json.dumps(result,sort_keys=True),flush=True)
    except (Exception,SystemExit):
        print("MAX subscription inventory unavailable; no subscriptions changed",flush=True)


def inspect_primary():
    # Read-only probes of the fixed direct origin. Report only fixed codes,
    # never response payloads, headers, arbitrary strings or customer data.
    direct="https://tajga-basskrsk.msk1.amvera.tech"
    allowed_codes={"ok","no_stock","sample_changed","invalid_price","pricing_mismatch",
                   "receipt_mismatch","db_read_error","timeout","payment_not_configured"}
    def label(value,allowed):
        return value if isinstance(value,str) and value in allowed else "other"
    report={}
    for path in ("/api/live","/api/health","/api/checkout-health"):
        row={"http":None}
        try:
            req=Request(direct+path,headers={"Accept":"application/json","Cache-Control":"no-cache"})
            try:
                with build_opener(NoRedirect).open(req,timeout=8) as r:
                    row["http"]=r.status
                    raw=r.read(131073)
            except HTTPError as e:
                row["http"]=e.code
                raw=e.read(131073)
            if len(raw)<=131072:
                data=json.loads(raw)
                if isinstance(data,dict):
                    row["status"]=label(data.get("status"),{"ok","degraded","error","healthy"})
                    row["code"]=label(data.get("code"),allowed_codes)
                    checks=data.get("checks")
                    if isinstance(checks,dict):
                        for key in ("database","storage"):
                            row[key]=label(checks.get(key),{"ok","error","degraded"})
                    else:
                        row["hasChecks"]=False
        except (Exception,SystemExit):
            row["jsonVerified"]=False
        report[path]=row
    print("Direct main health inventory: "+json.dumps(report,sort_keys=True),flush=True)


PROBE_CODES={"ok","form_available","http_5xx","unexpected_http","unexpected_form","invalid_json",
    "unexpected_live","database_or_storage","unexpected_health","unexpected_checkout","timeout",
    "request_failed","no_stock","sample_changed","invalid_price","pricing_mismatch","receipt_mismatch",
    "db_read_error","payment_not_configured","unknown"}
DRILL_FLAGS=("reserveReady","mainUnavailableRejected","initial","reserveRedirect","mainRedirect","trackingRedirect","staleRejected","cleanup")


def safe_cloud_inventory(value):
    unavailable={"available":False,"reason":"unconfirmed","changed":False}
    if not isinstance(value,dict) or value.get("changed") is not False:
        return unavailable
    if value.get("available") is not True:
        reason=value.get("reason")
        out={**unavailable,"reason":reason if reason in ("timeout","http","unconfirmed") else "unconfirmed"}
        if type(value.get("http")) is int and 100<=value["http"]<=599:
            out["http"]=value["http"]
        return out
    if (type(value.get("count")) is not int or not 0<=value["count"]<=100
        or type(value.get("otherCount")) is not int or not 0<=value["otherCount"]<=value["count"]
        or value.get("primaryKind") not in ("current_domain","legacy_domain","amvera_origin","ambiguous","absent")
        or any(type(value.get(k)) is not bool for k in ("primaryEvents","manualPresent","manualEvents"))):
        return unavailable
    return {k:value[k] for k in ("available","count","primaryKind","primaryEvents","manualPresent","manualEvents","otherCount","changed")}


def primary_rollback_preflight(inventory,settings,opener_factory=lambda:build_opener(NoRedirect)):
    # No subscription mutation. The secret never enters the cloud function,
    # URL, result, or logs. Only the known authenticated primary no-op.
    hosts={"current_domain":"хвостмаркет.рф","legacy_domain":"тайга-корм.рф",
           "amvera_origin":"tajga-basskrsk.msk1.amvera.tech"}
    secret=settings.get("RESERVE_MAIN_MAX_WEBHOOK_SECRET","")
    configured=isinstance(secret,str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{5,256}",secret))
    out={"secretConfigured":configured,"verified":False,"changed":False}
    kind=inventory.get("primaryKind")
    if (not configured or not inventory.get("available") or kind not in hosts
        or inventory.get("primaryEvents") is not True or inventory.get("otherCount")!=0):
        return out
    url="https://"+hosts[kind].encode("idna").decode("ascii")+"/api/max/webhook"
    try:
        req=Request(url,data=b'{"update_type":"reserve_subscription_preflight_noop"}',
                    headers={"X-Max-Bot-Api-Secret":secret,"Content-Type":"application/json"},method="POST")
        with opener_factory().open(req,timeout=10) as r:
            raw=r.read(2049)
            out["verified"]=r.status==200 and len(raw)<=2048 and json.loads(raw).get("ok") is True
    except Exception:
        pass
    return out


def verify_drill(envelope):
    r=envelope.get("report",{})
    require(isinstance(r,dict),"Invalid isolated manual report")
    safe={k:r.get(k) is True for k in ("ok","test",*DRILL_FLAGS)}
    # A primary outage is real, not a successful live health check. An
    # isolated simulated recovery is allowed only with an explicit false
    # mainReady measurement and a true simulation flag (or the converse).
    safe["mainReady"]=r.get("mainReady") is True
    safe["mainRecoverySimulated"]=r.get("mainRecoverySimulated") is True
    safe["recoveryEvidenceValid"]=(type(r.get("mainReady")) is bool and type(r.get("mainRecoverySimulated")) is bool
                                   and r["mainRecoverySimulated"] is (not r["mainReady"]))
    safe["liveRoutingUnchanged"]=r.get("liveRoutingChanged") is False
    safe["noRealPayments"]=type(r.get("realPayments")) is int and r["realPayments"]==0
    safe["noRealMessages"]=type(r.get("realMessages")) is int and r["realMessages"]==0
    if r.get("stage") in ("open","readiness","initial","reserve","main_guard","main","done","cleanup"):
        safe["stage"]=r["stage"]
    codes=r.get("probeCodes")
    if isinstance(codes,dict):
        safe["probeCodes"]={k:codes[k] for k in ("live","health","checkout","reserve")
                            if isinstance(codes.get(k),str) and codes[k] in PROBE_CODES}
    print("Isolated manual mode acceptance: "+json.dumps(safe,sort_keys=True),flush=True)
    require(all(safe[k] is True for k in ("ok","test",*DRILL_FLAGS,"recoveryEvidenceValid","liveRoutingUnchanged","noRealPayments","noRealMessages")),
            "Isolated acceptance not confirmed; prior serving routes unchanged")


def smoke(target,tracking=True):
    origin=PAY if target=="reserve" else MAIN
    paths=[("/q","/"),("/q/p/TEST/TEST","/p/TEST/TEST"),("/q?ref=TEST&product=TEST","/p/TEST/TEST")]
    if tracking:
        paths.extend([("/q?utm_source=chatgpt.com","/"),
                      ("/q/p/TEST/TEST?utm_source=chatgpt.com","/p/TEST/TEST"),
                      ("/q?ref=TEST&product=TEST&utm_source=chatgpt.com","/p/TEST/TEST")])
    for path,destination in paths:
        code,headers,_=http("https://"+QR_HOST+path)
        h={k.lower():v for k,v in headers.items()}
        ok=code==302 and h.get("location")==origin+destination and "no-store" in h.get("cache-control","")
        print("Manual QR probe: "+json.dumps({"path":path,"http":code,"expectedRedirect":ok}),flush=True)
        require(ok,"Manual QR smoke failed")
    if tracking:
        code,headers,_=http("https://"+QR_HOST+"/q?utm_source=chatgpt.com&unexpected=TEST")
        print("Unexpected query still rejected: "+str(code),flush=True)
        require(code in (400,503) and not any(k.lower()=="location" for k in headers),"Unexpected query accepted")
    code=unauthorized()
    print("Unsigned MAX probe HTTP: "+str(code),flush=True)
    require(code==401,"MAX receiver did not reject unsigned input")
    current=public_state(http)
    print("Legacy smoke: "+json.dumps(current,sort_keys=True),flush=True)
    require(current.get("formAvailable") is True and len(current.get("qrRedirects",{}))==4 and all(current["qrRedirects"].values()),"Existing reserve checkout/QR smoke failed")
    print("New manual QR redirects, unsigned MAX rejection, existing four redirects and reserve form verified",flush=True)


def smoke_with_retry(target,attempts=4,sleep=time.sleep,tracking=True):
    for n in range(attempts):
        try:
            smoke(target,tracking=tracking)
            return
        except (Exception,SystemExit):
            if n+1==attempts:
                raise
            sleep(4)


def deploy(request,bundle,settings):
    action=settings.get("MANUAL_ACTION","deploy")
    require(action in ("deploy","status","reserve","main"),"Unexpected manual operation")
    require(action in ("deploy","status") or settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Mode writes require explicit manual workflow")
    get=lambda url:request(url,label="Read-only manual router inspection")
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    require(f and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-qr-router" and private_access(get,f["id"]),"Existing private QR router not confirmed")
    fid=f["id"];g=get(GATEWAYS+"/"+QR_ID)
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST,"Unexpected QR gateway identity")
    before=spec(get,g)
    if "/q/status" in before.get("paths",{}):
        # The serving automatic controller is not an outdated manual spec.
        # Its independent verifier reconstructs the exact known gateway,
        # pinned version and active timer before any owner operation.
        from reserve_active_manual import operate
        return operate(request,settings)
    require(not domains(g),"Unexpected legacy manual gateway domains")
    after=extend(before,fid)
    initial=set(before["paths"])==OLD
    previous=not initial and same_spec(before,extend(before,fid,PREVIOUS_TAG))
    current_routes=not initial and same_spec(before,after)
    if not (initial or previous or current_routes):
        report_difference(before,after)
        raise SystemExit("Existing manual routes differ; no change")
    require(current_routes or action=="deploy","Publish verified manual release before mode changes")
    env=environment(get,settings)
    inspect_primary()
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(fid not in json.dumps(spec(get,other)),"Other gateway references QR router")
    require(safe_references(timers(get),fid,integration(before,fid)),"Unexpected or active trigger references QR router")
    old=version(get,fid,"qr-redirect")
    require(old.get("environment")=={"RESERVE_QR_REDIRECT_ENABLED":"1"},"Original QR runtime differs")
    def verified_release(tag,description):
        release=version(get,fid,tag)
        require(release.get("description")==description and release.get("environment")==env
            and release.get("serviceAccountId")==RUNTIME and release.get("runtime")=="nodejs22"
            and release.get("entrypoint")=="index.handler" and not release.get("secrets"),"Exact private manual version not verified")
        return release
    previous_release=verified_release(PREVIOUS_TAG,"Manual QR router v2") if previous else None
    existing=owner(versions(get,fid),TAG)
    if existing is None:
        require(action=="deploy" and (initial or previous) and bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Manual release absent; run deploy first")
        require(spec(get,g)==before,"Gateway changed before publication")
        v=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler","description":DESCRIPTION,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[TAG]},label="Create candidate manual QR v4; keep serving tags pinned"))
        existing=v.get("id")
    current=verified_release(TAG,DESCRIPTION)
    require(current.get("id")==existing and private_access(get,fid) and version(get,fid,"qr-redirect")["id"]==old["id"],"Exact private manual version not verified")
    if previous:
        require(version(get,fid,PREVIOUS_TAG)["id"]==previous_release["id"],"Serving manual tag changed")
    def invoke(payload,tag=TAG):
        require(tag in (TAG,PREVIOUS_TAG),"Unexpected manual invocation tag")
        r=request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":tag,"integration":"raw"}),payload,label="Private manual control")
        try:
            body=json.loads(r["body"])
            require(r.get("statusCode")==200 and body.get("ok") is True and body.get("oldQrSwitches") is False,"Manual control response not confirmed")
            return body
        except (KeyError,ValueError,TypeError):
            raise SystemExit("Invalid manual control response") from None
    status=invoke({"action":"reserve-manual-status"})
    safe=safe_status(status)
    print("Manual router status: "+json.dumps({**safe,"maxIdentity":status.get("maxIdentity") is True,"oldQrSwitches":False},sort_keys=True),flush=True)
    require(status.get("maxIdentity") is True,"Existing MAX identity not verified")
    inventory=safe_cloud_inventory(status.get("maxInventory"))
    print("Cloud MAX subscription inventory: "+json.dumps(inventory,sort_keys=True),flush=True)
    print("Primary MAX rollback preflight: "+json.dumps(primary_rollback_preflight(inventory,settings),sort_keys=True),flush=True)
    if not current_routes:
        require(action=="deploy","Only deploy may upgrade manual routing")
        if initial:
            require(safe["target"]=="main","Initial manual router must default to main")
        if previous:
            prior=safe_status(invoke({"action":"reserve-manual-status"},PREVIOUS_TAG))
            require((prior["mode"],prior["revision"])==(safe["mode"],safe["revision"]),"Manual state changed concurrently")
            smoke_with_retry(prior["target"],tracking=False)
        # Real reserve readiness is mandatory. Primary recovery may be
        # simulated only in the isolated test namespace and must be labeled.
        # Retry only a cleanly completed, isolated readiness refusal.
        for attempt in range(3):
            result=invoke({"action":"reserve-manual-acceptance"})
            try:
                verify_drill(result)
                break
            except SystemExit:
                r=result.get("report",{})
                if (attempt==2 or r.get("stage")!="readiness" or r.get("cleanup") is not True
                    or r.get("test") is not True or r.get("liveRoutingChanged") is not False
                    or type(r.get("realPayments")) is not int or r["realPayments"]!=0
                    or type(r.get("realMessages")) is not int or r["realMessages"]!=0):
                    raise
                print("Isolated readiness temporarily unconfirmed; retry without live change",flush=True)
                time.sleep(5)
        recheck=safe_status(invoke({"action":"reserve-manual-status"}))
        require((recheck["mode"],recheck["revision"])==(safe["mode"],safe["revision"]),"Live mode changed during isolated acceptance")
        require(spec(get,g)==before,"Gateway changed before update")
        try:
            wait(get,request(GATEWAYS+"/"+QR_ID,{"updateMask":"openapiSpec","openapiSpec":json.dumps(after,ensure_ascii=False)},label="Switch only independent QR and MAX routes to verified candidate",method="PATCH"))
            await_spec(get,g,after)
            smoke_with_retry(safe["target"])
        except (Exception,SystemExit):
            if same_spec(spec(get,g),after):
                wait(get,request(GATEWAYS+"/"+QR_ID,{"updateMask":"openapiSpec","openapiSpec":json.dumps(before,ensure_ascii=False)},label="Restore previous exact QR spec",method="PATCH"))
                await_spec(get,g,before)
                print("Previous exact QR gateway restored",flush=True)
            raise
    else:
        await_spec(get,g,after)
    if action in ("reserve","main"):
        wanted="force_reserve" if action=="reserve" else "force_main"
        # Verify current path before mode change, then exact revision CAS.
        smoke(safe["target"])
        reply=invoke({"action":"reserve-manual-set","mode":wanted,"revision":safe["revision"]})
        result=reply.get("result",{})
        require(result.get("reason") in ("saved","already") and result.get("status",{}).get("mode")==wanted,"Mode not changed: target readiness or concurrent revision not verified")
        safe=safe_status(invoke({"action":"reserve-manual-status"}))
        require(safe["mode"]==wanted,"Manual mode readback differs")
        print("Manual mode committed and read back: "+wanted,flush=True)
    smoke_with_retry(safe["target"])
    require(not domains(get(GATEWAYS+"/"+QR_ID)),"QR domains changed")
    print("Manual QR ready: https://"+QR_HOST+"/q ; mode="+safe["target"]+"; verified release="+TAG+"; legacy QR domains, reserve checkout and MAX subscriptions unchanged. Existing MAX subscriptions preserved; native delivery is independently verified by the operator.",flush=True)
