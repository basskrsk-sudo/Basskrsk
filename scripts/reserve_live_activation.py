"""Initial guarded cutover of the existing reserve checkout only.
Never change DNS, primary payment webhooks, IAM, or create a payment.
"""
import base64
import copy
import datetime as dt
import hashlib
import json
import math
import re
import time
import zipfile
from urllib.parse import urlencode,quote

from reserve_rollout_preflight import (FOLDER,FUNCTIONS,GATEWAYS,BUCKET,META,OBJECT,PAY_HOST,ROUTES,ROLLBACK,
    cloud_list,by_name,private_access,spec,version,object_list,checkout_gateway,domains,route_info,creds,signing,origin_ok,
    rollback_state,provider_pending,catalog_state,public_state,valid_id,RM,ORG,access_rows)
from reserve_integrated_deploy import environment,wait,max_environment,RUNTIME

TRIGGERS="https://serverless-triggers.api.cloud.yandex.net/triggers/v1/triggers"
NAME="hvostmarket-emergency-payment"
TIMER="hvostmarket-reserve-payment-maintenance"
CRON="0/5 * * * ? *"
PAYLOAD="reserve-payment-maintenance-v1"
CORE=set(ROUTES)-{"/payment-notify"}
EXT="x-yc-apigateway-integration"
MAX_SIZE=3500000
# Keep the already inspected runtime immutable and repair only the exact
# timer target. A stable repair tag makes retries idempotent.
RESUME_RELEASE_SHA="380c5eccf71470e378ef201be5cc048894da95b3"
OLD_RELEASE_TAG="live-integrated-"+RESUME_RELEASE_SHA[:12]
OLD_RELEASE_ID="d4ekjs08n3rlooaqhsgm"
REPAIR_TAG="live-integrated-timer-r2"
TRIGGER_ID="a1siua5oijdgjfj32gga"
CALLER_ID="ajeh5i64u0hipgqsrcrp"
REPAIR_DESCRIPTION="Integrated live reserve "+REPAIR_TAG


def need(ok,message):
    if not ok:
        raise SystemExit(message)


def release_tag(settings):
    sha=settings.get("GITHUB_SHA","")
    need(re.fullmatch(r"[a-f0-9]{40}",sha),"Unexpected deployment commit")
    return REPAIR_TAG


def operations(s,fid,expected_paths):
    need(set(s.get("paths",{}))==expected_paths,"Unexpected reserve gateway paths")
    found={}
    default=(s.get("x-yc-apigateway") or {}).get("service_account_id")
    for p in expected_paths:
        route=s["paths"][p]
        method=ROUTES[p]
        need(isinstance(route,dict) and set(route)=={method},"Unexpected reserve route method")
        x=route[method].get(EXT)
        need(isinstance(x,dict) and x.get("type")=="cloud_functions" and x.get("function_id")==fid and str(x.get("payload_format_version","1.0"))=="1.0","Unexpected reserve route integration")
        tag=x.get("tag","$latest")
        caller=x.get("service_account_id",default)
        need(isinstance(tag,str) and re.fullmatch(r"\$latest|[a-z][-_0-9a-z]{0,62}",tag) and valid_id(caller),"Invalid gateway tag or invoker")
        found[p]=(tag,caller)
    need(len(set(found.values()))==1,"Reserve routes have mixed versions or invokers")
    return next(iter(found.values()))


def tagged(s,tag,callback=False):
    result=copy.deepcopy(s)
    if callback and "/payment-notify" not in result["paths"]:
        result["paths"]["/payment-notify"]={"post":{"responses":{"200":{"description":"Notification accepted"},"400":{"description":"Invalid request"},"503":{"description":"Retry later"}},EXT:copy.deepcopy(result["paths"]["/pay"]["post"][EXT])}}
    for p,route in result["paths"].items():
        route[ROUTES[p]][EXT]["tag"]=tag
    return result


