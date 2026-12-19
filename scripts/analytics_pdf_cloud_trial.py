"""One manually approved, disposable, private PDF trial; never uses live checkout."""
import base64
import hashlib
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse as u
import urllib.request as req
from pathlib import Path
from reserve_rollout_preflight import FOLDER, FUNCTIONS, RM, ORG, scope_private, valid_id

ACCOUNT = "aje0incu0mskuknm4jf0"
AUDIENCE = "https://github.com/basskrsk-sudo"
REPO = "basskrsk-sudo/Basskrsk"
WORKFLOW = REPO + "/.github/workflows/analytics-pdf-pilot.yml@refs/heads/main"
QUOTA = "https://quota-manager.api.cloud.yandex.net/quota-manager/v1/quotaLimits/serverless.functions.count"
MEMORY = "536870912"
TIMEOUT = "30s"
MAX_PDF = 1024 * 1024
MAX_BUNDLE = 3500000

class TrialError(Exception):
    pass

class CloudHTTPError(TrialError):
    def __init__(self, label, status):
        self.status=status
        self.label=label
        super().__init__(f"{label}: HTTP {status}")

def require(ok, message):
    if not ok:
        raise TrialError(message)

class NoRedirect(req.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

def request(url, token=None, data=None, *, form=False, method=None, label="API"):
    headers={"Accept":"application/json"}
    if token:
        headers["Authorization"]="Bearer "+token
    body=None
    if data is not None:
        headers["Content-Type"]="application/x-www-form-urlencoded" if form else "application/json"
        body=(u.urlencode(data) if form else json.dumps(data)).encode()
    try:
        with req.build_opener(NoRedirect()).open(req.Request(url,data=body,headers=headers,method=method),timeout=65) as r:
            raw=r.read(8_000_001)
        require(len(raw)<=8_000_000,"Oversized API response")
        result=json.loads(raw)
        require(isinstance(result,dict),"Unexpected API response")
        return result
    except urllib.error.HTTPError as e:
        raise CloudHTTPError(label,e.code) from None
    except Exception as e:
        raise TrialError(f"{label}: {type(e).__name__}") from None

def run_identity(env):
    require(env.get("GITHUB_REPOSITORY")==REPO and env.get("GITHUB_REF")=="refs/heads/main"
        and env.get("GITHUB_WORKFLOW_REF")==WORKFLOW and env.get("GITHUB_EVENT_NAME")=="workflow_dispatch"
        and env.get("GITHUB_RUN_ATTEMPT")=="1" and env.get("HM_PDF_TRIAL_CONFIRMED")=="true",
        "Only first, explicitly approved manual main run is allowed")
    run=env.get("GITHUB_RUN_ID","")
    require(re.fullmatch(r"[1-9][0-9]{0,19}",run) is not None,"Unexpected run ID")
    return "hm-analytics-pdf-pilot-"+run

def auth(env):
    run_identity(env)
    url=env["ACTIONS_ID_TOKEN_REQUEST_URL"]
    jwt=request(url+("&" if "?" in url else "?")+u.urlencode({"audience":AUDIENCE}),
                env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],label="GitHub OIDC")["value"]
    print("::add-mask::"+jwt,flush=True)
    part=jwt.split(".")[1]
    claims=json.loads(base64.urlsafe_b64decode(part+"="*(-len(part)%4)))
    expected={"iss":"https://token.actions.githubusercontent.com",
        "sub":"repo:basskrsk-sudo@331745451/Basskrsk@1378691703:ref:refs/heads/main",
        "aud":AUDIENCE,"ref":"refs/heads/main","repository":REPO,
        "repository_id":"1378691703","repository_owner_id":"331745451"}
    require(all(claims.get(k)==v for k,v in expected.items()),"Unexpected OIDC identity")
    iam=request("https://auth.yandex.cloud/oauth/token",data={
        "grant_type":"urn:ietf:params:oauth:grant-type:token-exchange",
        "requested_token_type":"urn:ietf:params:oauth:token-type:access_token",
        "audience":ACCOUNT,"subject_token":jwt,"subject_token_type":"urn:ietf:params:oauth:token-type:id_token"
    },form=True,label="Yandex OIDC exchange")["access_token"]
    require(isinstance(iam,str) and bool(iam),"IAM exchange incomplete")
    print("::add-mask::"+iam,flush=True)
    return iam

def wait(get, op, *, sleep=time.sleep, clock=time.monotonic):
    deadline=clock()+180
    while op.get("done") is not True:
        require(clock()<deadline and re.fullmatch(r"[a-z0-9-]{10,64}",op.get("id","")) is not None,
                "Cloud operation not confirmed; inspect console")
        sleep(3)
        op=get("https://operation.api.cloud.yandex.net/operations/"+op["id"])
    require(not op.get("error"),"Cloud operation failed; inspect console")
    result=op.get("response",{})
    require(isinstance(result,dict),"Unexpected operation response")
    return result

