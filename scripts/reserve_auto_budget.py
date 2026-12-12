"""Read-only resource/capacity report after the accepted six-minute QR trial.

No calls to Amvera, payment provider, function handler or YDB. No IAM, DNS,
trigger, gateway, tag, billing or resource changes. Monitoring is NOT a bill.
"""
import json
import math
import re
from urllib.parse import urlencode

from reserve_auto_prepare import tag_capacity,digest
from reserve_auto_stage_guard import matches,NAME
from reserve_auto_stage import references,staged_matches,exact_live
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

def estimate(durations,memory_mib=256,days=30):
    require(isinstance(durations,(tuple,list)) and 1<=len(durations)<=60 and all(type(x) is int and 0<=x<=60000 for x in durations),"Invalid handler timing")
    require(memory_mib in (128,256,512) and type(days) is int and 28<=days<=31,"Invalid projection")
    calls=days*1440
    mean=sum(durations)/len(durations)
    rounded=sum(math.ceil(x/100)*100 for x in durations)/len(durations)
    raw=calls*memory_mib/1024*mean/3600000
    rounded_gib=calls*memory_mib/1024*rounded/3600000
    return {"days":days,"calls":calls,"allocatedMemoryMiB":memory_mib,"handlerMeanMs":round(mean,2),
      "handlerGiBHours":round(raw,3),"roundedHandlerGiBHours":round(rounded_gib,3),
      "freeTierGiBHours":10,"freeTierCalls":1000000,
      "remainingIfOnlyThisHandlerGiBHours":round(max(0,10-rounded_gib),3),
      "costIfNoFreeComputeLeftRub":round(6.48*rounded_gib,2),
      "callsCostIfNoFreeCallsLeftRub":round(18.97*calls/1000000,2),
      "notAnActualBill":True,"excludesOtherFunctionsColdStartRetriesAndServices":True}

def metric_summary(response,metric,operation):
    require(operation in ("sum","max"),"Unexpected aggregation")
    rows=response.get("metrics")
    require(isinstance(rows,list) and len(rows)<=20,"Unexpected metric response")
    points=[]
    for row in rows:
        require(isinstance(row,dict) and row.get("type")=="DGAUGE","Unexpected metric type")
        labels=row.get("labels")
        require(isinstance(labels,dict) and labels.get("service")=="serverless-functions" and labels.get("name",row.get("name"))==metric and labels.get("resource_id")==FID and labels.get("version_id")==TRIAL_VERSION,"Unexpected metric identity")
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
    m=re.fullmatch(r"Read-only trial metric: HTTP (401|403|404|429|5[0-9]{2})",str(exc))
    return {"available":False,"reason":"http_"+m.group(1) if m else "unavailable_or_unexpected"}

def read_metrics(request):
    report={}
    for key,(metric,operation) in METRICS.items():
        try:
            selector='{service="serverless-functions",name="'+metric+'",resource_id="'+FID+'",version_id="'+TRIAL_VERSION+'"}'
            response=request(MONITORING+"?"+urlencode({"folderId":FOLDER}),{
              "query":selector,"fromTime":"2026-12-12T04:24:00Z","toTime":"2026-12-12T04:42:00Z",
              "downsampling":{"gridAggregation":"SUM" if operation=="sum" else "MAX","gapFilling":"NONE","maxPoints":"120"}},
              label="Read-only trial metric")
            report[key]=metric_summary(response,metric,operation)
        except (Exception,SystemExit) as exc:
            report[key]=safe_failure(exc)
    return report

def audit(request,report_path):
    get=lambda url:request(url,label="Read-only cloud inspection")
    report={"readOnly":True,"amveraRequests":0,"permanentMonitorEnabled":False,
      "billingVerified":False,"activationAuthorized":False,"trialMetricsIncludeStatusAndCleanupCalls":True,
      "handlerProjection":estimate(DURATIONS),"handlerProjection31Days":estimate(DURATIONS,days=31)}
    def save():
        report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
        print("Reserve cloud budget: "+json.dumps(report,sort_keys=True),flush=True)
    save()
    # Read only actual cloud inventory, no invocation of a running function.
    require(private_access(get,FID),"Existing QR router not confirmed private")
    g=get(GATEWAYS+"/"+QR_ID)
    before=spec(get,g);caller=integration(before,FID)
    require(digest(before)==OLD_SPEC,"Serving gateway differs; no activation")
    rows=versions(get,FID)
    require(owner(rows,TRIAL_TAG)==TRIAL_VERSION and owner(rows,"manual-qr-v4")==MANUAL_VERSION and owner(rows,"qr-redirect")==INCIDENT_VERSION,"Previously verified version pins differ")
    v=version(get,FID,TRIAL_TAG)
    require(v.get("id")==TRIAL_VERSION and str(v.get("resources",{}).get("memory"))=="268435456","Trial memory allocation not verified")
    _,staged=references(timers(get),caller)
    require(matches(get("https://serverless-triggers.api.cloud.yandex.net/triggers/v1/triggers/"+TRIGGER_ID),FID,caller),"Unexpected original QR trigger")
    if staged:
        require(staged_matches(get("https://serverless-triggers.api.cloud.yandex.net/triggers/v1/triggers/"+staged["id"]),FID,caller,staged["id"]),"Staged QR timer not paused")
        current=owner(rows,LIVE_TAG)
        require(current is not None and (current==INCIDENT_VERSION or exact_live(version(get,FID,LIVE_TAG),staged["id"])),"Unexpected staged candidate")
    report["stagedTimerPaused"]=staged is not None
    require(not any(t.get("id")==TRIAL_TRIGGER for t in timers(get)),"Disposable trial still exists")
    report.update({"tagCapacity":tag_capacity(rows,FID,LIVE_TAG),"bootstrapPaused":True,"disposableRemoved":True,
      "servingPinsVerified":True,"trialMemoryVerified":True})
    save()
    report["trialVersionMetrics"]=read_metrics(request)
    save()
    return report
