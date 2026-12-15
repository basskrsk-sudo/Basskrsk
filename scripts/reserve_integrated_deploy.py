"""Deploy only to existing private disabled staging. No live setting copy."""
import base64
import json
import re
import time
from urllib.parse import urlencode,urlsplit,parse_qs

from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,YDB,YDB_ID,BUCKET,cloud_list,by_name,private_access,spec,version,object_list

FID="d4eesbfsplp8u8vm2s2h"
RUNTIME="aje72hustortsrgjrk88"
NAME="hvostmarket-reserve-checkout-staging"
TRIGGERS="https://serverless-triggers.api.cloud.yandex.net/triggers/v1/triggers"
LATEST="$latest"
QUOTA_NAMES=("serverless.functionTags.count","serverless.concurrentFunctionOperations.count","serverless.concurrentFolderOperations.count","serverless.concurrentCloudOperations.count","serverless.functions.count")
FLAGS=("ok","test","catalog","maxIdentity","qr","priceAndAdvisor","idempotent","callback","returnPage","journal","outboxRetry","receiptTask","receiptRetry","cleanup")
STAGES={"disabled_guard","request","catalog","max_identity","ydb","qr","attempt","callback","return","journal","cleanup"}


def require(ok,message):
    if not ok:
        raise SystemExit(message)


def max_environment(settings):
    try:
        token=settings["RESERVE_MAX_BOT_TOKEN"]
        b=json.loads(settings["RESERVE_CLUB_BINDING"])
        reviewer=b["reviewer"]
        if set(b)!={"reviewer","groups"} or set(reviewer)!={"chatId","userId","botId"} or set(b["groups"])!={"telegram","max"}:
            raise ValueError()
        if not re.fullmatch(r"[!-~]{1,512}",token) or re.fullmatch(r"\*+",token):
            raise ValueError()
        values=[*reviewer.values(),*b["groups"].values()]
        if any(type(x) is not str or not re.fullmatch(r"-?[1-9]\d{0,15}",x) or abs(int(x))>9007199254740991 for x in values):
            raise ValueError()
        if any(not x.startswith("-") for x in b["groups"].values()) or int(reviewer["userId"])<=0 or int(reviewer["botId"])<=0 or reviewer["userId"]==reviewer["botId"] or reviewer["chatId"]==b["groups"]["max"]:
            raise ValueError()
    except Exception:
        raise SystemExit("Invalid existing private MAX binding") from None
    return {"EMERGENCY_MAX_BOT_TOKEN":token,"EMERGENCY_MAX_CHAT_ID":reviewer["chatId"],"EMERGENCY_MAX_PRIVATE_USER_ID":reviewer["userId"],"EMERGENCY_MAX_PRIVATE_BOT_ID":reviewer["botId"]}


