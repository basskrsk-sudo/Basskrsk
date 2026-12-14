"""Finite public readiness timing diagnostic. No payments or failover changes."""
import argparse
import datetime as dt
import json
import socket
import statistics
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener
from checkout_live_smoke import PRIMARY, ORIGIN, NoRedirect

ROUNDS=6
INTERVAL_SECONDS=75
TIMEOUT_SECONDS=9
MAX_BYTES=65536
COMBINED="/api/qr-readiness"
ROUTES=("/api/live","/api/health","/api/checkout-health")
PHASES=("worker_start","db_open","db_read","db_close","worker_exit")
CODES=("ok","no_stock","sample_changed","invalid_price","pricing_mismatch",
       "receipt_mismatch","db_read_error","timeout","payment_not_configured")
TIMINGS=("probe_ms","probe_sqlite_ms","probe_storage_ms","sqlite_probe_phase_ms",
         "sqlite_probe_age_ms","storage_probe_age_ms")
FLAGS=("sqlite_probe_cached","storage_probe_cached","sqlite_probe_timed_out",
       "storage_probe_timed_out")


def error_code(error):
    reason=error.reason if isinstance(error,URLError) else error
    if isinstance(reason,TimeoutError):return "timeout"
    if isinstance(reason,socket.gaierror):return "dns"
    if isinstance(reason,ConnectionError):return "connection"
    return "transport_or_decode"


def summarize(path,data):
    if not isinstance(data,dict):return {"ok":False,"status":"invalid"}
    result={"ok":False,"status":data.get("status") if data.get("status") in
            ("ok","degraded","unverified") else "unknown"}
    if path==COMBINED:
        health=summarize("/api/health",data.get("health"))
        checkout=summarize("/api/checkout-health",data.get("checkout"))
        result.update(health=health,checkout=checkout)
        result["versionConfirmed"]=type(data.get("version")) is int and data["version"]==1
        result["ok"]=result["versionConfirmed"] and result["status"]=="ok" and health["ok"] and checkout["ok"]
        return result
    if path=="/api/live":
        result["ok"]=result["status"]=="ok"
    elif path=="/api/health":
        checks=data.get("checks")
        checks=checks if isinstance(checks,dict) else {}
        for key in ("database","storage"):
            value=checks.get(key)
            result[key]=value if value in ("ok","error") else "unknown"
        result["ok"]=result["status"]=="ok" and result["database"]==result["storage"]=="ok"
        for key in TIMINGS:
            value=data.get(key)
            if value is None or type(value) is int and 0<=value<=86400000:result[key]=value
        for key in FLAGS:
            if type(data.get(key)) is bool:result[key]=data[key]
        phase=data.get("sqlite_probe_phase")
        result["sqlite_probe_phase"]=phase if phase in PHASES else None
    elif path=="/api/checkout-health":
        code=data.get("code")
        result["code"]=code if code in CODES else "unknown"
        result["ok"]=result["status"]=="ok" and result["code"]=="ok"
    return result


def read_latency(origin,path,*,opener_factory=lambda:build_opener(NoRedirect()),clock=time.monotonic):
    if origin not in (PRIMARY,ORIGIN) or (path not in ROUTES and not (origin==PRIMARY and path==COMBINED)):
        raise ValueError("Unexpected diagnostic route")
    started=clock()
    row={"http":None,"headersMs":None,"bodyMs":None,"ok":False}
    phase="headers"
    try:
        req=Request(origin+path,method="GET",headers={"Accept":"application/json",
            "Cache-Control":"no-cache","User-Agent":"HvostMarket-bounded-health-latency/1"})
        try:
            response=opener_factory().open(req,timeout=TIMEOUT_SECONDS)
        except HTTPError as error:
            response=error
        with response:
            row["http"]=response.status
            # This includes network, proxy and server processing; not a pure RTT.
            row["headersMs"]=max(0,round((clock()-started)*1000))
            phase="body"
            if response.headers.get_content_type()!="application/json":
                row["reason"]="content_type"
                return row
            body=response.read(MAX_BYTES+1)
            row["bodyMs"]=max(0,round((clock()-started)*1000)-row["headersMs"])
            if len(body)>MAX_BYTES:
                row["reason"]="response_size"
                return row
            row.update(summarize(path,json.loads(body)))
            row["ok"]=row["http"]==200 and row["ok"]
            if not row["ok"]:row["reason"]="http_or_readiness"
            return row
    except (TimeoutError,URLError,OSError,ValueError) as error:
        row.update(reason=error_code(error),failurePhase=phase)
        return row
    finally:
        row["elapsedMs"]=max(0,round((clock()-started)*1000))


