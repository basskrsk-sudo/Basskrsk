"""Prepare the exact automatic QR router, with no live cutover.

The workflow can publish a PRIVATE, unreferenced candidate and create ONE
paused, single-calendar-date bootstrap timer. It never writes DNS, attaches
domains, changes gateway specs, starts a recurring timer, changes mode, sends
messages or creates payments. The old manual version remains pinned.
"""
import base64
import copy
import datetime as dt
import hashlib
import json
import re
import time
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode,urlsplit
from urllib.request import Request,build_opener,HTTPRedirectHandler
from urllib.error import HTTPError,URLError

from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,QR_HOST,PAY_HOST,cloud_list,by_name,private_access,version,spec,domains,valid_id
from reserve_integrated_deploy import RUNTIME,wait,require
from reserve_live_activation import versions,owner,timers,TRIGGERS
from reserve_manual_deploy import NAME as FUNCTION_NAME,TAG as MANUAL_TAG,DESCRIPTION as MANUAL_DESCRIPTION,EXT,NEW,OLD,HOOK,MAIN,PAY,extend,integration,same_spec,environment,safe_status,smoke_with_retry
from reserve_auto_stage_guard import NAME,PURPOSE,rule,matches,finite_single_cron,safe_references
from reserve_domain_readiness import dig,fqdn

LEGACY="тайга-корм.рф".encode("idna").decode("ascii")
MAIN_HOST=urlsplit(MAIN).hostname
NEW_HOST="qr."+MAIN_HOST
STATUS_PATH="/q/status"
PRODUCT="/q/p/TEST/item"
DEPLOYA_ORIGIN="https://hvostmarket-qr.deploya.online"

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def digest(value):
    return hashlib.sha256(json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(",",":")).encode()).hexdigest()

def release(settings):
    sha=settings.get("GITHUB_SHA","")
    require(bool(re.fullmatch(r"[a-f0-9]{40}",sha)),"Unexpected workflow SHA")
    return "auto-qr-v1-"+sha[:12],"Automatic QR candidate "+sha[:12]

def proposal(before,fid,tag):
    require(tag=="auto-qr-live-v1" or bool(re.fullmatch(r"auto-qr-v1-[a-f0-9]{12}",tag)),"Invalid candidate tag")
    require(same_spec(before,extend(before,fid,MANUAL_TAG)),"Existing manual gateway spec differs")
    out=copy.deepcopy(before)
    for p in NEW:
        for operation in out["paths"][p].values():
            operation[EXT]["tag"]=tag
    # Explicit read-only status route; use the exact existing trusted caller.
    status=copy.deepcopy(out["paths"]["/q"]["get"])
    status.pop("parameters",None)
    out["paths"][STATUS_PATH]={"get":status}
    require(set(out["paths"])==OLD|NEW|{STATUS_PATH},"Unexpected proposed route set")
    require(all(out["paths"][p]==before["paths"][p] for p in OLD),"Incident route changed")
    return out

def tag_capacity(rows,fid,new_tag,limit=10):
    require(bool(rows) and all(v.get("functionId")==fid and isinstance(v.get("tags",[]),list) for v in rows),"Invalid version inventory")
    tags=[t for v in rows for t in v.get("tags",[])]
    require(all(isinstance(t,str) and re.fullmatch(r"[$A-Za-z0-9_-]{1,63}",t) for t in tags) and len(tags)==len(set(tags)) and "$latest" in tags,"Ambiguous tag inventory")
    # Conservative: count $latest as well. Never remove any existing tag.
    return {"total":len(tags),"limitAssumed":limit,"freeForCandidate":new_tag in tags or len(tags)<limit,"candidateExists":new_tag in tags}

def dns_record(name,typ,lookup=dig):
    result=lookup(name,typ)
    if not result:return {"confirmed":False,"values":[],"ttl":None}
    values=result.get("values")
    require(isinstance(values,set),"Invalid DNS response")
    return {"confirmed":True,"values":sorted(values),"ttl":result.get("ttl")}