def target(get):
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    require(f and f.get("id")==FID and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-checkout-staging","Existing disabled staging identity not verified")
    require(private_access(get,FID),"Existing staging function not confirmed private")
    gateways=cloud_list(get,GATEWAYS,"apiGateways")
    require(bool(gateways),"Gateway inventory unavailable")
    for g in gateways:
        require(g.get("folderId")==FOLDER and re.fullmatch(r"[a-z0-9]{20}",g.get("id","")),"Unexpected gateway identity")
        require(FID not in json.dumps(g) and FID not in json.dumps(spec(get,g)),"A gateway references staging; no version created")
    rows=object_list(get(FUNCTIONS+"/versions?"+urlencode({"functionId":FID,"pageSize":"100"})),"versions")
    require(bool(rows) and all(v.get("functionId")==FID and str(v.get("description","")).startswith("Disabled checkout staging ") and v.get("environment",{}).get("EMERGENCY_ENABLED")=="0" and v.get("environment",{}).get("EMERGENCY_EXPECT_TEST")=="1" for v in rows),"Unexpected existing staging version")
    return rows


def isolated_target(get):
    """Stronger inventory guard exclusively for this untagged candidate."""
    rows=target(get)
    triggers=cloud_list(get,TRIGGERS,"triggers")
    require(all(t.get("folderId")==FOLDER and FID not in json.dumps(t) for t in triggers),"A trigger references staging or inventory differs; no version created")
    return rows


def environment(get,settings,now):
    d=get(YDB)
    require(d.get("id")==YDB_ID and d.get("folderId")==FOLDER and d.get("name")=="hvostmarket-reserve-events" and d.get("status")=="RUNNING" and "serverlessDatabase" in d,"Expected YDB unavailable")
    ep=urlsplit(d.get("endpoint",""))
    db=parse_qs(ep.query).get("database",[])
    require(ep.scheme=="grpcs" and ep.netloc=="ydb.serverless.yandexcloud.net:2135" and len(db)==1 and re.fullmatch(r"/ru-central1/[a-z0-9]{20}/"+YDB_ID,db[0]),"Unexpected database endpoint")
    return {"RESERVE_INTEGRATED_CANDIDATE":"1","RESERVE_STAGE_ONLY":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_NOTIFICATION_OUTBOX":"1","RESERVE_CATALOG_BUCKET":BUCKET,"RESERVE_INTEGRATED_EXPIRES":str(int(now*1000)+45*60*1000),"RESERVE_YDB_ENDPOINT":"grpcs://"+ep.netloc,"RESERVE_YDB_DATABASE":db[0],**max_environment(settings)}


def run_identity(settings):
    sha=settings.get("GITHUB_SHA","")
    run=settings.get("GITHUB_RUN_ID","")
    attempt=settings.get("GITHUB_RUN_ATTEMPT","")
    require(re.fullmatch(r"[a-f0-9]{40}",sha) and re.fullmatch(r"[1-9]\d{0,19}",run) and re.fullmatch(r"[1-9]\d{0,8}",attempt),"Unexpected workflow identity")
    return "integrated-"+sha[:12]+"-"+run+"-"+attempt


def unique_tag(settings):
    """Preserve the shared tag-name API for existing isolated trial tools."""
    return run_identity(settings)


def wait(get,op):
    deadline=time.monotonic()+180
    while op.get("done") is not True:
        require(time.monotonic()<deadline and re.fullmatch(r"[a-z0-9-]{10,64}",op.get("id","")),"Candidate deployment not confirmed")
        time.sleep(3)
        op=get("https://operation.api.cloud.yandex.net/operations/"+op["id"])
    require(not op.get("error"),"Candidate deployment failed; inspect console")
    return op.get("response",{})


def quota_reason(raw):
    # The API error body can contain confidential material. Emit only a fixed
    # allowlisted quota name, never raw text, headers or a provider response.
    if not isinstance(raw,bytes) or len(raw)>65536:
        return "unclassified"
    text=raw.decode("utf-8","replace")
    found=[name for name in QUOTA_NAMES if name in text]
    return found[0] if len(found)==1 else "unclassified"


def check_report(envelope,expected_run):
    try:
        report=json.loads(envelope["body"])
        require(isinstance(report,dict),"Invalid candidate result")
    except (Exception,SystemExit):
        raise SystemExit("Invalid candidate response envelope") from None
    safe={k:report.get(k) is True for k in FLAGS}
    safe["runIdentity"]=report.get("run")==expected_run
    safe["paymentsDisabled"]=report.get("paymentsEnabled") is False
    safe["noRealPayments"]=type(report.get("realPayments")) is int and report["realPayments"]==0
    safe["noRealMessages"]=type(report.get("realMessages")) is int and report["realMessages"]==0
    for k in ("points","variants"):
        if type(report.get(k)) is int and 0<report[k]<=10000:safe[k]=report[k]
    if report.get("stage") in STAGES:safe["stage"]=report["stage"]
    print("Integrated checkout candidate: "+json.dumps(safe,sort_keys=True),flush=True)
    require(envelope.get("statusCode")==200 and all(safe[k] is True for k in (*FLAGS,"runIdentity","paymentsDisabled","noRealPayments","noRealMessages")),"Integrated candidate acceptance failed")


def deploy(request,bundle,settings):
    get=lambda url:request(url,label="Read-only candidate resource inspection")
    rows=isolated_target(get)
    run=run_identity(settings)
    env=environment(get,settings,time.time())
    env["RESERVE_INTEGRATED_RUN"]=run
    require(bundle.is_file() and 0<bundle.stat().st_size<=5000000,"Candidate bundle missing or oversized")
    tags={tag for row in rows for tag in row.get("tags",[]) if isinstance(tag,str)}
    print("Private disabled staging and absence from gateway/trigger specs verified",flush=True)
    print("Existing staging tags: "+str(len(tags))+"; creating no additional custom tag",flush=True)
    description="Disabled checkout staging "+run
    require(not any(row.get("description")==description for row in rows),"Candidate run already exists; use a new run attempt")
    # Cloud Functions already assigns $latest to each new version. Creating a
    # distinct custom tag for every run can exhaust the per-function quota.
    # This exclusively private function has no gateway/trigger consumers.
    # Never remove any existing tag or version, and never write live resources.
    v=wait(get,request(FUNCTIONS+"/versions",{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":description,"resources":{"memory":"268435456"},"executionTimeout":"60s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True}},label="Create isolated disabled integrated version"))
    require(v.get("functionId")==FID and re.fullmatch(r"[a-z0-9]{20}",v.get("id","")),"Candidate version not confirmed")
    def verify():
        current=version(get,FID,LATEST)
        require(current.get("id")==v["id"] and current.get("description")==description and current.get("environment")==env and current.get("serviceAccountId")==RUNTIME and current.get("entrypoint")=="index.handler" and not current.get("secrets") and current.get("runtime")=="nodejs22","Candidate configuration or latest version changed")
        require(private_access(get,FID),"Staging access changed; no invocation")
    verify()
    isolated_target(get)  # Reconfirm no external consumers before the private invocation.
    verify()
    print("Exact new private version verified; live checkout untouched",flush=True)
    envelope=request("https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":LATEST,"integration":"raw"}),{"action":"reserve-integrated-checkout","run":run},label="Integrated private acceptance")
    verify()
    check_report(envelope,run)
