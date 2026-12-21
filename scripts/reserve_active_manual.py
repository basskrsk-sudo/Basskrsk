"""Manual owner operations for the already serving automatic QR controller.

Reuse the exact pinned manual v4 CAS and shared owner revision namespace.
The live v6 timer, tags, gateways, DNS, payments and subscriptions are never
changed by this module. No mutations on push, no blind retry of a mode write.
"""
import json
from urllib.parse import urlencode

from reserve_auto_release import (inventory,candidate,consistent_status,gateway_binding,
    timer_kind,warm_source,WARM_PROFILE,LIVE_TRIGGER,inspect_public_qr,status_http,
    read_only_inspection)
from reserve_auto_stage import LIVE_TAG
from reserve_auto_prepare import exact_manual,invoke,object_body,NEW_HOST,LEGACY
from reserve_manual_deploy import (TAG,MAIN,PAY,environment,safe_status,safe_cloud_inventory,
    same_spec,require)
from reserve_rollout_preflight import QR_ID,QR_HOST,http
from reserve_auto_recovery import FID


def ready(status,target):
    # Manual evidence must never hide a missing scheduled v6 observation.
    return (status.get("telemetryFresh") is True
            and status.get("sampleProfile")==WARM_PROFILE
            and type(status.get("sampleAt")) is int
            and (status.get("sampleReserveReady") is True and status.get("reserveReady") is True
                 if target=="reserve" else status.get("sampleMain")=="healthy" and status.get("mainHealthy") is True))


def current(get):
    g,_,after,caller,route,t=inventory(get)
    binding=gateway_binding(g)
    v=candidate(get)
    require(route=="automatic" and timer_kind(t,caller)=="live3v6" and
            t.get("status")=="ACTIVE" and bool(warm_source(v)),
            "Only the exact active v6 QR controller is supported")
    return g,after,caller,t,binding,v


def fingerprint(state):
    _,after,caller,t,binding,v=state
    return (after,caller,t.get("id"),t.get("rule"),binding,v["id"])


def read_max(request):
    # Read the existing independent subscription inventory via the pinned
    # private v4 status action. No subscription creation, messages or secrets.
    try:
        body=object_body(invoke(request,FID,TAG,{"action":"reserve-manual-status"}))
        require(body.get("oldQrSwitches") is False,"Unexpected MAX diagnostic")
        result=safe_cloud_inventory(body.get("maxInventory"))
        return {"identityVerified":body.get("maxIdentity") is True,**result}
    except (Exception,SystemExit):
        return {"identityVerified":False,"available":False,"changed":False,"reason":"unconfirmed"}


def public_verify(target,binding):
    for host in (QR_HOST,NEW_HOST) if binding else (QR_HOST,):
        body,h=status_http("https://"+LEGACY if host==QR_HOST else "https://"+NEW_HOST,host)
        require(body=={"ok":True,"target":target} and
                "no-store" in h.get("cache-control",""),"Public target not confirmed")
    origin=PAY if target=="reserve" else MAIN
    # Synthetic QR only. Never follow redirects, never make a payment.
    for path,suffix in (("/q","/"),("/q/p/TEST/item","/p/TEST/item"),
                         ("/q?ref=TEST&product=item","/p/TEST/item")):
        code,headers,_=http("https://"+QR_HOST+path)
        h={k.lower():v for k,v in headers.items()}
        require(code==302 and h.get("location")==origin+suffix and
                "no-store" in h.get("cache-control",""),"Public QR redirect not confirmed")