def dns_inventory(lookup=dig):
    out={}
    for root,name,typ,key in ((LEGACY,LEGACY,"A","oldA"),(MAIN_HOST,NEW_HOST,"CNAME","newCname")):
        ns=dns_record(root,"NS",lookup)
        public=dns_record(name,typ,lookup)
        auth=[]
        for server in ns["values"][:4]:
            row=lookup(name,typ,server)
            auth.append(None if row is None else sorted(row["values"]))
        agreement=ns["confirmed"] and 1<=len(ns["values"])<=4 and len(auth)==len(ns["values"]) and all(v is not None and v==auth[0] for v in auth)
        out[key]={"public":public,"authoritativeAgreement":agreement,"authoritative":auth[0] if agreement else []}
    out["oldPointsToDeploya"]=out["oldA"]["authoritativeAgreement"] and out["oldA"]["authoritative"]==["45.144.220.143"]
    out["newPointsToGateway"]=out["newCname"]["authoritativeAgreement"] and out["newCname"]["authoritative"]==[fqdn(QR_HOST)]
    return out

def public_probe(host,path,opener_factory=lambda:build_opener(NoRedirect)):
    # Fixed allowlist, no cookies/credentials, no redirects and bounded body.
    require(host in {MAIN_HOST,PAY_HOST,QR_HOST,LEGACY,NEW_HOST,"hvostmarket-qr.deploya.online"} and path in {"/","/api/checkout-health","/api/product-qr-route","/p/TEST/item",PRODUCT},"Unexpected probe URL")
    request=Request("https://"+host+path,method="GET",headers={"Accept":"application/json,text/html","Origin":DEPLOYA_ORIGIN,"Cache-Control":"no-cache","User-Agent":"HvostMarket-safe-qr-preflight/1"})
    try:
        with opener_factory().open(request,timeout=10) as r:
            raw=r.read(128001)
            status=r.status;headers=r.headers
    except HTTPError as e:
        status=e.code;headers=e.headers;raw=b""
    except (URLError,TimeoutError,OSError) as e:
        return {"tls":False,"http":None,"result":"unreachable"}
    if len(raw)>128000:return {"tls":True,"http":status,"result":"oversized"}
    result={"tls":True,"http":status,"result":"http","cors":headers.get("Access-Control-Allow-Origin") in ("*",DEPLOYA_ORIGIN)}
    loc=headers.get("Location")
    if loc:
        try:
            u=urlsplit(loc)
            result["redirect"]=("main" if u.scheme=="https" and u.hostname==MAIN_HOST else "reserve" if u.scheme=="https" and u.hostname==PAY_HOST else "other")
        except ValueError:result["redirect"]="other"
    if path in {"/api/checkout-health","/api/product-qr-route"} and status==200:
        try:data=json.loads(raw)
        except (ValueError,TypeError):data={}
        if not isinstance(data,dict):data={}
        if path=="/api/checkout-health":result["checkoutReady"]=data.get("status")=="ok" and data.get("code")=="ok"
        else:result["independentEnabled"]=data.get("independent") if type(data.get("independent")) is bool else None
    if host==PAY_HOST and path=="/" and status==200:
        body=raw.decode("utf-8","replace")
        result["reserveForm"]="Резервная оплата" in body and 'action="/pay"' in body and "ТЕСТОВЫЙ МАГАЗИН" not in body
    return result

def public_inventory(probe=public_probe):
    tasks={"mainCheckout":(MAIN_HOST,"/api/checkout-health"),"generatorFlag":(MAIN_HOST,"/api/product-qr-route"),
           "reserve":(PAY_HOST,"/"),"manualQr":(QR_HOST,PRODUCT),"legacy":(LEGACY,"/p/TEST/item"),
           "newQr":(NEW_HOST,PRODUCT),"deploya":("hvostmarket-qr.deploya.online","/p/TEST/item")}
    with ThreadPoolExecutor(max_workers=7) as pool:
        return dict(zip(tasks,pool.map(lambda x:probe(*x),tasks.values())))

def invoke(request,fid,tag,event):
    envelope=request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":tag,"integration":"raw"}),event,label="Private QR read-only invocation")
    require(isinstance(envelope,dict) and type(envelope.get("statusCode")) is int,"Unexpected function invocation envelope")
    return envelope

def object_body(envelope):
    try:body=json.loads(envelope["body"])
    except (KeyError,TypeError,ValueError):raise SystemExit("Private QR response invalid") from None
    require(envelope.get("statusCode")==200 and isinstance(body,dict) and body.get("ok") is True,"Private QR status unavailable")
    return body

