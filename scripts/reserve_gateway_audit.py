"""Read-only, bounded diagnosis of QR gateway hash drift.

Report fixed structural labels and digests only, never raw OpenAPI, unknown
keys/values, secrets or exception strings. A reconstruction match is evidence
only: this module cannot change any resource or authorize any release.
"""
import copy
from urllib.parse import urlsplit
from reserve_auto_prepare import digest, proposal, write_report
from reserve_auto_release import gateway_binding, gateway_pair, AFTER_SPEC, STATUS
from reserve_auto_recovery import FID, OLD_SPEC
from reserve_manual_deploy import OLD, NEW, EXT, ANY, TAG, extend, same_spec
from reserve_auto_stage import LIVE_TAG
from reserve_rollout_preflight import GATEWAYS, QR_ID, QR_HOST, spec

ROOT={"openapi","info","paths","servers","security","components","tags","externalDocs","x-yc-apigateway","x-yc-apigateway-cors"}
OP={"responses","parameters",EXT,"summary","description","operationId","security","requestBody","x-yc-apigateway-cors","servers","tags","deprecated"}
INTEGRATION={"type","function_id","tag","service_account_id","payload_format_version"}
METHODS={ANY,"get","head","post","options","put","delete","patch","trace","parameters","x-yc-apigateway-cors"}

def shape(value,known):
    if not isinstance(value,dict):return {"object":False}
    return {"fields":sorted(set(value)&known),"unknownFields":len(set(value)-known)}

def attempt(fn):
    try:return fn()
    except (Exception,SystemExit):return None

def servers(rows):
    if not isinstance(rows,list):return {"list":False}
    kinds=[]
    for row in rows[:8]:
        try:
            u=urlsplit(row["url"])
            if u.username or u.password or u.query or u.fragment or u.path not in ("","/"):
                kinds.append("nonstandard")
            elif u.scheme=="https" and u.hostname==QR_HOST:kinds.append("technical_https")
            elif u.scheme=="https":kinds.append("other_https")
            else:kinds.append("other")
        except Exception:kinds.append("unconfirmed")
    return {"count":len(rows),"types":kinds}

def compare(actual):
    paths=actual.get("paths")
    if not isinstance(paths,dict):raise SystemExit("Invalid gateway paths")
    result={"readOnly":True,"operation":"gateway-audit","stage":"gateway_audit",
            "expectedManualSha256":OLD_SPEC,"expectedAutomaticSha256":AFTER_SPEC,
            "actualSha256":digest(actual),"root":shape(actual,ROOT),
            "servers":servers(actual.get("servers")),"pathCount":len(paths),
            "unknownPathCount":len(set(paths)-(OLD|NEW|{STATUS})),
            "routes":{},"cloudWrites":0,"functionInvocations":0,
            "gatewayChanged":False,"dnsChanged":False,"paymentsCreated":0,
            "billingVerifiedByApi":False,"activationAllowed":False}
    accepted=attempt(lambda:gateway_pair(actual))
    result["exactGuardAccepted"]=accepted is not None
    if accepted is not None:result["knownRouteKind"]=accepted[3]
    for path in sorted(OLD|NEW|{STATUS}):
        route=paths.get(path)
        row=shape(route,METHODS);row["present"]=path in paths
        row["corsDisabledAtPath"]=isinstance(route,dict) and route.get("x-yc-apigateway-cors")=={"origin":False}
        row["operations"]={}
        if isinstance(route,dict):
            row["sha256"]=digest(route)
            for method in sorted({ANY,"get","head","post","options"}&set(route)):
                op=route[method];oprow=shape(op,OP)
                if isinstance(op,dict):
                    x=op.get(EXT);ext=shape(x,INTEGRATION)
                    if isinstance(x,dict):
                        ext["functionMatches"]=x.get("function_id")==FID
                        ext["isCloudFunction"]=x.get("type")=="cloud_functions"
                        ext["tagKind"]=("manual" if x.get("tag")==TAG else "live" if x.get("tag")==LIVE_TAG else "incident" if x.get("tag")=="qr-redirect" else "unexpected")
                        ext["payloadV1"]=str(x.get("payload_format_version","1.0"))=="1.0"
                        ext["callerShapeValid"]=isinstance(x.get("service_account_id"),str) and len(x["service_account_id"])==20
                    oprow["integration"]=ext
                    params=op.get("parameters")
                    if isinstance(params,list):
                        oprow["parameterCount"]=len(params)
                    oprow["corsDisabled"]=op.get("x-yc-apigateway-cors")=={"origin":False}
                row["operations"][method]=oprow
        result["routes"][path]=row

    old=copy.deepcopy(actual);old["paths"].pop(STATUS,None)
    if set(old["paths"])==OLD|NEW:
        def restore_tags():
            for path in NEW:
                for method,op in old["paths"][path].items():
                    if method not in ("get","head","post") or not isinstance(op,dict) or not isinstance(op.get(EXT),dict):
                        raise ValueError("Unexpected operation")
                    op[EXT]["tag"]=TAG
            return old
        restored=attempt(restore_tags)
        if restored is not None:
            canonical=attempt(lambda:extend(restored,FID,TAG))
            variants={"restored":restored}
            if canonical is not None:
                variants["regeneratedManualRoutes"]=canonical
                result["regeneratedSemanticsEqual"]=attempt(lambda:same_spec(restored,canonical)) is True
            for name,value in list(variants.items()):
                if "servers" in value:
                    without=copy.deepcopy(value);without.pop("servers")
                    variants[name+"WithoutServers"]=without
            result["reconstructions"]={}
            for name,value in variants.items():
                auto=attempt(lambda:proposal(value,FID,LIVE_TAG))
                h=digest(value)
                result["reconstructions"][name]={"sha256":h,"manualPinMatches":h==OLD_SPEC,
                    "automaticPinMatches":auto is not None and digest(auto)==AFTER_SPEC}
    return result

