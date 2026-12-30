"""Read-only resource/capacity report after the accepted six-minute QR trial.

No calls to Amvera, payment provider, function handler or YDB. No IAM, DNS,
trigger, gateway, tag, billing or resource changes. Monitoring is NOT a bill.
"""
import datetime as dt
import json
import math
import re
from urllib.parse import urlencode

from reserve_auto_prepare import tag_capacity,digest
from reserve_auto_stage_guard import matches,NAME
from reserve_auto_release import inventory as release_inventory,timer_kind
from reserve_auto_recovery import FID,TRIGGER_ID,OLD_SPEC,MANUAL_VERSION,INCIDENT_VERSION
from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,cloud_list,private_access,spec,version,valid_id
from reserve_live_activation import MONITORING,versions,owner,timers
from reserve_manual_deploy import integration
from reserve_integrated_deploy import require

TRIAL_TAG="auto-qr-trial-be0e68c0ad00"
TRIAL_VERSION="d4ei9ejgo8cogd9vfcpp"
TRIAL_TRIGGER="a1s4rr3rttg6fghod348"
LIVE_TAG="auto-qr-live-v1"
DURATIONS=(11489,1169,1707,1254,1806,1033)
METRICS={"finished":("functions_finished","sum"),
         "durationMs":("functions_sum_duration","sum"),
         "initMs":("functions_sum_init_duration","sum"),
         "maxMemoryBytes":("functions_max_memory","max"),
         "errors":("functions_errors","sum"),
         "throttles":("functions_throttles","sum")}

def estimate(durations,memory_mib=256,days=30,interval_minutes=1):
    require(isinstance(durations,(tuple,list)) and 1<=len(durations)<=60 and all(type(x) is int and 0<=x<=60000 for x in durations),"Invalid handler timing")
    require(memory_mib in (128,256,512) and type(days) is int and 28<=days<=31,"Invalid projection")
    require(interval_minutes in (1,5,10),"Unsupported monitoring interval")
    calls=days*1440//interval_minutes
    mean=sum(durations)/len(durations)
    rounded=sum(math.ceil(x/100)*100 for x in durations)/len(durations)
    raw=calls*memory_mib/1024*mean/3600000
    rounded_gib=calls*memory_mib/1024*rounded/3600000
    return {"days":days,"intervalMinutes":interval_minutes,"calls":calls,"allocatedMemoryMiB":memory_mib,"handlerMeanMs":round(mean,2),
      "handlerGiBHours":round(raw,3),"roundedHandlerGiBHours":round(rounded_gib,3),
      "freeTierGiBHours":10,"freeTierCalls":1000000,
      "remainingIfOnlyThisHandlerGiBHours":round(max(0,10-rounded_gib),3),
      "costIfNoFreeComputeLeftRub":round(6.48*rounded_gib,2),
      "callsCostIfNoFreeCallsLeftRub":round(18.97*calls/1000000,2),
      "notAnActualBill":True,"excludesOtherFunctionsColdStartRetriesAndServices":True}

def economy_projection(durations,interval_minutes=5):
    require(interval_minutes in (5,10),"Unsupported economy interval")
    # Observed handler time is not billing. Allow two additional seconds
    # per invocation for unmeasured writes/cleanup and variability.
    base=estimate(durations,days=31,interval_minutes=interval_minutes)
    padded=[d+2000 for d in durations]
    if any(d>60000 for d in padded):
        return {"base":base,"allowanceMsPerCall":2000,"conservative":None,
                "targetGiBHours":5,"withinTarget":False,"notAnActualBill":True}
    cautious=estimate(padded,days=31,interval_minutes=interval_minutes)
    return {"base":base,"allowanceMsPerCall":2000,"conservative":cautious,
            "targetGiBHours":5,"withinTarget":cautious["roundedHandlerGiBHours"]<=5,
            "notAnActualBill":True}


# Evidence from 13 distinct v5 cloud timer slots on 2026-12-15
# (GitHub Actions run 49456262464). Include slow and recovered cycles.
V5_FAILED_ACCEPTANCE_MS=(11574,9168,13999,12859,10753,13209,1901,11079,10151,9157,11530,11391,2481)

