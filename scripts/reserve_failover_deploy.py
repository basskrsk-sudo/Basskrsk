"""Main-only isolated acceptance using the existing disabled staging function."""
import base64
import json
import re
import time
from urllib.parse import urlencode

from reserve_integrated_deploy import FID,RUNTIME,isolated_target,environment,unique_tag,wait,require,LATEST
from reserve_rollout_preflight import FUNCTIONS,version,private_access

FLAGS=("ok","test","maxIdentity","ydb","autoSwitch","manualOn","manualOff","autoMode","duplicateRejected","unauthorizedRejected","recovery","postNotRedirected","cleanup")


def check_report(envelope):
    try:
        r=json.loads(envelope["body"])
        safe={k:r.get(k) is True for k in FLAGS}
        safe["liveRoutingUnchanged"]=r.get("liveRoutingChanged") is False
        safe["noRealPayments"]=type(r.get("realPayments")) is int and r["realPayments"]==0
        safe["noRealMessages"]=type(r.get("realMessages")) is int and r["realMessages"]==0
        if r.get("stage") in ("guard","request","identity","ydb","auto","manual","cleanup"):safe["stage"]=r["stage"]
    except Exception:
        raise SystemExit("Invalid failover acceptance envelope") from None
    print("Reserve failover control acceptance: "+json.dumps(safe,sort_keys=True),flush=True)
    require(envelope.get("statusCode")==200 and all(safe[k] is True for k in (*FLAGS,"liveRoutingUnchanged","noRealPayments","noRealMessages")),"Failover acceptance not confirmed")


def deploy(request,bundle,settings):
    require(settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch" and settings.get("RESERVE_CONTROL_CONFIRM")=="RUN_ISOLATED_CONTROL_TRIAL","Isolated cloud acceptance requires explicit approval; push is local tests only")
    get=lambda url:request(url,label="Read-only staging inspection")
    rows=isolated_target(get)
    run="control-"+unique_tag(settings).removeprefix("integrated-")
    description="Disabled checkout staging failover control "+run
    require(not any(v.get("description")==description for v in rows),"Candidate run already exists; use a new run attempt")
    env=environment(get,settings,time.time())
    env.pop("RESERVE_INTEGRATED_CANDIDATE")
    env["RESERVE_CONTROL_EXPIRES"]=env.pop("RESERVE_INTEGRATED_EXPIRES")
    env["RESERVE_CONTROL_CANDIDATE"]="1"
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Control bundle missing or oversized")
    print("Existing private disabled staging verified; no gateway or trigger references",flush=True)
    print("Use system latest alias only; no additional custom tags or deletions",flush=True)
    v=wait(get,request(FUNCTIONS+"/versions",{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":description,"resources":{"memory":"268435456"},"executionTimeout":"90s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True}},label="Create one isolated control acceptance version"))
    require(v.get("functionId")==FID and re.fullmatch(r"[a-z0-9]{20}",v.get("id","")),"Candidate version not confirmed")

    def verify():
        current=version(get,FID,LATEST)
        require(current.get("id")==v["id"] and current.get("description")==description and current.get("environment")==env and current.get("serviceAccountId")==RUNTIME and current.get("entrypoint")=="index.handler" and not current.get("secrets") and current.get("runtime")=="nodejs22" and private_access(get,FID),"Candidate configuration or latest version changed")
    verify()
    isolated_target(get)
    verify()
    envelope=request("https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":LATEST,"integration":"raw"}),{"action":"reserve-control-acceptance"},label="Private failover control acceptance")
    verify()
    check_report(envelope)
