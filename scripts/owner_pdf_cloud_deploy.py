"""First deployment only; private renderer + dedicated invoker, no authorized keys.

Run only after explicit free-tier review on main. Never change existing functions,
service accounts, quotas, gateways, triggers, payment settings or Amvera.
"""
import base64
import hashlib
import json
import os
import re
import sys
import urllib.parse as u
from pathlib import Path
from analytics_pdf_cloud_trial import (
    FOLDER, FUNCTIONS, RM, ORG, MEMORY, TIMEOUT, MAX_BUNDLE, MAX_PDF,
    TrialError, require, request, auth, run_identity, wait, inherited_scopes,
    list_functions, inspection_label, check_quota, scope_private, valid_id,
)
from reserve_rollout_preflight import access_rows

ACCOUNTS = "https://iam.api.cloud.yandex.net/iam/v1/serviceAccounts"
NAME = "hvostmarket-owner-pdf"
ACCOUNT_NAME = "hm-owner-pdf-invoker"
TAG = "owner-pdf-v1"
ROLE = "functions.functionInvoker"
ENV = {"HM_OWNER_PDF_ENABLED": "1"}

def labels_for(run):
    require(re.fullmatch(r"[1-9][0-9]{0,19}",run) is not None,"Unexpected run ID")
    return {"project":"hvostmarket","purpose":"owner-pdf","run":run}

def approved_run(env):
    require(env.get("HM_OWNER_PDF_DEPLOY_CONFIRMED")=="true"
            and env.get("HM_PDF_TRIAL_CONFIRMED")=="false",
            "Select only the owner PDF deployment switch")
    run_identity({**env,"HM_PDF_TRIAL_CONFIRMED":"true"})
    return env["GITHUB_RUN_ID"]

def same(row,name,labels,rid=None):
    return (row.get("folderId")==FOLDER and row.get("name")==name
            and row.get("labels")==labels and valid_id(row.get("id"))
            and (rid is None or row.get("id")==rid))

def accounts(get):
    r=get(ACCOUNTS+"?"+u.urlencode({"folderId":FOLDER,"pageSize":"100"}))
    rows=r.get("serviceAccounts",[])
    require(not r.get("nextPageToken") and isinstance(rows,list) and len(rows)<=100
            and all(isinstance(a,dict) and valid_id(a.get("id"))
                    and a.get("folderId")==FOLDER for a in rows),
            "Incomplete service account inventory")
    return rows

def confirm_inherited(get,sid):
    cloud=inherited_scopes(get)
    c=get(RM+"/clouds/"+cloud)
    require(c.get("id")==cloud and valid_id(c.get("organizationId")),"Cloud identity changed")
    for p in (RM+"/folders/"+FOLDER,RM+"/clouds/"+cloud,ORG+c["organizationId"]):
        r=get(p+":listAccessBindings?pageSize=100")
        require(scope_private(r) and all(b["subject"]["id"]!=sid for b in access_rows(r)),
                "New account has a folder/cloud/organization assignment, or privacy is unverified")

def verify_version(get,fid,vid):
    v=get(FUNCTIONS+"/versions:byTag?"+u.urlencode({"functionId":fid,"tag":TAG}))
    require(v.get("id")==vid and v.get("functionId")==fid and v.get("status")=="ACTIVE"
            and TAG in v.get("tags",[]) and v.get("environment")==ENV
            and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler"
            and str(v.get("resources",{}).get("memory"))==MEMORY and v.get("executionTimeout")==TIMEOUT
            and str(v.get("concurrency"))=="1" and v.get("logOptions",{}).get("disabled") is True
            and not any(v.get(k) for k in ("serviceAccountId","secrets","namedServiceAccounts",
                                          "connectivity","storageMounts","mounts","asyncInvocationConfig")),
            "Owner PDF version configuration not verified")

