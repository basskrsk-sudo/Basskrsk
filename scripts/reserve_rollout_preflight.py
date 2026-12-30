"""Read-only inventory of the live reserve checkout. Never log raw API data."""
import base64
import datetime as dt
import json
import re
import urllib.error
import urllib.parse as u
import urllib.request as req

from reserve_catalog_sync import META, OBJECT, BUCKET, bucket_privacy_issue, transport as catalog_transport

FOLDER = "b1ga2ubagm7oghmjb5i1"
FUNCTIONS = "https://serverless-functions.api.cloud.yandex.net/functions/v1"
GATEWAYS = "https://serverless-apigateway.api.cloud.yandex.net/apigateways/v1/apigateways"
RM = "https://resource-manager.api.cloud.yandex.net/resource-manager/v1"
ORG = "https://organization-manager.api.cloud.yandex.net/organization-manager/v1/organizations/"
YDB_ID = "etn61avdo771bma82st2"
YDB = "https://ydb.api.cloud.yandex.net/ydb/v1/databases/" + YDB_ID
PAY_HOST = "pay." + "хвостмаркет.рф".encode("idna").decode("ascii")
DIRECT_PAY_ID = "d5d5naouddt051botnm9"
DIRECT_PAY_HOST = DIRECT_PAY_ID + ".kocrdvxt.apigw.yandexcloud.net"
MAIN_HOSTS = {s.encode("idna").decode("ascii") for s in ("хвостмаркет.рф","тайга-корм.рф")}
QR_ID = "d5dq1bmrrc88057n5bub"
QR_HOST = QR_ID + ".wnq2w1o5.apigw.yandexcloud.net"
ROLLBACK = "rollback-before-qr-fix"
SHOP = "1409606"
SOURCE = "hvostmarket_emergency_v2"
ROUTES = {"/":"get","/point/{point}":"get","/p/{point}/{product}":"get","/pay":"post","/return":"get","/payment-notify":"post"}
MAX_BODY = 2 * 1024 * 1024


class Incomplete(Exception):
    pass


