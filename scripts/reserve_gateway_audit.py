"""Read-only, bounded diagnosis of QR gateway hash drift.

Report fixed structural labels and digests only, never raw OpenAPI, unknown
keys/values, secrets or exception strings. A reconstruction match is evidence
only: this module cannot change any resource or authorize any release.
"""
import copy
from urllib.parse import urlsplit
from reserve_auto_prepare import digest, proposal, write_report
from reserve_auto_release import gateway_binding, gateway_pair, budget_gateway_pair, without_attached_server, AFTER_SPEC, STATUS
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
    binding=gateway_binding(gateway)
    actual=spec(get,gateway)
    result=compare(actual)
    proof=attempt(lambda:without_attached_server(actual,binding))
    result["attachedServerProofAvailable"]=proof is not None
    result["attachedServerProofSha256"]=digest(proof) if proof is not None else None
    result["attachedServerHistoricalGuardAccepted"]=proof is not None and attempt(lambda:gateway_pair(proof)) is not None
    result["budgetGuardAccepted"]=attempt(lambda:budget_gateway_pair(actual,binding)) is not None
    result.update(gatewayIdentityVerified=True,customQrDomainAttached=bool(gateway.get("attachedDomains")),managementReads=len(seen))
    write_report(report_path,result)
    return result