def operate(request,settings):
    action=settings.get("MANUAL_ACTION","status")
    require(action in ("status","deploy","main","reserve"),"Unexpected active QR action")
    require(settings.get("NATIVE_MAX_ATTACH")!="1",
            "Do not replace an active MAX subscription through the legacy deploy path")
    require(action in ("status","deploy") or settings.get("GITHUB_EVENT_NAME")=="workflow_dispatch",
            "Owner mode writes require explicit manual workflow")
    get=lambda url:read_only_inspection(request,url)
    state=current(get)
    v=state[-1]
    status=consistent_status(request,get,v["id"])
    print("Active QR controller: "+json.dumps(status,sort_keys=True),flush=True)
    if action in ("status","deploy"):
        # A merge or legacy deploy selection on the live gateway is inspection
        # only. No replacement of its active tags or timer.
        report={"modeChanged":False,"readOnly":True,"gateway":"automatic",
                "status":status,"maxSubscription":read_max(request),
                "publicQR":inspect_public_qr(),"realPurchaseVerified":False}
        print("Active QR and MAX inspection: "+json.dumps(report,sort_keys=True),flush=True)
        return report

    env=environment(get,settings)
    require(bool(warm_source(v,env)),"Active runtime configuration differs")
    exact_manual(get,FID,env)
    wanted="force_reserve" if action=="reserve" else "force_main"
    require(ready(status,action),"Fresh target readiness missing; no mode write")
    again=current(get)
    require(fingerprint(again)==fingerprint(state),"Active QR configuration changed")
    exact_manual(get,FID,env)
    observed=consistent_status(request,get,v["id"])
    require((observed["mode"],observed["revision"])==(status["mode"],status["revision"]),
            "Owner mode changed before requested action")
    require(ready(observed,action),"Target readiness changed; no mode write")
    revision=observed["revision"]
    changed=False
    if observed["mode"]!=wanted:
        # The pinned v4 handler independently verifies fresh checkout/health,
        # catalog/form/heartbeat as appropriate and performs a unique revision
        # INSERT. It shares the live owner mode keys with v6.
        print("Owner mode write attempted; outcome unknown until readback. Do not retry blindly.",flush=True)
        envelope=request("https://functions.yandexcloud.net/"+FID+"?"+
                         urlencode({"tag":TAG,"integration":"raw"}),
                         {"action":"reserve-manual-set","mode":wanted,"revision":revision},
                         label="Private QR owner mode change")
        body=object_body(envelope)
        require(body.get("oldQrSwitches") is False,"Unconfirmed mode response; inspect")
        result=body.get("result")
        require(isinstance(result,dict),"Unconfirmed mode response; inspect")
        returned=safe_status(result)
        if result.get("reason") in ("stale","unverified") and result.get("changed") is False:
            print("Owner mode CAS refused: "+result["reason"]+"; no write by this request",flush=True)
            raise SystemExit("Mode not changed: "+result["reason"])
        require(result.get("reason")=="saved" and result.get("changed") is True and
                returned["mode"]==wanted and returned["revision"]==revision+1 and
                returned["target"]==action and
                (returned["reserveReady"] if action=="reserve" else returned["mainHealthy"]),
                "Mode write not confirmed; inspect")
        revision+=1
        changed=True
        print("Owner mode write acknowledged; public verification pending.",flush=True)

    confirmed=consistent_status(request,get,v["id"])
    require((confirmed["mode"],confirmed["revision"])==(wanted,revision),
            "Owner mode readback differs; inspect, do not replay")
    require(confirmed["target"]==action and ready(confirmed,action),
            "Mode stored but current target readiness unconfirmed; inspect")
    require(fingerprint(current(get))==fingerprint(state),"Active QR configuration changed")
    public_verify(action,state[4])
    final=consistent_status(request,get,v["id"])
    require((final["mode"],final["revision"],final["target"])==(wanted,revision,action)
            and ready(final,action),"Owner mode or target changed during public checks")
    report={"modeChanged":changed,"readOnly":False,"gateway":"automatic","status":final,
            "publicStatusVerified":True,"publicRedirectsVerified":True,
            "realPurchaseVerified":False}
    print("Owner mode confirmed: "+json.dumps(report,sort_keys=True),flush=True)
    return report