def inspect_gateway(request,report_path):
    base=GATEWAYS+"/"+QR_ID
    allowed={base,base+":spec?format=JSON"};seen=set()
    def get(url):
        if url not in allowed or url in seen:raise SystemExit("Unexpected gateway read")
        seen.add(url)
        return request(url,data=None,label="Read-only QR gateway audit",method="GET")
    gateway=get(base)
    gateway_binding(gateway)
    result=compare(spec(get,gateway))
    result.update(gatewayIdentityVerified=True,customQrDomainAttached=bool(gateway.get("attachedDomains")),managementReads=len(seen))
    write_report(report_path,result)
    return result


# Published and rollback-pinned by run 52778270058, attempt 1; attempt 2
# failed before alias movement. Never republish or move a tag from this audit.
BUDGET_CANDIDATE_VERSION="d4e6rfrlov7p64kqlq1r"
BUDGET_CANDIDATE_SOURCE="5e805eb35c9a18ed7442b4270d527d31094d55c6"

def readiness_failures(status):
    from reserve_auto_release import WARM_PROFILE
    conditions=(
        ("owner_not_auto",status.get("mode")=="auto"),
        ("route_not_serving",status.get("target") in ("main","reserve")),
        ("telemetry_stale_or_missing",status.get("telemetryFresh") is True),
        ("scheduled_warm_sample_missing",status.get("sampleProfile")==WARM_PROFILE),
        ("reserve_not_ready",status.get("reserveReady") is True),
        ("scheduled_reserve_not_ready",status.get("sampleReserveReady") is True),
        ("main_not_healthy_for_main_route",status.get("target")!="main" or status.get("mainHealthy") is True))
    failures=[code for code,ok in conditions if not ok]
    d=status.get("readiness",{})
    failures.extend("scheduled_"+key+"_not_ready" for key in ("form","catalog","maintenance") if d.get(key) is False)
    return failures

def inspect_budget_readiness(request,report_path):
    """Exactly four management GETs and at most one authenticated live status
    invocation. No candidate invocation, health probes, publication, alias,
    timer, mode, gateway, DNS, payment or subscription mutation."""
    from urllib.parse import urlencode
    import reserve_auto_release as r
    from reserve_rollout_preflight import FUNCTIONS,version
    from reserve_release_plan import SERVING_VERSION,SERVING_SOURCE
    from reserve_max_help_release import ROLLBACK_TAG
    from reserve_health_hotfix import ready

    tags=(LIVE_TAG,"$latest",ROLLBACK_TAG)
    urls={FUNCTIONS+"/versions:byTag?"+urlencode({"functionId":FID,"tag":tag}):
          2 if tag==LIVE_TAG else 1 for tag in tags}
    invoke_url="https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":LIVE_TAG,"integration":"raw"})
    result={"readOnly":True,"operation":"budget-readiness","stage":"readiness_inventory",
            "managementReads":0,"functionInvocations":0,"cloudWrites":0,
            "paymentsCreated":0,"gatewayChanged":False,"timerChanged":False,
            "dnsChanged":False,"modeChanged":False,"subscriptionsChanged":False,
            "billingVerifiedByApi":False,"activationAllowed":False}
    def get(url):
        r.require(url in urls and urls[url]>0,"Unexpected readiness metadata read")
        urls[url]-=1
        result["managementReads"]+=1
        return request(url,data=None,label="Read-only budget readiness metadata",method="GET")
    def status_request(url,data=None,label=None,method=None):
        r.require(url==invoke_url and data=={"action":"reserve-auto-status"} and
                  label=="Private QR read-only invocation" and method in (None,"POST") and
                  result["functionInvocations"]==0,"Unexpected readiness invocation")
        result["functionInvocations"]+=1
        return request(url,data=data,label=label,method="POST")
    def exact_live(v):
        return v["id"]==SERVING_VERSION and r.warm_source(v)==SERVING_SOURCE
    try:
        live=version(get,FID,LIVE_TAG)
        r.require(exact_live(live),"Serving runtime differs from interrupted budget release")
        latest=version(get,FID,"$latest")
        r.require(latest["id"]==BUDGET_CANDIDATE_VERSION and
                  r.warm_source(latest)==BUDGET_CANDIDATE_SOURCE and
                  r.notice_predecessor(latest)==SERVING_VERSION and
                  latest.get("tags")==["$latest"],"Published candidate differs")
        pin=version(get,FID,ROLLBACK_TAG)
        r.require(exact_live(pin),"Serving rollback pin differs")
        result.update(servingVersion=SERVING_VERSION,candidateVersion=BUDGET_CANDIDATE_VERSION,
                      rollbackPinVerified=True,candidatePublished=True,stage="readiness_status")
        status=r.read_status(status_request)
        r.require(status.get("sourceSha")==SERVING_SOURCE and status.get("cadenceMinutes")==3
                  and status.get("probeProfile")==r.WARM_PROFILE,"Live status source differs")
        r.require(exact_live(version(get,FID,LIVE_TAG)),"Live alias changed during diagnostic")
        result.update(stage="readiness_complete",status=status,readyForRelease=ready(status),
                      blockingConditions=readiness_failures(status))
    except (Exception,SystemExit):
        result.update(readyForRelease=False,diagnosticComplete=False)
        write_report(report_path,result)
        raise SystemExit("Read-only readiness diagnostic unconfirmed; see last stage") from None
    result["diagnosticComplete"]=True
    write_report(report_path,result)
    return result