def exact_manual(get,fid,env):
    v=version(get,fid,MANUAL_TAG)
    require(v.get("environment")==env and v.get("description")==MANUAL_DESCRIPTION and v.get("serviceAccountId")==RUNTIME and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and not v.get("secrets"),"Manual version not exactly verified")
    return v

def inventory(request,settings):
    get=lambda url:request(url,label="Read-only cloud inspection")
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),FUNCTION_NAME)
    require(f and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-qr-router" and private_access(get,f["id"]),"Existing private QR router not confirmed")
    fid=f["id"];g=get(GATEWAYS+"/"+QR_ID)
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST and not domains(g) and not g.get("attachedDomains"),"Unexpected QR gateway identity or attached domains")
    before=spec(get,g);caller=integration(before,fid)
    tag,description=release(settings);after=proposal(before,fid,tag)
    env=environment(get,settings)
    old=version(get,fid,"qr-redirect")
    require(old.get("environment")=={"RESERVE_QR_REDIRECT_ENABLED":"1"},"Original incident QR tag changed")
    manual=exact_manual(get,fid,env)
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(fid not in json.dumps(spec(get,other)),"Other gateway references QR router")
    ts=timers(get)
    require(safe_references(ts,fid,caller),"Unexpected active or foreign QR trigger")
    cap=tag_capacity(versions(get,fid),fid,tag)
    state=safe_status(object_body(invoke(request,fid,MANUAL_TAG,{"action":"reserve-manual-status"})))
    report={"readOnly":True,"liveRoutingChanged":False,"dnsChanged":False,"paymentsCreated":0,"functionId":fid,"gatewayId":QR_ID,
            "manualTag":MANUAL_TAG,"manualVersion":manual["id"],"incidentVersion":old["id"],"candidateTag":tag,
            "tagCapacity":cap,"manual":state,"bootstrapPaused":any(matches(t,fid,caller) for t in ts),
            "beforeSpecSha256":digest(before),"candidateSpecSha256":digest(after),"public":public_inventory(),"dns":dns_inventory()}
    return get,fid,g,caller,tag,description,env,before,after,old,manual,ts,state,report

def write_report(path,report):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(report,ensure_ascii=False,sort_keys=True,indent=2)+"\n")
    print("QR auto preparation: "+json.dumps(report,ensure_ascii=False,sort_keys=True),flush=True)

def paused_bootstrap(request,get,fid,caller,rows,now=None):
    existing=[t for t in rows if t.get("name")==NAME]
    require(len(existing)<=1 and safe_references(rows,fid,caller),"Unexpected bootstrap inventory")
    if existing:
        t=get(TRIGGERS+"/"+existing[0]["id"])
        require(matches(t,fid,caller),"Existing bootstrap is not the exact paused timer")
        return t
    cron=finite_single_cron(now or dt.datetime.now(dt.timezone.utc))
    wanted=rule(fid,caller,cron)
    t=wait(get,request(TRIGGERS,{"folderId":FOLDER,"name":NAME,
          "description":"Inactive QR candidate bootstrap: single calendar date, no production schedule",
          "labels":{"project":"hvostmarket","purpose":PURPOSE},"rule":wanted},label="Create one bounded QR bootstrap"))
    require(valid_id(t.get("id")),"Bootstrap trigger identity unavailable")
    path=TRIGGERS+"/"+t["id"];ident=t["id"]
    deadline=time.monotonic()+120
    while True:
        t=get(path)
        require(t.get("id")==ident and matches(t,fid,caller,False),"Bootstrap rule differs; no further writes")
        if t.get("status")=="PAUSED":break
        if t.get("status")=="ACTIVE":
            wait(get,request(path+":pause",{},label="Pause exact finite QR bootstrap"))
            break
        require(time.monotonic()<deadline,"Bootstrap not active; single-date schedule bounds calls")
        time.sleep(3)
    t=get(path)
    require(t.get("id")==ident and matches(t,fid,caller),"Bootstrap pause not confirmed; single-date schedule bounds calls")
    return t

def verify_candidate(get,fid,tag,description,env):
    v=version(get,fid,tag)
    require(v.get("environment")==env and v.get("description")==description and v.get("serviceAccountId")==RUNTIME and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and not v.get("secrets"),"Candidate configuration mismatch")
    return v

