"""Prepare one fixed private reserve catalog; never modify live checkout."""
import datetime as dt
import json
import re
import time
import urllib.error
import urllib.parse as u
import urllib.request as req

from reserve_catalog_sync import FOLDER, BUCKET, META, LIMIT, stamp, publish_catalog, bucket_privacy_issue
from reserve_rollout_preflight import RM, ORG, access_rows, valid_id

STORAGE = "https://storage.api.cloud.yandex.net/storage/v1/buckets"
IAM = "https://iam.api.cloud.yandex.net/iam/v1/serviceAccounts/"
OPERATIONS = "https://operation.api.cloud.yandex.net/operations/"
DEPLOY = "aje0incu0mskuknm4jf0"
RUNTIME = "aje72hustortsrgjrk88"
MAX_SIZE = 16*1024*1024
REQUIRED = {(DEPLOY,"storage.uploader"),(DEPLOY,"storage.configViewer"),(RUNTIME,"storage.viewer")}
CREATE = {"name":BUCKET,"folderId":FOLDER,"defaultStorageClass":"STANDARD",
          "maxSize":str(MAX_SIZE),"anonymousAccessFlags":{"read":False,"list":False,"configRead":False},
          "versioning":"VERSIONING_DISABLED"}


class Blocked(SystemExit):
    pass