def run(get=read_latency,sleep=time.sleep,clock=time.monotonic,emit=None):
    rows=[]
    requests=0
    stopped=False
    def probe(origin,path):
        nonlocal requests
        requests+=1
        return get(origin,path)
    for i in range(ROUNDS):
        started=clock()
        row={"round":i+1,"at":dt.datetime.now(dt.timezone.utc).isoformat(),
             "directLive":probe(PRIMARY,"/api/live")}
        if not row["directLive"].get("ok"):
            row["stopReason"]="direct_liveness_unconfirmed"
            stopped=True
        else:
            health=probe(PRIMARY,"/api/health")
            row["directHealth"]=health
            if health.get("ok"):
                row["directCheckout"]=probe(PRIMARY,"/api/checkout-health")
            elif health.get("reason") in ("timeout","connection","dns","transport_or_decode"):
                row["directLiveAfter"]=probe(PRIMARY,"/api/live")
                if not row["directLiveAfter"].get("ok"):
                    row["stopReason"]="post_failure_liveness_unconfirmed"
                    stopped=True
                else:
                    # Comparative canonical result is not proof of root cause.
                    row["canonicalHealthAfter"]=probe(ORIGIN,"/api/health")
                    if row["canonicalHealthAfter"].get("ok"):
                        row["directCheckout"]=probe(PRIMARY,"/api/checkout-health")
            # No immediate repeat after an explicit database/storage error.
        row["firstPassHealthy"]=all(row.get(key,{}).get("ok") is True
            for key in ("directLive","directHealth","directCheckout"))
        rows.append(row)
        if emit:emit(row)
        if stopped:break
        if i+1<ROUNDS:sleep(max(0,INTERVAL_SECONDS-(clock()-started)))
    return {"diagnosticOnly":True,"readOnly":True,"paymentsCreated":0,
            "actualPaymentVerified":False,"automaticActivationVerified":False,
            "maxRequests":ROUNDS*5,"requests":requests,"rounds":rows,
            "complete":len(rows)==ROUNDS and not stopped,
            "firstPassHealthyCount":sum(r["firstPassHealthy"] for r in rows),
            "allFirstPassHealthy":len(rows)==ROUNDS and all(r["firstPassHealthy"] for r in rows)}


def compare(get=read_latency,sleep=time.sleep,clock=time.monotonic,emit=None):
    """Alternate three combined and three split rounds, not a load test.

    The first combined GET confirms deployment. Stop on any unsuccessful
    readiness check, never retry. 75s spacing exceeds public schema cache
    and synthetic quote cache TTLs; other callers may still warm caches.
    Only compare a complete six-round series with fresh schema observations.
    """
    rows=[]
    requests=0
    def probe(path):
        nonlocal requests
        requests+=1
        return get(PRIMARY,path)
    for i in range(ROUNDS):
        started=clock()
        mode="combined" if i%2==0 else "split"
        row={"round":i+1,"mode":mode,"at":dt.datetime.now(dt.timezone.utc).isoformat(),
             "live":probe("/api/live"),"ok":False,"freshSchema":False}
        if not row["live"].get("ok"):
            row["stopReason"]="liveness_unconfirmed"
        elif mode=="combined":
            combined=probe(COMBINED)
            row["combined"]=combined
            row["ok"]=combined.get("ok") is True and combined.get("versionConfirmed") is True
            health=combined.get("health",{})
            row["freshSchema"]=health.get("sqlite_probe_cached") is False and type(health.get("probe_sqlite_ms")) is int
            row["readinessMs"]=combined.get("elapsedMs")
            if not row["ok"]:row["stopReason"]="combined_readiness_unconfirmed"
        else:
            health=probe("/api/health")
            row["health"]=health
            row["freshSchema"]=health.get("sqlite_probe_cached") is False and type(health.get("probe_sqlite_ms")) is int
            if health.get("ok"):
                checkout=probe("/api/checkout-health")
                row["checkout"]=checkout
                row["ok"]=checkout.get("ok") is True
                a,b=health.get("elapsedMs"),checkout.get("elapsedMs")
                row["readinessMs"]=a+b if type(a) is int and type(b) is int else None
            if not row["ok"]:row["stopReason"]="split_readiness_unconfirmed"
        rows.append(row)
        if emit:emit(row)
        if not row["ok"]:break
        if i+1<ROUNDS:sleep(max(0,INTERVAL_SECONDS-(clock()-started)))
    complete=len(rows)==ROUNDS and all(r["ok"] for r in rows)
    comparable=complete and all(r["freshSchema"] and type(r.get("readinessMs")) is int and r["readinessMs"]>=0 for r in rows)
    medians={mode:statistics.median(r["readinessMs"] for r in rows if r["mode"]==mode)
             for mode in ("combined","split")} if comparable else None
    return {"diagnosticOnly":True,"readOnly":True,"paymentsCreated":0,
            "actualPaymentVerified":False,"automaticActivationVerified":False,
            "maxRequests":15,"requests":requests,"rounds":rows,
            "combinedRouteVerified":any(r.get("combined",{}).get("versionConfirmed") is True for r in rows),
            "complete":complete,"comparable":comparable,"medianReadinessMs":medians}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--compare",action="store_true")
    args=parser.parse_args()
    runner=compare if args.compare else run
    report=runner(emit=lambda row:print("Health latency round: "+json.dumps(row,sort_keys=True),flush=True))
    print("Health latency diagnostic: "+json.dumps(report,sort_keys=True),flush=True)
    # Evidence collection, not acceptance. Preserve all failed observations.
    raise SystemExit(0 if report["complete"] else 1)