def prepare(request,bundle,settings,report_path):
    action=settings.get("AUTO_QR_ACTION","inspect")
    require(action in {"inspect","prepare"},"Unexpected QR action")
    get,fid,g,caller,tag,description,env,before,after,old,manual,ts,state,report=inventory(request,settings)
    write_report(report_path,report)
    if action=="inspect":return report
    require(settings.get("GITHUB_EVENT_NAME") in {"push","workflow_dispatch"},"Unexpected preparation event")
    require(state["mode"]=="force_main" and state["target"]=="main" and state["mainHealthy"] and state["reserveReady"],"Healthy manual main and reserve required; no cloud writes")
    require(report["tagCapacity"]["freeForCandidate"],"No spare version tag; no existing tags will be removed")
    require(report["public"]["mainCheckout"].get("checkoutReady") is True and report["public"]["reserve"].get("reserveForm") is True,"Public checkout readiness unconfirmed; no cloud writes")
    require(report["public"]["generatorFlag"].get("independentEnabled") is not True,"New generator must remain disabled before TLS and routing acceptance")
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Candidate bundle missing or oversized")
    require(spec(get,g)==before,"Gateway changed before prepare")
    trigger=paused_bootstrap(request,get,fid,caller,ts)
    report.update({"readOnly":False,"bootstrapPaused":True,"triggerId":trigger["id"],"stage":"paused_bootstrap"})
    write_report(report_path,report)
    newenv={**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":trigger["id"]}
    current=owner(versions(get,fid),tag)
    if current is None:
        require(tag_capacity(versions(get,fid),fid,tag)["freeForCandidate"],"Version tag quota changed")
        require(spec(get,g)==before and matches(get(TRIGGERS+"/"+trigger["id"]),fid,caller),"Gateway or paused bootstrap changed")
        published=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler",
            "description":description,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,
            "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":newenv,"logOptions":{"disabled":True},"tag":[tag]},label="Publish private unreferenced automatic QR candidate"))
        current=published.get("id")
    candidate=verify_candidate(get,fid,tag,description,newenv)
    require(candidate["id"]==current and private_access(get,fid),"Private candidate identity not verified")
    report.update({"candidateVersion":current,"stage":"candidate_published"})
    write_report(report_path,report)
    candidate_state=object_body(invoke(request,fid,tag,{"action":"reserve-auto-status"})).get("status",{})
    require(candidate_state.get("mode")==state["mode"] and candidate_state.get("revision")==state["revision"] and candidate_state.get("target")=="main","Candidate read-only live mode differs")
    r=invoke(request,fid,tag,{"httpMethod":"GET","path":PRODUCT,"queryStringParameters":{}})
    require(r.get("statusCode")==302 and r.get("headers",{}).get("Location")==MAIN+"/p/TEST/item","Candidate private QR main redirect failed")
    r=invoke(request,fid,tag,{"httpMethod":"POST","path":HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(r.get("statusCode")==401,"Candidate unsigned webhook not rejected")
    fresh=safe_status(object_body(invoke(request,fid,MANUAL_TAG,{"action":"reserve-manual-status"})))
    require((fresh["mode"],fresh["revision"])==(state["mode"],state["revision"]),"Live mode changed during prepare")
    require(spec(get,g)==before and not domains(get(GATEWAYS+"/"+QR_ID)),"Live gateway changed during prepare")
    require(version(get,fid,MANUAL_TAG)["id"]==manual["id"] and version(get,fid,"qr-redirect")["id"]==old["id"],"Pinned serving version changed")
    require(matches(get(TRIGGERS+"/"+trigger["id"]),fid,caller) and safe_references(timers(get),fid,caller),"Bootstrap no longer paused")
    smoke_with_retry("main")
    report.update({"stage":"private_candidate_ready","privateAcceptance":True,"permanentMonitorEnabled":False,"candidatePublic":False,
                   "liveRoutingChanged":False,"dnsChanged":False,"paymentsCreated":0})
    write_report(report_path,report)
    print("Prepared exact private candidate; bootstrap PAUSED, existing public QR routes unchanged. Actual minute trial, billing, TLS and explicit promotion still required.",flush=True)
    return report