class NoRedirect(req.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None


def require(condition,message):
    if not condition:
        raise Blocked(message)


def transport(method,url,token,body=None):
    p=u.urlsplit(url)
    require(p.scheme=="https" and not p.username and not p.password and not p.port and not p.fragment,"Unexpected cloud endpoint")
    require(any(url.startswith(x) for x in (STORAGE,RM+"/",ORG,IAM,OPERATIONS)),"Unexpected cloud endpoint")
    require(method=="GET" or (method=="POST" and url==STORAGE and body==CREATE) or (method=="PATCH" and url.startswith(STORAGE+"/") and url.endswith(":updateAccessBindings")),"Unexpected catalog control operation")
    if method=="PATCH":
        rows=body.get("accessBindingDeltas",[]) if isinstance(body,dict) else []
        require(bool(rows) and len(rows)<=len(REQUIRED) and all(d["action"]=="ADD" and d["accessBinding"]["subject"]["type"]=="serviceAccount" and (d["accessBinding"]["subject"]["id"],d["accessBinding"]["roleId"]) in REQUIRED for d in rows),"Unexpected catalog role assignment")
    headers={"Authorization":"Bearer "+token,"Accept":"application/json"}
    raw=None
    if body is not None:
        headers["Content-Type"]="application/json"
        raw=json.dumps(body).encode()
    try:
        with req.build_opener(NoRedirect()).open(req.Request(url,data=raw,headers=headers,method=method),timeout=25) as response:
            result=response.read(LIMIT+1)
            require(len(result)<=LIMIT,"Oversized cloud response")
            return response.status,json.loads(result)
    except urllib.error.HTTPError as error:
        return error.code,{}
    except Exception:
        raise Blocked("Cloud catalog control transport failed") from None


def call(control,method,url,label,body=None,allow_missing=False):
    status,result=control(method,url,body)
    if allow_missing and status==404:
        return None
    require(status==200 or (method!="GET" and status in (201,202)),label+": HTTP "+str(status))
    require(isinstance(result,dict),label+": invalid response")
    return result


def bindings(control,resource,label):
    response=call(control,"GET",resource+":listAccessBindings?pageSize=100",label)
    try:
        rows=access_rows(response)
    except Exception:
        raise Blocked(label+": incomplete or invalid bindings") from None
    for row in rows:
        require(row["subject"]["id"] not in {"allUsers","allAuthenticatedUsers"},label+": public access")
    return rows


def parent_access(control):
    f=call(control,"GET",RM+"/folders/"+FOLDER,"Folder identity")
    require(f.get("id")==FOLDER and valid_id(f.get("cloudId")),"Unexpected reserve folder")
    c=call(control,"GET",RM+"/clouds/"+f["cloudId"],"Cloud identity")
    require(c.get("id")==f["cloudId"] and valid_id(c.get("organizationId")),"Unexpected reserve cloud")
    for resource,label in [(RM+"/folders/"+FOLDER,"Folder"),(RM+"/clouds/"+c["id"],"Cloud"),(ORG+c["organizationId"],"Organization")]:
        bindings(control,resource,label+" inherited catalog access")
    print("Catalog parent access checked",flush=True)


def validate_bucket(b):
    require(isinstance(b,dict) and b.get("name")==BUCKET and b.get("folderId")==FOLDER and b.get("id",BUCKET)==BUCKET,"Unexpected catalog bucket identity")
    # Bucket.id is the name, not the IAM resource ID. Never assign roles to
    # a guessed name or to an ID returned from a different resource.
    ident=b.get("resourceId")
    require(isinstance(ident,str) and re.fullmatch(r"[a-z0-9][a-z0-9.-]{2,63}",ident),"Catalog IAM resource ID not confirmed")
    issue=bucket_privacy_issue(b)
    require(issue is None,"Catalog metadata privacy check failed: "+str(issue))
    # Manually created buckets use the console's GiB control. Accept only
    # a bounded size sufficient for one snapshot; do not resize resources.
    capacity=str(b.get("maxSize",""))
    require(re.fullmatch(r"[1-9][0-9]{0,9}",capacity) is not None and LIMIT<=int(capacity)<=1024**3,"Catalog capacity outside approved 2 MiB to 1 GiB range")
    require(b.get("defaultStorageClass")=="STANDARD" and b.get("versioning","VERSIONING_DISABLED")=="VERSIONING_DISABLED","Unexpected bucket class or versioning; no reconfiguration")
    require(not b.get("lifecycleRules") and not (b.get("encryption") or {}).get("rules"),"Unexpected bucket lifecycle or custom encryption")
    return ident


def wait(control,operation,sleep=time.sleep):
    deadline=time.monotonic()+120
    for _ in range(45):
        if operation.get("done") is True:
            require(not operation.get("error"),"Catalog cloud operation failed; inspect console before retry")
            return
        ident=operation.get("id")
        require(isinstance(ident,str) and re.fullmatch(r"[a-z0-9-]{10,64}",ident) and time.monotonic()<deadline,"Catalog operation not confirmed")
        sleep(3)
        operation=call(control,"GET",OPERATIONS+ident,"Catalog operation status")
    raise Blocked("Catalog operation not confirmed")


def confirm_absent(control):
    listing=call(control,"GET",STORAGE+"?"+u.urlencode({"folderId":FOLDER,"pageSize":"100"}),"List buckets before creation")
    rows=listing.get("buckets",[])
    require(not listing.get("nextPageToken") and not (set(listing)-{"buckets","nextPageToken"}) and isinstance(rows,list) and len(rows)<=100,"Bucket list incomplete")
    require(all(isinstance(b,dict) and isinstance(b.get("name"),str) and b.get("folderId")==FOLDER for b in rows),"Unexpected bucket list")
    require(not any(b["name"]==BUCKET for b in rows),"Bucket listed but full metadata unavailable; no creation")
    print("Catalog bucket absent from verified folder listing",flush=True)


def verify_account(control,ident):
    account=call(control,"GET",IAM+ident,"Catalog service account identity")
    require(account.get("id")==ident and account.get("folderId")==FOLDER,"Unexpected catalog service account")


def direct_pairs(rows):
    return {(r["subject"]["id"],r["roleId"]) for r in rows if r["subject"]["type"]=="serviceAccount" and not r.get("celExpression")}


def prepare(control,provision,wait_for=wait):
    parent_access(control)
    b=call(control,"GET",META,"Read catalog bucket",allow_missing=True)
    if b is None:
        require(provision,"Catalog bucket not found or not visible; scheduled run cannot create resources")
        confirm_absent(control)
        for account in (DEPLOY,RUNTIME):
            verify_account(control,account)
        op=call(control,"POST",STORAGE,"Create private catalog bucket",CREATE)
        wait_for(control,op)
        b=call(control,"GET",META,"Verify created catalog bucket")
        print("Private catalog bucket creation confirmed",flush=True)
    ident=validate_bucket(b)
    resource=STORAGE+"/"+u.quote(ident,safe="")
    rows=bindings(control,resource,"Catalog bucket direct access")
    missing=REQUIRED-direct_pairs(rows)
    if missing:
        require(provision,"Required bucket-local roles missing; scheduled run cannot assign IAM")
        for account in sorted({i for i,_ in missing}):
            verify_account(control,account)
        require(ident==validate_bucket(call(control,"GET",META,"Recheck catalog IAM resource")),"Catalog identity changed")
        deltas=[{"action":"ADD","accessBinding":{"roleId":role,"subject":{"id":i,"type":"serviceAccount"}}} for i,role in sorted(missing)]
        op=call(control,"PATCH",resource+":updateAccessBindings","Assign only missing catalog bucket roles",{"accessBindingDeltas":deltas})
        wait_for(control,op)
        rows=bindings(control,resource,"Verify catalog bucket roles")
        require(REQUIRED<=direct_pairs(rows),"Catalog bucket roles not confirmed")
        print("Bucket-local uploader, config viewer and runtime viewer roles verified",flush=True)
    final=call(control,"GET",META,"Recheck catalog privacy")
    require(ident==validate_bucket(final),"Catalog identity changed")
    print("Catalog metadata private; capacity bytes="+str(final["maxSize"])+"; standard storage; scoped roles verified",flush=True)


def prepare_and_publish(iam,file,provision):
    raw=file.read_bytes()
    require(0<len(raw)<=LIMIT,"Unexpected catalog size")
    require(-60<=(dt.datetime.now(dt.timezone.utc)-stamp(raw)).total_seconds()<=1800,"Catalog snapshot not fresh")
    control=lambda method,url,body=None:transport(method,url,iam,body)
    prepare(control,provision)
    publish_catalog(iam,FOLDER,file)
    print("Reserve catalog ready for later checkout integration; no live function, gateway, DNS or payment changes.",flush=True)
