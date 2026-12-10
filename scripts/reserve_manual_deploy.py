"""Manual-only routing on the existing unattached QR gateway.
Preserves incident paths and primary bot subscription. No new resource or timer.
"""
import base64
import copy
import hashlib
import hmac
import json
import re
from urllib.parse import urlencode,urlsplit,parse_qs
from urllib.request import Request,build_opener,HTTPRedirectHandler
from urllib.error import HTTPError

from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,QR_HOST,BUCKET,YDB,YDB_ID,cloud_list,by_name,private_access,version,spec,domains,valid_id,public_state,http
from reserve_integrated_deploy import RUNTIME,max_environment,wait,require
from reserve_live_activation import versions,owner,timers

TAG="manual-qr-v1"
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


def extend(s,fid):
    caller=integration(s,fid)
    out=copy.deepcopy(s)
    for p in NEW:out["paths"].pop(p,None)
    def operation(path):
        params=[{"name":n,"in":"path","required":True,"schema":{"type":"string"}} for n in ("point","product")] if path=="/q/p/{point}/{product}" else []
        r={"responses":{str(k):{"description":v} for k,v in ((200,"Webhook"),(302,"Temporary redirect"),(400,"Invalid input"),(401,"Unauthorized"),(503,"Unavailable"))},EXT:{"type":"cloud_functions","function_id":fid,"tag":TAG,"service_account_id":caller,"payload_format_version":"1.0"}}
        if params:r["parameters"]=params
        return r
    for p in sorted(NEW):
        out["paths"][p]={k:operation(p) for k in (("post",) if p==HOOK else ("get","head"))}
    return out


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


def smoke(target):
    origin=PAY if target=="reserve" else MAIN
    for path,destination in (("/q","/"),("/q/p/TEST/TEST","/p/TEST/TEST"),("/q?ref=TEST&product=TEST","/p/TEST/TEST")):
        code,headers,_=http("https://"+QR_HOST+path)
        h={k.lower():v for k,v in headers.items()}
        require(code==302 and h.get("location")==origin+destination and "no-store" in h.get("cache-control",""),"Manual QR smoke failed")
    require(unauthorized()==401,"MAX receiver did not reject unsigned input")
    current=public_state(http)
    require(current.get("formAvailable") is True and len(current.get("qrRedirects",{}))==4 and all(current["qrRedirects"].values()),"Existing reserve checkout/QR smoke failed")
    print("New manual QR redirects, unsigned MAX rejection, existing four redirects and reserve form verified",flush=True)


def deploy(request,bundle,settings):
    action=settings.get("MANUAL_ACTION","deploy")
    require(action in ("deploy","status","reserve","main"),"Unexpected manual operation")
    require(action=="deploy" or settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch","Mode writes require explicit manual workflow")
    get=lambda url:request(url,label="Read-only manual router inspection")
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    require(f and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-qr-router" and private_access(get,f["id"]),"Existing private QR router not confirmed")
    fid=f["id"];g=get(GATEWAYS+"/"+QR_ID)
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST and not domains(g),"Unexpected QR gateway identity or attached domains")
    before=spec(get,g);after=extend(before,fid)
    require(set(before["paths"])==OLD or before==after,"Existing manual routes differ; no change")
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(fid not in json.dumps(spec(get,other)),"Other gateway references QR router")
    require(not any(fid in json.dumps(t) for t in timers(get)),"A trigger references QR router")
    old=version(get,fid,"qr-redirect")
    require(old.get("environment")=={"RESERVE_QR_REDIRECT_ENABLED":"1"},"Original QR runtime differs")
    existing=owner(versions(get,fid),TAG)
    env=environment(get,settings)
    if existing is None:
        require(action=="deploy" and set(before["paths"])==OLD and bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Manual release absent; run deploy first")
        v=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler","description":"Manual QR router v1","resources":{"memory":"268435456"},"executionTimeout":"28s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[TAG]},label="Create one manual-only QR version"))
        existing=v.get("id")
    current=version(get,fid,TAG)
    require(current.get("id")==existing and current.get("description")=="Manual QR router v1" and current.get("environment")==env and current.get("serviceAccountId")==RUNTIME and current.get("runtime")=="nodejs22" and current.get("entrypoint")=="index.handler" and not current.get("secrets") and private_access(get,fid) and version(get,fid,"qr-redirect")["id"]==old["id"],"Exact private manual version not verified")
    def invoke(payload):
        r=request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":TAG,"integration":"raw"}),payload,label="Private manual control")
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
    if set(before["paths"])==OLD:
        require(action=="deploy" and safe["target"]=="main","Initial manual router must default to main")
        require(spec(get,g)==before,"Gateway changed before update")
        try:
            wait(get,request(GATEWAYS+"/"+QR_ID,{"updateMask":"openapiSpec","openapiSpec":json.dumps(after,ensure_ascii=False)},label="Add only manual QR and authenticated MAX routes",method="PATCH"))
            require(spec(get,g)==after,"Manual gateway readback mismatch")
            smoke(safe["target"])
        except (Exception,SystemExit):
            if spec(get,g)==after:
                wait(get,request(GATEWAYS+"/"+QR_ID,{"updateMask":"openapiSpec","openapiSpec":json.dumps(before,ensure_ascii=False)},label="Restore previous exact QR spec",method="PATCH"))
                require(spec(get,g)==before,"QR rollback readback mismatch")
                print("Previous exact QR gateway restored",flush=True)
            raise
    else:
        require(spec(get,g)==after,"Manual gateway changed")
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
    smoke(safe["target"])
    require(not domains(get(GATEWAYS+"/"+QR_ID)),"QR domains changed")
    print("Manual QR ready: https://"+QR_HOST+"/q ; mode="+safe["target"]+"; legacy QR domains, reserve checkout and MAX subscriptions unchanged. Native MAX commands still require verified delivery.",flush=True)