def validate_fixture_response(response,payload):
    require(response.get("statusCode")==200 and isinstance(response.get("body"),str),
            "Candidate synthetic request failed")
    j=json.loads(response["body"])
    require(j.get("ok") is True and j.get("synthetic") is False
            and j.get("requestId")==payload["requestId"] and j.get("period")==payload["report"]["period"]["key"]
            and j.get("pages")==6,"Wrong candidate result")
    encoded=j.get("pdfBase64","")
    require(isinstance(encoded,str) and len(encoded)<=4*((MAX_PDF+2)//3),"Oversized candidate PDF")
    pdf=base64.b64decode(encoded,validate=True)
    require(1000<=len(pdf)<=MAX_PDF and pdf.startswith(b"%PDF-") and j.get("bytes")==len(pdf)
            and j.get("sha256")==hashlib.sha256(pdf).hexdigest(),"Candidate PDF integrity failed")
    return pdf

def deploy(call,bundle,payload,output,run):
    def get(url):
        label="Service account inventory" if url.startswith(ACCOUNTS+"?") else (
            "Service account identity" if url.startswith(ACCOUNTS+"/") else inspection_label(url))
        return call(url,label=label)
    labels=labels_for(run)
    require(bundle.is_file() and 0<bundle.stat().st_size<=MAX_BUNDLE,"Missing or oversized candidate archive")
    require(payload.get("action")=="owner-month-v1"
            and isinstance(payload.get("requestId"),str)
            and len(payload["report"]["points"])==3
            and all(p["name"].startswith("Тестовая точка ") for p in payload["report"]["points"])
            and payload["report"]["current"]["revenue"]==9000,
            "Only the built-in artificial acceptance fixture may be sent")
    cloud=inherited_scopes(get)
    quota_verified=check_quota(get,cloud)
    rows=list_functions(get)
    require(not any(f["name"]==NAME for f in rows),"Owner PDF function already exists; inspect it, no reuse or modification")
    if not quota_verified:
        require(len(rows)<=8,"Unverified quota and insufficient conservative folder headroom")
    require(not any(a["name"]==ACCOUNT_NAME for a in accounts(get)),
            "Owner PDF service account already exists; no reuse or modification")
    sid=fid=None
    completed=False
    try:
        # A newly created identity receives no folder-wide role and no key.
        a=wait(get,call(ACCOUNTS,{"folderId":FOLDER,"name":ACCOUNT_NAME,
                    "description":"Invoker for only the private owner PDF function","labels":labels},
                    label="Create dedicated invoker without key"))
        require(same(a,ACCOUNT_NAME,labels),"Created account identity not confirmed")
        sid=a["id"]
        confirm_inherited(get,sid)
        print("Dedicated invoker created without a key or folder role",flush=True)
        f=wait(get,call(FUNCTIONS+"/functions",{"folderId":FOLDER,"name":NAME,
                    "description":"Private owner PDF; on-demand only","labels":labels},
                    label="Create owner PDF function"))
        require(same(f,NAME,labels),"Created function identity not confirmed")
        fid=f["id"]
        direct=FUNCTIONS+"/functions/"+fid
        require(not access_rows(get(direct+":listAccessBindings?pageSize=100")),
                "New function has unexpected direct access bindings")
        # No public access and no runtime account. Version tag is created once.
        v=wait(get,call(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22",
                    "entrypoint":"index.handler","description":"Owner PDF v1",
                    "resources":{"memory":MEMORY},"executionTimeout":TIMEOUT,"concurrency":"1",
                    "content":base64.b64encode(bundle.read_bytes()).decode(),"environment":ENV,
                    "tag":[TAG],"logOptions":{"disabled":True}},label="Create private pinned version"))
        require(v.get("functionId")==fid and valid_id(v.get("id")),"Version identity not confirmed")
        verify_version(get,fid,v["id"])
        binding={"roleId":ROLE,"subject":{"type":"serviceAccount","id":sid}}
        wait(get,call(direct+":updateAccessBindings",{"accessBindingDeltas":[
            {"action":"ADD","accessBinding":binding}]},label="Grant invoker only on the newly created function"))
        confirm_inherited(get,sid)
        access=get(direct+":listAccessBindings?pageSize=100")
        actual=access_rows(access)
        require(scope_private(access,True) and len(actual)==1
                and actual[0].get("roleId")==ROLE and actual[0].get("subject")==binding["subject"],
                "Unexpected direct function access")
        require(same(get(direct),NAME,labels,fid) and same(get(ACCOUNTS+"/"+sid),ACCOUNT_NAME,labels,sid),
                "Created identities changed")
        verify_version(get,fid,v["id"])
        response=call("https://functions.yandexcloud.net/"+fid+"?"+u.urlencode({"tag":TAG,"integration":"raw"}),
                      payload,label="One artificial owner PDF acceptance invocation")
        pdf=validate_fixture_response(response,payload)
        output.write_bytes(pdf)
        print(json.dumps({"ownerPdfFunctionId":fid,"invokerAccountId":sid,"versionTag":TAG,
              "bytes":len(pdf),"sha256":hashlib.sha256(pdf).hexdigest(),"fixtureOnly":True,
              "authorizedKeyCreated":False,"amveraEnabled":False,"billingVerified":False}),flush=True)
        completed=True
        return fid,sid
    finally:
        if not completed:
            # Only resources positively identified as created by this run.
            # Do not attempt to rediscover/delete uncertain creations by name.
            for rid,endpoint,name in ((fid,FUNCTIONS+"/functions",NAME),(sid,ACCOUNTS,ACCOUNT_NAME)):
                if not rid:continue
                try:
                    url=endpoint+"/"+rid
                    require(same(get(url),name,labels,rid),"Cleanup identity mismatch")
                    wait(get,call(url,method="DELETE",label="Delete failed newly created PDF resource"))
                    print("Cleaned failed new resource: "+name,flush=True)
                except Exception:
                    print("Cleanup not confirmed; inspect only this new resource: "+name+" "+rid,flush=True)
            print("If creation was interrupted, inspect only "+NAME+" and "+ACCOUNT_NAME+
                  "; existing infrastructure was not targeted.",flush=True)

def main():
    run=approved_run(os.environ)
    root=Path(os.environ["RUNNER_TEMP"])/"owner-pdf-input"
    payload=json.loads((root/"owner-fixture.json").read_text(encoding="utf-8"))
    iam=auth({**os.environ,"HM_PDF_TRIAL_CONFIRMED":"true"})
    deploy(lambda url,data=None,**kw:request(url,iam,data,**kw),root/"analytics-pdf-owner-candidate.zip",
           payload,Path(os.environ["RUNNER_TEMP"])/"owner-cloud-fixture.pdf",run)

if __name__=="__main__":
    try:main()
    except Exception as e:
        print("Owner PDF deployment stopped: "+(str(e) if isinstance(e,TrialError) else type(e).__name__),
              file=sys.stderr)
        sys.exit(1)