def inherited_scopes(get):
    folder=get(RM+"/folders/"+FOLDER)
    require(folder.get("id")==FOLDER and valid_id(folder.get("cloudId")),"Folder identity not confirmed")
    cloud=get(RM+"/clouds/"+folder["cloudId"])
    require(cloud.get("id")==folder["cloudId"] and valid_id(cloud.get("organizationId")),"Cloud identity not confirmed")
    paths=[RM+"/folders/"+FOLDER,RM+"/clouds/"+cloud["id"],ORG+cloud["organizationId"]]
    for path in paths:
        require(scope_private(get(path+":listAccessBindings?pageSize=100")),"Inherited access is public or not verified")
    return cloud["id"]

def list_functions(get):
    result=get(FUNCTIONS+"/functions?"+u.urlencode({"folderId":FOLDER,"pageSize":"100"}))
    rows=result.get("functions",[])
    require(not result.get("nextPageToken") and isinstance(rows,list) and len(rows)<=100
        and all(isinstance(row,dict) and row.get("folderId")==FOLDER and valid_id(row.get("id")) for row in rows),
        "Incomplete function inventory")
    return rows

def inspection_label(url):
    # Fixed labels only: never emit the full URL, response body or credentials.
    if url.startswith(QUOTA+"?"):return "Function-count quota read"
    if url.startswith(RM+"/folders/"):return "Folder access bindings" if ":listAccessBindings" in url else "Folder identity"
    if url.startswith(RM+"/clouds/"):return "Cloud access bindings" if ":listAccessBindings" in url else "Cloud identity"
    if url.startswith(ORG):return "Organization access bindings"
    if url.startswith(FUNCTIONS+"/functions?"):return "Function inventory"
    if url.startswith(FUNCTIONS+"/functions/"):return "Function access bindings" if ":listAccessBindings" in url else "Function identity"
    if url.startswith(FUNCTIONS+"/versions:byTag?"):return "Pilot version inspection"
    if url.startswith("https://operation.api.cloud.yandex.net/operations/"):return "Cloud operation status"
    return "Read-only cloud inspection"

def check_quota(get, cloud):
    try:
        quota=get(QUOTA+"?"+u.urlencode({"resource.id":cloud,"resource.type":"resource-manager.cloud"}))
    except CloudHTTPError as e:
        if e.status!=403 or e.label!="Function-count quota read":
            raise
        # The quota viewer role is distinct from function creation rights.
        # Do not request it or change quotas. The service still enforces the
        # actual cloud-wide quota on the one explicitly approved create.
        print("Function-count quota read forbidden; no quota verified. Conservative single-create fallback may be used.",flush=True)
        return False
    limit,usage=quota.get("limit"),quota.get("usage")
    require(quota.get("quotaId")=="serverless.functions.count"
        and type(limit) in (int,float) and type(usage) in (int,float)
        and math.isfinite(limit) and math.isfinite(usage) and 0<=usage<=limit and limit-usage>=1,
        "No verified free function slot; existing resources left untouched")
    print(json.dumps({"functionQuota":limit,"functionUsage":usage,"billingVerified":False}),flush=True)
    return True

def same_function(row, name, labels, fid=None):
    return (row.get("folderId")==FOLDER and row.get("name")==name
        and row.get("labels")==labels and valid_id(row.get("id"))
        and (fid is None or row.get("id")==fid))

def verify_version(get, fid, expected, env):
    require(inherited_scopes(get) is not None,"Inherited access changed")
    require(scope_private(get(FUNCTIONS+"/functions/"+fid+":listAccessBindings?pageSize=100"),True),
            "Direct function access is not private")
    v=get(FUNCTIONS+"/versions:byTag?"+u.urlencode({"functionId":fid,"tag":"$latest"}))
    require(v.get("id")==expected and v.get("functionId")==fid and v.get("status")=="ACTIVE"
        and "$latest" in v.get("tags",[]) and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler"
        and v.get("environment")==env and str(v.get("resources",{}).get("memory"))==MEMORY
        and v.get("executionTimeout")==TIMEOUT and str(v.get("concurrency"))=="1"
        and v.get("logOptions",{}).get("disabled") is True
        and not any(v.get(k) for k in ("serviceAccountId","secrets","namedServiceAccounts","connectivity",
                                     "storageMounts","mounts","asyncInvocationConfig")),
        "Version is not the expected isolated, log-disabled configuration; no invocation")
    require(int(env["HM_PDF_PILOT_EXPIRES_MS"])>int(time.time()*1000)+35000,
        "Pilot expiry too close; no invocation")