def ten_minute_candidate_projection(durations,interval_minutes=3,memory_mib=256,compute_target_gib_hours=5):
    """Planning only; never authorizes or updates a live schedule.

    Two consecutive independently confirmed down slots. Budget the existing
    accepted trigger age (75s) and bounded handler duration (60s) after the
    second scheduled slot. Delivery is not guaranteed by this calculation:
    missed slots, uncertain health, unready reserve and DNS/client delays
    invalidate the bound. Default to the historical 5 GiB-hour target. The
    reviewed staged v6 operation may explicitly select 7 GiB-hours.
    """
    require(isinstance(durations,(tuple,list)) and 1<=len(durations)<=60
            and all(type(x) is int and 0<=x<=60000 for x in durations),"Invalid candidate observations")
    require(type(interval_minutes) is int and interval_minutes in (3,4,5,10),"Invalid planning interval")
    require(type(memory_mib) is int and memory_mib in (128,256),"Invalid planning memory")
    require(type(compute_target_gib_hours) is int and compute_target_gib_hours in (5,7),"Invalid reviewed compute target")
    calls=31*1440//interval_minutes
    allocated=memory_mib/1024
    def rounded(values):
        return calls*allocated*sum(math.ceil(x/100)*100 for x in values)/len(values)/3600000
    base=rounded(durations)
    conservative=rounded([x+2000 for x in durations])
    bound=2*interval_minutes*60+75+60
    # Round down to the provider's 100ms billing quantum before deducting
    # the 2s per-call allowance. This is a conservative mean-duration target.
    max_mean_with_allowance=math.floor(compute_target_gib_hours*3600000/calls/allocated/100)*100
    return {"days":31,"intervalMinutes":interval_minutes,"allocatedMemoryMiB":memory_mib,
            "calls":calls,"sampleCount":len(durations),"confirmations":2,
            "nominalWorstCaseSeconds":bound,"withinTenMinutesIfDelivered":bound<=600,
            "handlerMeanMs":round(sum(durations)/len(durations),2),
            "baseRoundedGiBHours":round(base,3),"withAllowanceGiBHours":round(conservative,3),
            "computeTargetGiBHours":compute_target_gib_hours,"withinComputeTarget":conservative<=compute_target_gib_hours,
            "meanHandlerTargetMs":max(0,max_mean_with_allowance-2000),
            "enoughSamplesForInitialEstimate":len(durations)>=6,
            "notAnActualBill":True,"includesOnlyMonitor":True,
            "billingVerified":False,"activationAuthorized":False,
            "requiresActualMemoryValidation":memory_mib!=256,
            "excludesMissedSlotsDnsClientAndOtherCloudServices":True}

def metric_summary(response,metric,operation,version_id=TRIAL_VERSION):
    require(operation in ("sum","max") and valid_id(version_id),"Unexpected aggregation or version")
    rows=response.get("metrics")
    require(isinstance(rows,list) and len(rows)<=20,"Unexpected metric response")
    points=[]
    for row in rows:
        require(isinstance(row,dict) and row.get("type")=="DGAUGE","Unexpected metric type")
        labels=row.get("labels")
        require(isinstance(labels,dict) and labels.get("service")=="serverless-functions" and labels.get("name",row.get("name"))==metric and labels.get("resource_id")==FID and labels.get("version_id")==version_id,"Unexpected metric identity")
        ts=row.get("timeseries")
        require(isinstance(ts,dict),"Missing metric series")
        values=ts.get("doubleValues",ts.get("int64Values",[]))
        stamps=ts.get("timestamps",[])
        require(isinstance(values,list) and isinstance(stamps,list) and len(values)==len(stamps)<=120 and len(set(stamps))==len(stamps),"Unexpected metric samples")
        for value in values:
            if value is None or value in ("NaN","Infinity","-Infinity"):continue
            require(type(value) in (str,int,float),"Unexpected metric value")
            number=float(value)
            require(math.isfinite(number) and number>=0,"Invalid metric value")
            points.append(number)
    # Missing observations are NOT zero usage. More than one series is
    # ambiguous and is not aggregated into a bill or an acceptance decision.
    if len(rows)!=1 or not points:
        return {"available":False,"series":len(rows),"samples":len(points)}
    return {"available":True,"series":1,"samples":len(points),"value":round(sum(points) if operation=="sum" else max(points),3)}

def safe_failure(exc):
    m=re.fullmatch(r"Read-only (?:trial|live) metric: HTTP (401|403|404|429|5[0-9]{2})",str(exc))
    return {"available":False,"reason":"http_"+m.group(1) if m else "unavailable_or_unexpected"}

def read_version_metrics(request,version_id,from_time,to_time,label):
    require(valid_id(version_id) and label in ("Read-only trial metric","Read-only live metric"),"Unexpected metric request")
    report={}
    for key,(metric,operation) in METRICS.items():
        try:
            selector='{service="serverless-functions",name="'+metric+'",resource_id="'+FID+'",version_id="'+version_id+'"}'
            response=request(MONITORING+"?"+urlencode({"folderId":FOLDER}),{
              "query":selector,"fromTime":from_time,"toTime":to_time,
              "downsampling":{"gridAggregation":"SUM" if operation=="sum" else "MAX","gapFilling":"NONE","maxPoints":"120"}},
              label=label)
            report[key]=metric_summary(response,metric,operation,version_id)
        except (Exception,SystemExit) as exc:
            report[key]=safe_failure(exc)
    return report