class NoRedirect(req.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def require(condition):
    if not condition:
        raise Incomplete()


def valid_id(v):
    return isinstance(v,str) and bool(re.fullmatch(r"[a-z0-9]{20}",v))


def idna(host):
    try:
        return host.encode("idna").decode("ascii").lower()
    except Exception:
        return ""


def object_list(result, key):
    rows = result.get(key)
    require(not result.get("nextPageToken") and isinstance(rows,list) and len(rows)<=100)
    require(all(isinstance(x,dict) for x in rows))
    return rows


def by_name(rows,name):
    matches=[r for r in rows if r.get("name")==name]
    require(len(matches)<=1)
    if not matches:
        return None
    row=matches[0]
    require(row.get("folderId")==FOLDER and valid_id(row.get("id")))
    return row


def http(url,shop=None,secret=None):
    """GET only; no redirects; credentials only to the approved YooKassa endpoint."""
    p=u.urlsplit(url)
    require(p.scheme=="https" and not p.username and not p.password and not p.port and not p.fragment)
    headers={"Accept":"application/json" if shop else "text/html","Cache-Control":"no-cache"}
    if shop is not None:
        require(p.hostname=="api.yookassa.ru" and p.path=="/v3/payments" and shop==SHOP and isinstance(secret,str) and re.fullmatch(r"live_[A-Za-z0-9_-]+",secret))
        headers["Authorization"]="Basic "+base64.b64encode((shop+":"+secret).encode()).decode()
    else:
        require(p.hostname in {PAY_HOST,QR_HOST,DIRECT_PAY_HOST} and secret is None)
    request=req.Request(url,method="GET",headers=headers)
    try:
        with req.build_opener(NoRedirect()).open(request,timeout=12) as r:
            raw=r.read(MAX_BODY+1)
            require(len(raw)<=MAX_BODY)
            return r.status,dict(r.headers.items()),raw
    except urllib.error.HTTPError as e:
        return e.code,dict(e.headers.items()),b""


def storage_get(url,iam):
    return catalog_transport("GET",url,iam)


def cloud_list(get,base,key):
    return object_list(get(base+"?"+u.urlencode({"folderId":FOLDER,"pageSize":"100"})),key)


def access_rows(result):
    # Protobuf JSON may omit an empty repeated field; only a successful,
    # non-paginated response with the expected schema counts as empty.
    require(isinstance(result,dict) and not (set(result)-{"accessBindings","nextPageToken"}))
    rows=object_list({"accessBindings":result.get("accessBindings",[]),"nextPageToken":result.get("nextPageToken")},"accessBindings")
    for binding in rows:
        subject=binding.get("subject")
        require(isinstance(subject,dict) and isinstance(subject.get("id"),str) and bool(subject["id"]) and isinstance(subject.get("type"),str) and bool(subject["type"]) and isinstance(binding.get("roleId"),str) and bool(binding["roleId"]))
    return rows


def scope_private(result,direct=False):
    for binding in access_rows(result):
        subject=binding["subject"]
        if subject["id"] in {"allUsers","allAuthenticatedUsers"} or (direct and subject["type"]=="system"):
            return False
    return True


def access_report(get,fid):
    scopes={}
    try:
        folder=get(RM+"/folders/"+FOLDER)
        require(folder.get("id")==FOLDER and valid_id(folder.get("cloudId")))
        cloud=get(RM+"/clouds/"+folder["cloudId"])
        require(cloud.get("id")==folder["cloudId"] and valid_id(cloud.get("organizationId")))
        paths=[("function",FUNCTIONS+"/functions/"+fid),("folder",RM+"/folders/"+FOLDER),("cloud",RM+"/clouds/"+cloud["id"]),("organization",ORG+cloud["organizationId"])]
    except (Exception,SystemExit):
        return {"private":False,"scopes":{"identity":"unavailable_or_invalid"}}
    for label,path in paths:
        try:
            scopes[label]="private" if scope_private(get(path+":listAccessBindings?pageSize=100"),label=="function") else "public_or_broad"
        except (Exception,SystemExit) as e:
            m=re.fullmatch(r"Read-only cloud inspection: HTTP (401|403|404|429|5[0-9]{2})",str(e))
            scopes[label]="http_"+m.group(1) if m else "unavailable_or_invalid"
    return {"private":all(x=="private" for x in scopes.values()),"scopes":scopes}


def private_access(get,fid):
    return access_report(get,fid)["private"]


def version(get,fid,tag):
    require(valid_id(fid) and isinstance(tag,str) and re.fullmatch(r"[$A-Za-z0-9_-]{1,63}",tag))
    v=get(FUNCTIONS+"/versions:byTag?"+u.urlencode({"functionId":fid,"tag":tag}))
    require(v.get("functionId")==fid and valid_id(v.get("id")) and v.get("status")=="ACTIVE" and tag in v.get("tags",[]) and isinstance(v.get("environment"),dict))
    return v


def domains(gateway):
    values=gateway.get("attachedDomains",[])
    require(isinstance(values,list) and all(isinstance(d,dict) and isinstance(d.get("domain"),str) for d in values))
    return {idna(d["domain"]) for d in values if d.get("enabled") is True}


def checkout_gateway(gateways):
    rows=[g for g in gateways if PAY_HOST in domains(g)]
    require(len(rows)<=1)
    if not rows:
        return None
    row=rows[0]
    require(row.get("folderId")==FOLDER and valid_id(row.get("id")))
    return row


def spec(get,gateway):
    response=get(GATEWAYS+"/"+gateway["id"]+":spec?format=JSON")
    require(response.get("apiGatewayId")==gateway["id"] and isinstance(response.get("openapiSpec"),str))
    obj=json.loads(response["openapiSpec"])
    require(isinstance(obj,dict) and isinstance(obj.get("paths"),dict))
    return obj


def route_info(s,fid):
    root=s.get("x-yc-apigateway",{})
    require(isinstance(root,dict))
    default=root.get("service_account_id",root.get("serviceAccountId"))
    found={}
    detail={}
    for path,method in ROUTES.items():
        op=s["paths"].get(path)
        if not isinstance(op,dict):
            detail[path]="missing_path"
            continue
        op=op.get(method) or op.get("x-yc-apigateway-any-method")
        if not isinstance(op,dict):
            detail[path]="missing_method"
            continue
        x=op.get("x-yc-apigateway-integration")
        if not isinstance(x,dict) or x.get("type")!="cloud_functions" or x.get("function_id")!=fid:
            detail[path]="unexpected_integration"
            continue
        tag=x.get("tag","$latest")
        caller=x.get("service_account_id",default)
        if not isinstance(tag,str) or not re.fullmatch(r"[$A-Za-z0-9_-]{1,63}",tag):
            detail[path]="invalid_tag"
            continue
        if not valid_id(caller):
            detail[path]="invalid_invoker"
            continue
        detail[path]="matched"
        found[path]=(tag,caller)
    tags={x[0] for x in found.values()}
    callers={x[1] for x in found.values()}
    single=len(tags)==1 and len(found)==len(ROUTES)
    # Read-only inspection of the five buyer-facing routes is useful even
    # before the payment callback is installed. Never mark rollout complete.
    core=set(ROUTES)-{"/payment-notify"}
    core_verified=core<=set(found) and len({found[p] for p in core})==1
    core_tag=found["/"][0] if core_verified else None
    return {"matched":len(found),"required":len(ROUTES),"unexpectedPaths":len(set(s["paths"])-set(ROUTES)),
            "routes":detail,"singleVersion":single,"singleInvoker":len(callers)==1 and len(found)==len(ROUTES),
            "coreVersionVerified":core_verified,"usesLatest":tags=={"$latest"} and single,
            "coreUsesLatest":core_tag=="$latest"},core_tag


def reviewed_checkout_tag(tag):
    # Local import keeps the read-only inventory independent at load time.
    # Return only known public release labels, never arbitrary cloud values.
    from reserve_scanner_release import TAGS
    return tag if tag in TAGS else "unrecognized"


def alias(env,keys):
    values={env[k] for k in keys if isinstance(env.get(k),str) and env[k]}
    return next(iter(values)) if len(values)==1 else None


def creds(env):
    shop=alias(env,("YOOKASSA_SHOP_ID","YUKASSA_SHOP_ID","EMERGENCY_SHOP_ID"))
    secret=alias(env,("YOOKASSA_SECRET_KEY","YUKASSA_SECRET_KEY","EMERGENCY_SECRET_KEY"))
    return (shop,secret) if shop==SHOP and isinstance(secret,str) and re.fullmatch(r"live_[A-Za-z0-9_-]+",secret) else None


def signing(env):
    k=env.get("EMERGENCY_SIGNING_KEY")
    return k if isinstance(k,str) and re.fullmatch(r"[0-9a-fA-F]{64,}",k) else None


def origin_ok(env):
    try:
        p=u.urlsplit(env.get("EMERGENCY_BASE_URL",""))
        return p.scheme=="https" and idna(p.hostname)==PAY_HOST and not p.username and not p.password and not p.port and p.path in ("","/") and not p.query and not p.fragment
    except Exception:
        return False


def max_bound(env,settings):
    try:
        b=json.loads(settings.get("RESERVE_CLUB_BINDING",""))["reviewer"]
        token=settings.get("RESERVE_MAX_BOT_TOKEN","")
        fields={"EMERGENCY_MAX_CHAT_ID":"chatId","EMERGENCY_MAX_PRIVATE_USER_ID":"userId","EMERGENCY_MAX_PRIVATE_BOT_ID":"botId"}
        return bool(token and token==env.get("EMERGENCY_MAX_BOT_TOKEN") and all(isinstance(b.get(v),str) and re.fullmatch(r"-?[1-9][0-9]{0,15}",b[v]) and abs(int(b[v]))<=9007199254740991 and env.get(k)==b[v] for k,v in fields.items()) and int(b["userId"])>0 and int(b["botId"])>0 and b["userId"]!=b["botId"])
    except Exception:
        return False


def configuration(v,settings):
    e=v["environment"]
    return {
        "enabled":e.get("EMERGENCY_ENABLED")=="1",
        "liveMode":e.get("EMERGENCY_EXPECT_TEST")=="0",
        "approvedShopConfigured":creds(e) is not None,
        "signingConfigured":signing(e) is not None,
        "originCorrect":origin_ok(e),
        "journalConfigured":e.get("RESERVE_YDB_ENDPOINT")=="grpcs://ydb.serverless.yandexcloud.net:2135" and isinstance(e.get("RESERVE_YDB_DATABASE"),str) and bool(re.fullmatch(r"/ru-central1/[a-z0-9]{20}/"+YDB_ID,e["RESERVE_YDB_DATABASE"])) and valid_id(v.get("serviceAccountId")),
        "outboxEnabled":e.get("RESERVE_NOTIFICATION_OUTBOX")=="1",
        "remoteCatalogConfigured":e.get("RESERVE_CATALOG_BUCKET")==BUCKET,
        "privateMaxMatchesBinding":max_bound(e,settings),
        "telegramConfigured":bool(re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+",e.get("EMERGENCY_TELEGRAM_BOT_TOKEN","")) and re.fullmatch(r"-?[0-9]+",e.get("EMERGENCY_TELEGRAM_CHAT_ID",""))),
        "usesLockbox":bool(v.get("secrets")),
        "runtimeNode22":v.get("runtime")=="nodejs22",
        "standardEntrypoint":v.get("entrypoint")=="index.handler"}


def rollback_state(active,rollback):
    a,b=active["environment"],rollback["environment"]
    ca,cb=creds(a),creds(b)
    sa,sb=signing(a),signing(b)
    return {"available":True,"sameVersion":active["id"]==rollback["id"],
            "samePaymentCredentials":ca is not None and ca==cb,"sameSigningKey":sa is not None and sa==sb,
            "sameOrigin":origin_ok(a) and origin_ok(b),"sameMode":a.get("EMERGENCY_EXPECT_TEST")==b.get("EMERGENCY_EXPECT_TEST")=="0"}


def provider_pending(get,credentials):
    require(credentials is not None)
    result={}
    for status in ("pending","waiting_for_capture"):
        cursor=None
        seen_cursors=set()
        seen_ids=set()
        count=0
        complete=False
        for _ in range(2):
            params={"status":status,"limit":"50"}
            if cursor:
                params["cursor"]=cursor
            code,_,raw=get("/payments?"+u.urlencode(params),*credentials)
            require(code==200)
            body=json.loads(raw)
            rows=body.get("items")
            require(body.get("type")=="list" and isinstance(rows,list) and len(rows)<=50)
            for row in rows:
                require(isinstance(row,dict) and row.get("status")==status and isinstance(row.get("id"),str) and row["id"] not in seen_ids)
                seen_ids.add(row["id"])
                meta=row.get("metadata") or {}
                require(isinstance(meta,dict))
                if meta.get("source")==SOURCE:
                    require(type(row.get("test")) is bool)
                    if not row["test"]:
                        count+=1
            cursor=body.get("next_cursor")
            if not cursor:
                complete=True
                break
            require(isinstance(cursor,str) and re.fullmatch(r"[A-Za-z0-9_-]{1,256}",cursor) and cursor not in seen_cursors)
            seen_cursors.add(cursor)
        result[status]={"reserveCount":count,"complete":complete}
    return result


def catalog_state(get,now):
    code,_,raw=get(META)
    if code==404:
        return {"bucket":"not_found_or_not_visible","object":"not_checked"}
    require(code==200)
    b=json.loads(raw)
    issue=bucket_privacy_issue(b)
    if issue:
        return {"bucket":"review_required","object":"not_checked","reason":issue}
    code,_,raw=get(OBJECT)
    if code==404:
        return {"bucket":"private","object":"missing"}
    require(code==200 and len(raw)<=MAX_BODY)
    d=json.loads(raw)
    require(isinstance(d,dict) and set(d)=={"createdAt","points","variants"} and isinstance(d["points"],list) and isinstance(d["variants"],list) and d["points"] and d["variants"])
    created=dt.datetime.fromisoformat(d["createdAt"].replace("Z","+00:00"))
    require(created.tzinfo is not None)
    hours=(now-created).total_seconds()/3600
    require(hours>=-1/60)
    return {"bucket":"private","object":"fresh" if hours<=14*24 else "expired","ageHours":max(0,int(hours)),"points":len(d["points"]),"variants":len(d["variants"])}


def public_state(get):
    code,_,raw=get("https://"+PAY_HOST+"/")
    text=raw.decode("utf-8","replace")
    form=code==200 and "Резервная оплата" in text and 'action="/pay"' in text and 'name="point"' in text and "ТЕСТОВЫЙ МАГАЗИН" not in text
    checks={}
    for name,path,target in [("root","/","/"),("point","/point/test-point","/point/test-point"),("product","/p/test-point/test-product","/p/test-point/test-product"),("legacy","/?ref=test-point&product=test-product","/p/test-point/test-product")]:
        status,headers,_=get("https://"+QR_HOST+path)
        h={k.lower():v for k,v in headers.items()}
        checks[name]=status==302 and h.get("location")=="https://"+PAY_HOST+target and "no-store" in h.get("cache-control","").lower()
    return {"formAvailable":form,"formHttp":code,"qrRedirects":checks,"paymentCreationTested":False}


def audit(get,provider,public,storage,settings,now=None):
    now=now or dt.datetime.now(dt.timezone.utc)
    report={"readOnly":True,"complete":True,"catalogScheduleEnabled":settings.get("RESERVE_CATALOG_SYNC_ENABLED")!="0","checks":{}}
    c=report["checks"]
    def section(name,fn):
        try:
            value=fn()
            c[name]=value
            return value
        except (Exception,SystemExit):
            c[name]={"status":"unavailable_or_invalid"}
            report["complete"]=False
            return None
    def load_inventory(name,base,key):
        try:
            rows=cloud_list(get,base,key)
            c[name]={"count":len(rows)}
            return rows
        except (Exception,SystemExit):
            c[name]={"status":"unavailable_or_invalid"}
            report["complete"]=False
            return []
    fs=load_inventory("functionInventory",FUNCTIONS+"/functions","functions")
    gs=load_inventory("gatewayInventory",GATEWAYS,"apiGateways")
    def aux():
        names={"noticeWorker":"hvostmarket-reserve-notice-worker","healthObserver":"hvostmarket-reserve-health-observer","qrRouter":"hvostmarket-reserve-qr-router"}
        return {k:bool((f:=by_name(fs,n)) and f.get("status")=="ACTIVE") for k,n in names.items()}
    if fs:
        section("auxiliaryFunctions",aux)
    def ydb():
        d=get(YDB)
        require(d.get("id")==YDB_ID and d.get("folderId")==FOLDER and d.get("name")=="hvostmarket-reserve-events")
        return {"running":d.get("status")=="RUNNING","serverless":"serverlessDatabase" in d}
    section("database",ydb)
    section("catalogStorage",lambda:catalog_state(storage,now))
    section("publicCheckout",lambda:public_state(public))
    try:
        source=by_name(fs,"hvostmarket-emergency-payment")
    except (Exception,SystemExit):
        source=None
    if not source:
        c["liveCheckout"]={"status":"not_found_or_unavailable"}
        report["complete"]=False
        return report
    fid=source["id"]
    access=section("privateAccess",lambda:access_report(get,fid))
    def qr_state():
        qr=[g for g in gs if g.get("id")==QR_ID and g.get("folderId")==FOLDER]
        require(len(qr)==1)
        return {"active":qr[0].get("status")=="ACTIVE","mainDomainsAttached":len(domains(qr[0])&MAIN_HOSTS)}
    section("qrGateway",qr_state)
    current=None
    try:
        gateway=checkout_gateway(gs)
        if gateway is None:
            c["checkoutGateway"]={"status":"pay_domain_not_attached"}
        else:
            info,tag=route_info(spec(get,gateway),fid)
            c["checkoutGateway"]={"active":gateway.get("status")=="ACTIVE","canaryDisabled":str((gateway.get("canary") or {}).get("weight","0"))=="0",**info}
            if not (info["singleVersion"] and info["singleInvoker"] and not info["unexpectedPaths"]):
                report["complete"]=False
            if tag and access and access["private"]:
                current=version(get,fid,tag)
                if info["singleVersion"] and info["singleInvoker"] and not info["unexpectedPaths"]:
                    c["checkoutGateway"]["verifiedServingTag"]=reviewed_checkout_tag(tag)
    except (Exception,SystemExit):
        c.setdefault("checkoutGateway",{"status":"unavailable_or_invalid"})
    if not access or not access["private"]:
        c["liveCheckout"]={"status":"blocked_by_access_check"}
        report["complete"]=False
        return report
    if current is None:
        c["liveCheckout"]={"status":"serving_version_unverified"}
        report["complete"]=False
        return report
    section("liveCheckout",lambda:configuration(current,settings))
    section("rollback",lambda:rollback_state(current,version(get,fid,ROLLBACK)))
    credentials=creds(current["environment"])
    if credentials:
        pending=section("providerOpenPayments",lambda:provider_pending(provider,credentials))
        if pending and not all(v["complete"] for v in pending.values()):
            report["complete"]=False
    else:
        c["providerOpenPayments"]={"status":"approved_live_credentials_unavailable"}
        report["complete"]=False
    return report