def versions(get,fid):
    return object_list(get(FUNCTIONS+"/versions?"+urlencode({"functionId":fid,"pageSize":"100"})),"versions")


def owner(rows,tag):
    found=[v.get("id") for v in rows if tag in v.get("tags",[])]
    need(len(found)<=1 and all(valid_id(x) for x in found),"Version tag collision")
    return found[0] if found else None


def pin(request,get,fid,old,tag):
    found=owner(versions(get,fid),tag)
    need(found in (None,old["id"]),"Rollback tag collision")
    if found is None:
        need(version(get,fid,"$latest")["id"]==old["id"],"Serving version changed before pin")
        wait(get,request(FUNCTIONS+"/versions/"+old["id"]+":setTag",{"tag":tag},label="Pin exact previously serving version"))
    need(version(get,fid,tag)["id"]==old["id"],"Rollback version not confirmed")


def gateway_update(request,get,g,before,after):
    need(spec(get,g)==before,"Gateway changed concurrently; no update")
    path=GATEWAYS+"/"+g["id"]
    wait(get,request(path,{"updateMask":"openapiSpec","openapiSpec":json.dumps(after,ensure_ascii=False)},label="Update only reserve OpenAPI specification",method="PATCH"))
    need(spec(get,g)==after,"Gateway spec readback differs; inspect before proceeding")
    current=get(path)
    need(current.get("id")==g["id"] and current.get("folderId")==FOLDER and current.get("status")=="ACTIVE" and domains(current)=={PAY_HOST},"Reserve gateway identity or domain changed")