def read_metrics(request):
    return read_version_metrics(request,TRIAL_VERSION,"2026-12-12T04:24:00Z","2026-12-12T04:42:00Z","Read-only trial metric")


def read_live_metrics(request,version_id,now=None):
    # All invocations of the active version, including QR/status traffic and
    # possibly historical trial runs. Metrics are not actual account billing.
    now=dt.datetime.now(dt.timezone.utc) if now is None else now
    require(isinstance(now,dt.datetime) and now.tzinfo is not None,"Timezone required")
    end=now.astimezone(dt.timezone.utc).replace(second=0,microsecond=0)-dt.timedelta(minutes=5)
    start=end-dt.timedelta(hours=24)
    stamp=lambda value:value.isoformat(timespec="seconds").replace("+00:00","Z")
    first,last=stamp(start),stamp(end)
    return {"versionId":version_id,"fromTime":first,"toTime":last,
            "windowHours":24,"includesAllVersionInvocations":True,"timerOnly":False,
            "mayIncludeEarlierTrials":True,"notAnActualBill":True,"billingVerified":False,
            "metrics":read_version_metrics(request,version_id,first,last,"Read-only live metric")}


def audit_inventory(get):
    # This read-only audit may recognize the exact attached-domain snapshot
    # already accepted by the December 30 budget release. Never reconstruct
    # or authorize a gateway rollback from that snapshot.
    from reserve_auto_release import gateway_binding
    from reserve_ydb_budget_release import budget_gateway_pair, AUDITED_GATEWAY_SHA256
    result=release_inventory(get,gateway_pair_fn=budget_gateway_pair)
    g,before,after,caller,route,t=result
    if digest(after)==AUDITED_GATEWAY_SHA256:
        require(before is None and route=="automatic" and gateway_binding(g) is not None,
                "Audited custom QR binding missing")
    return result


def audit(request,report_path,include_metrics=True):
    get=lambda url:request(url,label="Read-only cloud inspection")
    report={"readOnly":True,"amveraRequests":0,"inventoryVerified":False,"permanentMonitorEnabled":None,
      "billingVerified":False,"activationAuthorized":False,"trialMetricsIncludeStatusAndCleanupCalls":True,
      "handlerProjection":estimate(DURATIONS),"handlerProjection31Days":estimate(DURATIONS,days=31),
      "economyFiveMinuteProjection":economy_projection(DURATIONS),
      "economyTenMinuteProjection":economy_projection((1855,10359,2361,9992,9145,1555,10082),10)}
    def save():
        report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
        print("Reserve cloud budget: "+json.dumps(report,sort_keys=True),flush=True)
    save()
    # Read the exact prepared/activated deployment without invoking it.
    g,before,after,caller,route,t=audit_inventory(get)
    rows=versions(get,FID)
    v=version(get,FID,TRIAL_TAG)
    require(v.get("id")==TRIAL_VERSION and str(v.get("resources",{}).get("memory"))=="268435456","Trial memory allocation not verified")
    require(not any(x.get("id")==TRIAL_TRIGGER for x in timers(get)),"Disposable trial still exists")
    kind=timer_kind(t,caller)
    report.update({"inventoryVerified":True,"tagCapacity":tag_capacity(rows,FID,LIVE_TAG),"bootstrapPaused":True,"disposableRemoved":True,
      "servingPinsVerified":True,"trialMemoryVerified":True,"gateway":route,"timerKind":kind,"timerStatus":t["status"],
      "stagedTimerPaused":kind=="staged" and t["status"]=="PAUSED",
      "permanentMonitorEnabled":kind in ("live","live10","live10v4","live10v5","live3v6","legacy","mixed") and t["status"]=="ACTIVE"})
    save()
    report["trialVersionMetrics"]=read_metrics(request) if include_metrics else {"available":False,"reason":"manual_audit_only"}
    # Audit is not part of the scheduled catalog job. No new timers or
    # function invocations: only control-plane metadata and Monitoring API.
    if kind=="live3v6" and t["status"]=="ACTIVE":
        live=version(get,FID,LIVE_TAG)
        live_id=owner(rows,LIVE_TAG)
        require(valid_id(live_id) and live.get("id")==live_id,"Live version changed during audit")
        require(str(live.get("resources",{}).get("memory"))=="268435456","Live memory allocation not verified")
        report["liveVersionMetrics"]={"allocatedMemoryMiB":256,**read_live_metrics(request,live_id)} if include_metrics else {"available":False,"reason":"manual_audit_only","versionId":live_id,"allocatedMemoryMiB":256,"billingVerified":False}
    else:
        report["liveVersionMetrics"]={"available":False,"reason":"v6_monitor_not_active"}
    save()
    return report
