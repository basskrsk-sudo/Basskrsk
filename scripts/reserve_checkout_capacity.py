"""Bounded read-only checkout tag inventory. No runtime, billing or payment calls."""
import json
from reserve_scanner_release import TAGS,DIRECT_TAG,CONTACT_TAG,WORKER_TAGS,tag_inventory,worker_tag
from reserve_live_activation import NAME,TRIGGER_ID,CALLER_ID,TRIGGERS,operations,versions,timers,need
from reserve_rollout_preflight import FUNCTIONS,GATEWAYS,ROUTES,PAY_HOST,DIRECT_PAY_ID,ROLLBACK,FOLDER,cloud_list,by_name,checkout_gateway,domains,spec,object_list

KNOWN=frozenset((*TAGS,ROLLBACK,"$latest"))

def capacity_report(rows,fid,serving,worker,policies):
    tags=tag_inventory(rows,fid)
    need(serving in TAGS and worker in WORKER_TAGS and serving in tags and worker in tags,"Serving or worker pin absent")
    need(isinstance(policies,list) and all(p.get("functionId")==fid and isinstance(p.get("tag"),str) and p["tag"] in tags for p in policies),"Unexpected scaling policy inventory")
    scaled={p["tag"] for p in policies}
    pinned={tags[serving],tags[worker],tags["$latest"]}
    if ROLLBACK in tags:pinned.add(tags[ROLLBACK])
    return {"readOnly":True,"cloudWrites":0,"functionInvocations":0,"providerRequests":0,
            "customTagCount":len(tags)-1,"tagCountIncludingLatest":len(tags),"assumedLimit":10,
            "directTagExists":DIRECT_TAG in tags,"servingTag":serving,"workerTag":worker,
            "rollbackPresent":ROLLBACK in tags,"unknownTagCount":len(set(tags)-KNOWN),
            "knownTags":[{"tag":tag,"versionId":tags[tag],"servingVersion":tags[tag]==tags[serving],
              "workerVersion":tags[tag]==tags[worker],"latestVersion":tags[tag]==tags["$latest"],
              "protectedVersion":tags[tag] in pinned,"hasScalingPolicy":tag in scaled,
              "tagCountOnVersion":sum(v==tags[tag] for v in tags.values())}
              for tag in sorted(set(tags)&KNOWN)],
            "retirementAuthorized":False,"quotaReasonVerified":False,"billingVerified":False}

def inspect_capacity(get):
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    need(f and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-checkout","Unexpected checkout function")
    fid=f["id"]
    gs=cloud_list(get,GATEWAYS,"apiGateways")
    g=checkout_gateway(gs)
    need(g and g.get("id")==DIRECT_PAY_ID and g.get("folderId")==FOLDER and g.get("status")=="ACTIVE" and domains(g)=={PAY_HOST} and str((g.get("canary") or {}).get("weight","0"))=="0","Unexpected checkout gateway")
    serving,caller=operations(spec(get,g),fid,set(ROUTES))
    need(serving in TAGS and caller==CALLER_ID,"Unexpected checkout route")
    # Identify only the verified maintenance worker. No other gateway or
    # trigger is allowed to reference this function.
    for other in gs:
        if other["id"]!=g["id"]:need(fid not in json.dumps(spec(get,other)),"Another gateway references checkout")
    listed=timers(get)
    refs=[t for t in listed if fid in json.dumps(t)]
    need(len(refs)==1 and refs[0].get("id")==TRIGGER_ID,"Unexpected checkout trigger inventory")
    worker=worker_tag(get(TRIGGERS+"/"+TRIGGER_ID),fid,caller)
    rows=versions(get,fid)
    raw=get(FUNCTIONS+"/functions/"+fid+"/scalingPolicies?pageSize=100")
    need(isinstance(raw,dict) and set(raw)<={"scalingPolicies","nextPageToken"},"Scaling policy inventory unavailable")
    policies=object_list({"scalingPolicies":raw.get("scalingPolicies",[]),"nextPageToken":raw.get("nextPageToken")},"scalingPolicies")
    return capacity_report(rows,fid,serving,worker,policies)