def live_env(old,settings,get,since):
    e=old["environment"]
    need(creds(e) and signing(e) and origin_ok(e) and e.get("EMERGENCY_ENABLED")=="1" and e.get("EMERGENCY_EXPECT_TEST")=="0" and not old.get("secrets"),"Approved live checkout settings not verified")
    shop,secret=creds(e)
    # Only the approved payment pair and signing/origin, plus the old Telegram
    # pair if valid. No unrelated environment or other secret is copied.
    result={"YOOKASSA_SHOP_ID":shop,"YOOKASSA_SECRET_KEY":secret,"EMERGENCY_SIGNING_KEY":signing(e),"EMERGENCY_BASE_URL":e["EMERGENCY_BASE_URL"],"EMERGENCY_ENABLED":"1","EMERGENCY_EXPECT_TEST":"0"}
    tg=e.get("EMERGENCY_TELEGRAM_BOT_TOKEN");chat=e.get("EMERGENCY_TELEGRAM_CHAT_ID")
    if tg or chat:
        need(isinstance(tg,str) and re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+",tg) and isinstance(chat,str) and re.fullmatch(r"-?[0-9]+",chat),"Existing Telegram configuration incomplete")
        result.update({"EMERGENCY_TELEGRAM_BOT_TOKEN":tg,"EMERGENCY_TELEGRAM_CHAT_ID":chat})
    candidate=environment(get,settings,time.time())
    for k in ("RESERVE_YDB_ENDPOINT","RESERVE_YDB_DATABASE","RESERVE_CATALOG_BUCKET","RESERVE_NOTIFICATION_OUTBOX"):
        result[k]=candidate[k]
    result.update(max_environment(settings))
    result.update({"RESERVE_LIVE_MAINTENANCE":"1","RESERVE_MAINTENANCE_SINCE":str(since)})
    return result


def body(envelope,label):
    try:
        result=json.loads(envelope["body"])
        need(envelope.get("statusCode")==200 and isinstance(result,dict) and result.get("ok") is True,label+" failed: "+str(result.get("stage") if result.get("stage") in ("catalog","max","provider","journal","ydb","heartbeat","configuration","request") else "unverified"))
        return result
    except (KeyError,TypeError,ValueError):
        raise SystemExit(label+" response invalid") from None


def timer_rule(fid,tag,caller):
    return {"timer":{"cronExpression":CRON,"payload":PAYLOAD,"invokeFunction":{"functionId":fid,"functionTag":tag,"serviceAccountId":caller}}}


def timers(get):
    r=get(TRIGGERS+"?"+urlencode({"folderId":FOLDER,"pageSize":"100"}))
    return object_list({"triggers":r.get("triggers",[]),"nextPageToken":r.get("nextPageToken")},"triggers")


def equivalent_cron(value):
    """Only exact five-minute schedules, with documented optional year."""
    if not isinstance(value,str):
        return False
    parts=value.split()
    if len(parts)==5:
        parts.append("*")
    if len(parts)!=6:
        return False
    minutes,hour,day,month,weekday,year=parts
    if (hour,month,year)!=("*","*","*") or (day,weekday) not in (("*","?"),("?","*"),("*","*")):
        return False
    if minutes in ("0/5","*/5","0-59/5","0-55/5"):
        return True
    values=minutes.split(",")
    return len(values)==12 and all(re.fullmatch(r"[0-5]?[0-9]",v) for v in values) and {int(v) for v in values}==set(range(0,60,5))


def timer_diagnostics(t,rule):
    """Compare the security-relevant fields; report only fixed reason codes.

    REST may normalize cron notation, omit default values or represent an
    invocation using the with-retry variant with empty optional settings.
    Never accept a different target, tag, caller, payload, schedule or DLQ.
    """
    labels=t.get("labels")
    result={"identity":t.get("name")==TIMER and t.get("folderId")==FOLDER and valid_id(t.get("id")) and isinstance(labels,dict) and labels.get("purpose")=="reserve-payment-maintenance",
            "active":t.get("status")=="ACTIVE"}
    expected=rule["timer"]
    actual=t.get("rule")
    timer=actual.get("timer") if isinstance(actual,dict) else None
    if not isinstance(timer,dict):
        timer={}
    result["ruleShape"]=isinstance(actual,dict) and set(actual)=={"timer"} and not (set(timer)-{"cronExpression","payload","invokeFunction","invokeFunctionWithRetry"})
    result["schedule"]=equivalent_cron(timer.get("cronExpression"))
    result["payload"]=timer.get("payload")==expected["payload"]
    action_names=[k for k in ("invokeFunction","invokeFunctionWithRetry") if k in timer]
    action=timer.get(action_names[0]) if len(action_names)==1 else None
    result["actionShape"]=isinstance(action,dict) and set(action_names) in ({"invokeFunction"},{"invokeFunctionWithRetry"})
    if not isinstance(action,dict):
        action={}
    wanted=expected["invokeFunction"]
    result["function"]=action.get("functionId")==wanted["functionId"]
    result["tag"]=action.get("functionTag")==wanted["functionTag"]
    result["invoker"]=action.get("serviceAccountId")==wanted["serviceAccountId"]
    # Allow documented absent/default retry settings and empty DLQ only.
    # A single bounded provider-default retry is safe for the idempotent
    # journal/outbox, but arbitrary retry policies and other targets are not.
    retry=action.get("retrySettings")
    result["retry"]=retry in (None,{}) or (isinstance(retry,dict) and not (set(retry)-{"retryAttempts","interval"}) and retry.get("retryAttempts") in (0,"0",1,"1") and retry.get("interval") in (None,"0s","10s","10.000s"))
    dlq=action.get("deadLetterQueue")
    result["dlq"]=dlq in (None,{}) or (isinstance(dlq,dict) and not (set(dlq)-{"queueId","serviceAccountId"}) and all(v in ("",None) for v in dlq.values()))
    result["actionShape"]=result["actionShape"] and not (set(action)-{"functionId","functionTag","serviceAccountId","retrySettings","deadLetterQueue"})
    return result


def timer_matches(t,rule):
    return all(timer_diagnostics(t,rule).values())


def ensure_timer(request,get,rows,fid,tag,caller):
    rule=timer_rule(fid,tag,caller)
    matches=[r for r in rows if r.get("name")==TIMER]
    need(len(matches)<=1,"Duplicate reserve maintenance timer")
    if matches:
        t=matches[0]
    else:
        t=wait(get,request(TRIGGERS,{"folderId":FOLDER,"name":TIMER,"description":"Independent reserve payment confirmation and notification retry","labels":{"project":"hvostmarket","purpose":"reserve-payment-maintenance"},"rule":rule},label="Create one reserve maintenance timer"))
    need(valid_id(t.get("id")),"Maintenance timer identity unavailable")
    ident=t["id"]
    deadline=time.monotonic()+300
    while True:
        t=get(TRIGGERS+"/"+ident)
        checks=timer_diagnostics(t,rule)
        if all(checks.values()):
            print("Maintenance timer exact target and five-minute schedule verified",flush=True)
            return t
        # A newly created trigger may take time to become active. Never
        # resume a paused trigger or alter an unexpected target automatically.
        if not all(v for k,v in checks.items() if k!="active") or t.get("status")=="PAUSED" or time.monotonic()>=deadline:
            print("Maintenance timer readback: "+json.dumps(checks,sort_keys=True),flush=True)
            raise SystemExit("Maintenance timer configuration not confirmed")
        time.sleep(5)


def bundle_digest(bundle):
    need(bundle.is_file() and 0<bundle.stat().st_size<=MAX_SIZE,"Live bundle missing or oversized")
    expected={"index.js","build-emergency-payment.cjs","reserve-cloud-entry.cjs","reserve-flow.cjs","reserve-event-journal.cjs","reserve-ydb-store.cjs","reserve-notification-outbox.cjs","reserve-notice-worker.cjs","package.json","package-lock.json"}
    digest=hashlib.sha256()
    with zipfile.ZipFile(bundle) as archive:
        names=archive.namelist()
        need(set(names)==expected and len(names)==len(expected),"Unexpected repair bundle contents")
        for name in sorted(names):
            info=archive.getinfo(name)
            need(0<info.file_size<=2000000,"Unexpected repair bundle member size")
            raw=archive.read(name)
            digest.update(name.encode()+b"\0"+str(len(raw)).encode()+b"\0"+raw)
    return digest.hexdigest()


def exact_timer(get,rows,fid,caller,tag):
    need(caller==CALLER_ID,"Unexpected timer invoker")
    matches=[row for row in rows if row.get("name")==TIMER]
    need(len(matches)==1 and matches[0].get("id")==TRIGGER_ID,"Expected exact existing timer")
    t=get(TRIGGERS+"/"+TRIGGER_ID)
    need(t.get("id")==TRIGGER_ID and (timer_matches(t,timer_rule(fid,OLD_RELEASE_TAG,caller)) or timer_matches(t,timer_rule(fid,tag,caller))),"Existing timer target or configuration differs")
    return t


def retarget_timer(request,get,t,fid,tag,caller):
    path=TRIGGERS+"/"+TRIGGER_ID
    need(t.get("id")==TRIGGER_ID and caller==CALLER_ID,"Unexpected timer target")
    wanted=timer_rule(fid,tag,caller)
    current=get(path)
    if timer_matches(current,wanted):
        print("Existing timer already targets the exact repair version",flush=True)
        return current
    need(current==t and timer_matches(t,timer_rule(fid,OLD_RELEASE_TAG,caller)),"Timer changed before repair")
    rule=copy.deepcopy(t["rule"])
    timer=rule["timer"]
    action="invokeFunction" if "invokeFunction" in timer else "invokeFunctionWithRetry"
    timer[action]["functionTag"]=tag
    # Change only the already verified timer rule, preserving schedule,
    # payload, caller, retry settings and all other resource properties.
    wait(get,request(path,{"updateMask":"rule","rule":rule},label="Retarget exact existing reserve timer",method="PATCH"))
    deadline=time.monotonic()+120
    while True:
        t=get(path)
        checks=timer_diagnostics(t,wanted)
        if t.get("id")==TRIGGER_ID and all(checks.values()):
            print("Existing timer retargeted to exact repair version",flush=True)
            return t
        need(t.get("id")==TRIGGER_ID and t.get("status")!="PAUSED" and all(v for k,v in checks.items() if k!="active") and time.monotonic()<deadline,"Retargeted timer configuration not confirmed")
        time.sleep(5)


def timer_result(status,tag,now):
    h=status.get("heartbeat")
    trace=status.get("trace")
    recent=isinstance(h,dict) and h.get("release")==tag and h.get("triggerId")==TRIGGER_ID and type(h.get("at")) is int and -60000<=now-h["at"]<=420000
    done=isinstance(trace,dict) and trace.get("release")==tag and trace.get("stage")=="done" and recent and trace.get("at")==h["at"] and isinstance(trace.get("shape"),dict) and set(trace["shape"])=={"object","hasMessages","bounded","type","folder","trigger","payload","fresh","noOperatorAction"} and all(v is True for v in trace["shape"].values())
    return bool(recent and done and h.get("stage")=="done" and h.get("ok") is True and h.get("complete") is True)


def trace_summary(status,tag,now):
    t=status.get("trace")
    if not isinstance(t,dict) or t.get("release")!=tag or type(t.get("at")) is not int or not -60000<=now-t["at"]<=900000:
        return {"stage":"not_observed"}
    stages={"invalid_event","received","heartbeat_failed","poll_failed","outbox_failed","incomplete","done"}
    fields=("object","hasMessages","bounded","type","folder","trigger","payload","fresh","noOperatorAction")
    shape=t.get("shape") if isinstance(t.get("shape"),dict) else {}
    return {"stage":t.get("stage") if t.get("stage") in stages else "unknown","shape":{k:shape.get(k) is True for k in fields}}


MONITORING="https://monitoring.api.cloud.yandex.net/monitoring/v2/data/read"
IAM_ACCOUNTS="https://iam.api.cloud.yandex.net/iam/v1/serviceAccounts/"
METRICS={
    "readEvents":("serverless.triggers.read_events_per_second","trigger","incoming"),
    "accessErrors":("serverless.triggers.access_error_per_second","trigger","request"),
    "callErrors":("serverless.triggers.error_per_second","trigger","request"),
    "functionFinished":("serverless.functions.finished_per_second","version",None),
    "functionErrors":("serverless.functions.errors_per_second","version",None),
}


def safe_failure(error):
    # Only emit fixed status categories, never API bodies or credentials.
    m=re.search(r"HTTP (401|403|404|429|5[0-9]{2})$",str(error))
    return "http_"+m.group(1) if m else "unavailable_or_invalid"


def metric_state(response):
    rows=response.get("metrics",[])
    need(isinstance(rows,list) and len(rows)<=20,"Unexpected monitoring response")
    points=[]
    for row in rows:
        series=row.get("timeseries")
        need(isinstance(series,dict),"Unexpected metric series")
        values=series.get("doubleValues",series.get("int64Values",[]))
        need(isinstance(values,list) and len(values)<=200,"Unexpected metric values")
        for value in values:
            if value is None or value in ("NaN","Infinity","-Infinity"):
                continue
            need(type(value) in (str,int,float),"Unexpected metric value")
            number=float(value)
            if math.isfinite(number):
                points.append(number)
    return {"series":len(rows),"samples":len(points),"positive":any(x>0 for x in points)}


def timer_delivery_report(request,get,t,fid,caller,vid,now):
    need(all(valid_id(x) for x in (t.get("id"),fid,caller,vid)),"Unexpected diagnostic resource identity")
    report={"triggerId":t["id"],"invokerId":caller,"versionId":vid,"scopeRoles":{},"metrics":{}}
    try:
        account=get(IAM_ACCOUNTS+caller)
        if account.get("id")==caller and re.fullmatch(r"[a-z][a-z0-9-]{0,62}",account.get("name","")):
            report["invokerName"]=account["name"]
    except (Exception,SystemExit) as e:
        report["invokerLookup"]=safe_failure(e)
    scopes={"function":FUNCTIONS+"/functions/"+fid,"folder":RM+"/folders/"+FOLDER}
    try:
        folder=get(scopes["folder"])
        need(folder.get("id")==FOLDER and valid_id(folder.get("cloudId")),"Unexpected folder identity")
        cloud=get(RM+"/clouds/"+folder["cloudId"])
        need(cloud.get("id")==folder["cloudId"] and valid_id(cloud.get("organizationId")),"Unexpected cloud identity")
        scopes.update({"cloud":RM+"/clouds/"+cloud["id"],"organization":ORG+cloud["organizationId"]})
    except (Exception,SystemExit) as e:
        report["parentLookup"]=safe_failure(e)
    for scope,url in scopes.items():
        try:
            rows=access_rows(get(url+":listAccessBindings?pageSize=100"))
            roles=sorted({b["roleId"] for b in rows if b["subject"]["id"]==caller})
            need(all(re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}",role) for role in roles),"Unexpected role identifier")
            report["scopeRoles"][scope]=roles
        except (Exception,SystemExit) as e:
            report["scopeRoles"][scope]=safe_failure(e)
    for key,(metric,label,kind) in METRICS.items():
        ident=t["id"] if label=="trigger" else vid
        selector='{service="serverless-functions",name="'+metric+'",'+label+'="'+ident+'"'
        if kind:
            selector+=',type="'+kind+'"'
        selector+='}'
        try:
            response=request(MONITORING+"?"+urlencode({"folderId":FOLDER}),{
                "query":selector,"fromTime":(now-dt.timedelta(minutes=60)).isoformat(),
                "toTime":now.isoformat(),
                "downsampling":{"gridAggregation":"MAX","gapFilling":"NONE","maxPoints":"120"}},
                label="Read-only reserve timer metrics")
            report["metrics"][key]=metric_state(response)
        except (Exception,SystemExit) as e:
            report["metrics"][key]=safe_failure(e)
    print("Timer delivery diagnostics: "+json.dumps(report,sort_keys=True),flush=True)
    return report


def diagnose_delivery(report):
    """Distinguish observed errors from absent/unreadable data."""
    metrics=report["metrics"]
    def positive(k):
        return isinstance(metrics.get(k),dict) and metrics[k].get("positive") is True
    if positive("accessErrors"):
        return "trigger_access_errors"
    if positive("callErrors"):
        return "trigger_call_errors"
    if positive("readEvents"):
        return "events_observed_heartbeat_missing"
    return "delivery_unconfirmed"


def smoke(public,storage):
    report=public_state(public)
    need(report.get("formAvailable") and all(report.get("qrRedirects",{}).values()),"Public reserve form or QR smoke failed")
    code,_,raw=storage(OBJECT)
    need(code==200 and len(raw)<=2*1024*1024,"Private catalog unavailable for QR smoke")
    c=json.loads(raw);p=next((x for x in c["points"] if x.get("defaultPartner")),None)
    v=next((x for x in c["variants"] if sum(1 for y in c["variants"] if y["slug"]==x["slug"] or y["productId"]==x["slug"])==1),None)
    need(p and v,"No catalog entry for QR smoke")
    for path in ("/point/"+quote(p["id"],safe=""),"/p/"+quote(p["id"],safe="")+"/"+quote(v["slug"],safe="")):
        code,_,html=public("https://"+PAY_HOST+path)
        text=html.decode("utf-8","replace")
        need(code==200 and 'value="'+p["id"]+'" selected' in text and 'value="'+p["defaultPartner"]+'" selected' in text,"QR point or advisor smoke failed")
        if path.startswith("/p/"):
            need('value="'+v["id"]+'" selected' in text,"QR product smoke failed")
    print("Public reserve and actual catalog QR GET checks passed",flush=True)


def activate(request,provider,public,storage,bundle,settings):
    get=lambda url:request(url,label="Read-only reserve activation inspection")
    tag=release_tag(settings)
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    need(f and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-checkout","Expected reserve function identity not verified")
    fid=f["id"]
    need(private_access(get,fid),"Live function not confirmed private")
    gateways=cloud_list(get,GATEWAYS,"apiGateways")
    g=checkout_gateway(gateways)
    need(g and g.get("status")=="ACTIVE" and domains(g)=={PAY_HOST} and str((g.get("canary") or {}).get("weight","0"))=="0","Expected reserve-only gateway unavailable")
    for other in gateways:
        if other["id"]!=g["id"]:
            need(fid not in json.dumps(spec(get,other)),"Another gateway references the reserve function")
    current=spec(get,g)
    already=set(current["paths"])==set(ROUTES)
    serving,caller=operations(current,fid,set(ROUTES) if already else CORE)
    need(caller==CALLER_ID,"Unexpected checkout invoker")
    original=version(get,fid,OLD_RELEASE_TAG)
    need(original.get("id")==OLD_RELEASE_ID and original.get("description")=="Integrated live reserve "+RESUME_RELEASE_SHA[:12] and original.get("serviceAccountId")==RUNTIME and original.get("runtime")=="nodejs22" and original.get("entrypoint")=="index.handler" and not original.get("secrets"),"Previously inspected runtime identity differs")
    if already:
        need(serving==tag,"Unexpected previously activated reserve release; no replacement")
        live=version(get,fid,tag)
        before=None
    else:
        before=version(get,fid,serving)
        need(serving=="live-before-"+before["id"],"Expected previously confirmed rollback pin; no new publication")
        need(before.get("runtime")=="nodejs22" and before.get("entrypoint")=="index.handler" and not before.get("secrets"),"Unexpected old checkout runtime")
        need(all(v for k,v in rollback_state(before,version(get,fid,ROLLBACK)).items() if k not in ("sameVersion",)),"Old rollback payment compatibility not verified")
    rows=timers(get)
    for t in rows:
        if t.get("name")!=TIMER:
            need(fid not in json.dumps(t.get("rule",{})),"Another trigger references live reserve function")
    t=exact_timer(get,rows,fid,caller,tag)
    catalog=catalog_state(storage,dt.datetime.now(dt.timezone.utc))
    need(catalog.get("bucket")=="private" and catalog.get("object")=="fresh" and catalog.get("ageHours",999)<=12,"Fresh private catalog not confirmed")
    digest=bundle_digest(bundle)
    try:
        since=int(original["environment"].get("RESERVE_MAINTENANCE_SINCE","0"))
    except (ValueError,TypeError):
        raise SystemExit("Invalid existing release start") from None
    need(0<since<=int(time.time()*1000)+60000,"Invalid existing release start")
    old_env=live_env(original,settings,get,since)
    need(original["environment"]==old_env,"Original approved runtime environment differs")
    env={**old_env,"RESERVE_MAINTENANCE_TRIGGER":TRIGGER_ID,"RESERVE_MAINTENANCE_RELEASE":tag,"RESERVE_RUNTIME_DIGEST":digest}
    if not already:
        pending=provider_pending(provider,creds(before["environment"]))
        need(all(p["complete"] and p["reserveCount"]==0 for p in pending.values()),"Open reserve payments or incomplete provider list; no activation")
        pin_tag="live-before-"+before["id"]
        pinned=tagged(current,pin_tag)
        need(current==pinned and version(get,fid,pin_tag)["id"]==before["id"],"Existing rollback pin mismatch")
        smoke(public,storage)
        print("Previous serving checkout pinned and public route verified before version creation",flush=True)
        need(live_env(before,settings,get,since)==old_env,"Previous serving checkout is not compatible with approved runtime")
        existing=owner(versions(get,fid),tag)
        if existing:
            live=version(get,fid,tag)
            need(live["id"]==existing,"Exact repair version identity mismatch")
        else:
            need(spec(get,g)==pinned and timer_matches(get(TRIGGERS+"/"+TRIGGER_ID),timer_rule(fid,OLD_RELEASE_TAG,caller)),"Unexpected gateway or timer before repair publication")
            v=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler","description":REPAIR_DESCRIPTION,"resources":{"memory":"268435456"},"executionTimeout":"90s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[tag]},label="Create one exact timer repair version while old checkout stays pinned"))
            live=version(get,fid,tag)
            need(live["id"]==v.get("id"),"Exact repair version not confirmed")
        need(spec(get,g)==pinned,"Gateway no longer pinned")
    need(live.get("environment")==env and live.get("description")==REPAIR_DESCRIPTION,"Repair runtime configuration or source digest differs")
    need(live.get("runtime")=="nodejs22" and live.get("entrypoint")=="index.handler" and live.get("serviceAccountId")==RUNTIME and not live.get("secrets") and private_access(get,fid),"New live version not verified private")
    def invoke(action):
        return body(request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":tag,"integration":"raw"}),{"action":action},label="Private reserve "+action),action)
    ready=invoke("reserve-live-readiness")
    need(ready.get("release")==tag and all(ready.get(k) is True for k in ("catalog","ydb","maxIdentity","providerRead")),"Integrated live readiness failed")
    print("Repair version exact source, real catalog, YDB, MAX identity and YooKassa GET verified",flush=True)
    t=retarget_timer(request,get,t,fid,tag,caller)
    deadline=time.monotonic()+420
    previous=None
    while True:
        status=invoke("reserve-maintenance-status")
        now=int(time.time()*1000)
        need(status.get("release")==tag,"Unexpected maintenance status version")
        if timer_result(status,tag,now):
            break
        diagnostic=trace_summary(status,tag,now)
        if diagnostic!=previous:
            print("Actual timer runtime trace: "+json.dumps(diagnostic,sort_keys=True),flush=True)
            previous=diagnostic
        if diagnostic["stage"]=="invalid_event":
            raise SystemExit("Actual timer event failed exact validation; old checkout remains pinned")
        if time.monotonic()>=deadline:
            raise SystemExit("No successful actual timer invocation; old checkout remains pinned")
        time.sleep(15)
    need(timer_matches(get(TRIGGERS+"/"+TRIGGER_ID),timer_rule(fid,tag,caller)),"Maintenance timer changed before activation")
    print("Actual five-minute cloud timer invocation and durable heartbeat confirmed",flush=True)
    if not already:
        pending=provider_pending(provider,creds(before["environment"]))
        need(all(p["complete"] and p["reserveCount"]==0 for p in pending.values()),"New pending reserve payment; old checkout remains pinned")
        after=tagged(pinned,tag,callback=True)
        # Preserve the old tag. If the gateway change succeeds but its public
        # smoke fails, return only this exact gateway to the pinned prior spec.
        try:
            gateway_update(request,get,g,pinned,after)
            smoke(public,storage)
        except (Exception,SystemExit):
            observed=spec(get,g)
            if observed==after:
                gateway_update(request,get,g,after,pinned)
                smoke(public,storage)
                print("Restored pinned prior checkout after failed activation smoke",flush=True)
            raise SystemExit("Activation not confirmed; inspect gateway and pending payments before retry") from None
    else:
        smoke(public,storage)
    print("Reserve activation confirmed: six routes use exact integrated version; independent cloud timer active. Main webhook and DNS unchanged. No payment created by workflow.",flush=True)