def validate_pdf(response):
    require(response.get("statusCode")==200 and isinstance(response.get("body"),str),"Synthetic function did not return HTTP 200")
    j=json.loads(response["body"])
    require(isinstance(j,dict) and j.get("ok") is True and j.get("synthetic") is True and j.get("pages")==6,
            "Unexpected synthetic result")
    encoded=j.get("pdfBase64","")
    require(isinstance(encoded,str) and len(encoded)<=4*((MAX_PDF+2)//3),"Oversized PDF response")
    pdf=base64.b64decode(encoded,validate=True)
    require(1000<=len(pdf)<=MAX_PDF and pdf.startswith(b"%PDF-")
        and j.get("bytes")==len(pdf) and j.get("sha256")==hashlib.sha256(pdf).hexdigest(),
        "PDF integrity check failed")
    duration,rss=j.get("durationMs"),j.get("rssMiB")
    require(type(duration) is int and 0<=duration<=30000 and type(rss) is int and 0<rss<=512,
        "Invalid cloud resource metrics")
    return pdf,{"ok":True,"synthetic":True,"pages":6,"bytes":len(pdf),"sha256":j["sha256"],
                "durationMs":duration,"rssMiB":rss,"maxInvocationGiBHours":0.5*30/3600,
                "billingVerified":False}

def trial(call,bundle,name,output):
    get=lambda url:call(url,label=inspection_label(url))
    require(re.fullmatch(r"hm-analytics-pdf-pilot-[1-9][0-9]{0,19}",name) is not None,"Unexpected pilot name")
    require(bundle.is_file() and 0<bundle.stat().st_size<=MAX_BUNDLE,"Missing or oversized build bundle")
    labels={"project":"hvostmarket","purpose":"analytics-pdf-pilot","run":name.rsplit("-",1)[1]}
    cloud=inherited_scopes(get)
    print("Inherited folder/cloud/organization access verified private",flush=True)
    quota_verified=check_quota(get,cloud)
    rows=list_functions(get)
    require(not any(row["name"]==name for row in rows),"Pilot name already exists; no reuse")
    if not quota_verified:
        # Default public quota is 10 functions per cloud; the folder is NOT
        # a cloud-wide inventory. Stop conservatively at 9 folder functions,
        # and leave the actual quota decision to the provider, not an estimate.
        require(len(rows)<=8,"Quota unavailable and at least 9 folder functions; no pilot created")
        print(json.dumps({"quotaVerified":False,"folderFunctionCount":len(rows),
                          "maxCreateAttempts":1,"billingVerified":False}),flush=True)
    fid=None
    print("Creating one disposable private function: "+name,flush=True)
    try:
        f=wait(get,call(FUNCTIONS+"/functions",{"folderId":FOLDER,"name":name,
            "description":"Disposable synthetic PDF trial; no production data","labels":labels},label="Create one pilot function"))
        require(same_function(f,name,labels),"Created resource identity not confirmed")
        fid=f["id"]
        require(scope_private(get(FUNCTIONS+"/functions/"+fid+":listAccessBindings?pageSize=100"),True),
                "New resource access not private")
        environment={"HM_PDF_PILOT_ENABLED":"1","HM_PDF_PILOT_EXPIRES_MS":str(int(time.time()*1000)+20*60*1000)}
        v=wait(get,call(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler",
            "description":"Synthetic PDF trial "+name,"resources":{"memory":MEMORY},"executionTimeout":TIMEOUT,
            "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":environment,
            "concurrency":"1","logOptions":{"disabled":True}},label="Create isolated version"))
        require(v.get("functionId")==fid and valid_id(v.get("id")),"Version identity not confirmed")
        verify_version(get,fid,v["id"],environment)
        require(same_function(get(FUNCTIONS+"/functions/"+fid),name,labels,fid),"Function identity changed")
        # No retry, even after timeout or an ambiguous response.
        response=call("https://functions.yandexcloud.net/"+fid+"?"+u.urlencode({"tag":"$latest","integration":"raw"}),
                      {"action":"synthetic-pdf"},label="Single private synthetic invocation")
        pdf,report=validate_pdf(response)
        output.write_bytes(pdf)
        print("Cloud PDF trial: "+json.dumps(report,sort_keys=True),flush=True)
        return report
    finally:
        if fid:
            row=get(FUNCTIONS+"/functions/"+fid)
            require(same_function(row,name,labels,fid),"Cleanup refused: resource identity changed")
            wait(get,call(FUNCTIONS+"/functions/"+fid,method="DELETE",label="Delete only this disposable pilot"))
            require(not any(r["id"]==fid for r in list_functions(get)),"Pilot removal not confirmed; inspect console")
            print("Disposable pilot removed; existing resources untouched",flush=True)
        else:
            print("No confirmed new function ID; if creation was interrupted inspect only "+name,flush=True)

def main():
    name=run_identity(os.environ)
    bundle=Path(os.environ["RUNNER_TEMP"])/"analytics-pdf-input"/"analytics-pdf-pilot.zip"
    output=Path(os.environ["RUNNER_TEMP"])/"cloud-synthetic.pdf"
    iam=auth(os.environ)
    trial(lambda url,data=None,**kw:request(url,iam,data,**kw),bundle,name,output)

if __name__=="__main__":
    try:
        main()
    except Exception as e:
        # Never include an untrusted provider response, credentials or PDF bytes.
        print("PDF pilot stopped: "+(str(e) if isinstance(e,TrialError) else type(e).__name__),file=sys.stderr)
        sys.exit(1)
