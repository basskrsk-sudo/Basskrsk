"""First deployment only; private renderer, no IAM writes or authorized keys.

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
    FOLDER, FUNCTIONS, MEMORY, TIMEOUT, MAX_BUNDLE, MAX_PDF,
    TrialError, require, request, auth, run_identity, wait, inherited_scopes,
    list_functions, inspection_label, check_quota, scope_private, valid_id,
)
from reserve_rollout_preflight import access_rows

NAME = "hvostmarket-owner-pdf"
TAG = "owner-pdf-v1"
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
        return call(url,label=inspection_label(url))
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
    fid=None
    completed=False
    try:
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
        # Reconfirm privacy and identity before invoking. Access assignment is
        # exclusively a later owner operation on this individual function.
        inherited_scopes(get)
        require(not access_rows(get(direct+":listAccessBindings?pageSize=100")),
                "Unexpected direct function access")
        require(same(get(direct),NAME,labels,fid),"Created function identity changed")
        verify_version(get,fid,v["id"])
        response=call("https://functions.yandexcloud.net/"+fid+"?"+u.urlencode({"tag":TAG,"integration":"raw"}),
                      payload,label="One artificial owner PDF acceptance invocation")
        pdf=validate_fixture_response(response,payload)
        output.write_bytes(pdf)
        print(json.dumps({"ownerPdfFunctionId":fid,"versionTag":TAG,"invokerConfigured":False,
              "bytes":len(pdf),"sha256":hashlib.sha256(pdf).hexdigest(),"fixtureOnly":True,
              "authorizedKeyCreated":False,"amveraEnabled":False,"billingVerified":False}),flush=True)
        completed=True
        return fid
    finally:
        if not completed:
            # Only delete the function positively identified as created by this run.
            if fid:
                try:
                    url=FUNCTIONS+"/functions/"+fid
                    require(same(get(url),NAME,labels,fid),"Cleanup identity mismatch")
                    wait(get,call(url,method="DELETE",label="Delete failed newly created PDF function"))
                    require(not any(x["id"]==fid for x in list_functions(get)),
                            "Function deletion not confirmed")
                    print("Cleaned failed new function: "+NAME,flush=True)
                except Exception:
                    print("Cleanup not confirmed; inspect only this new function: "+NAME+" "+fid,flush=True)
            print("If creation was interrupted, inspect only "+NAME+
                  "; existing infrastructure and IAM were not targeted.",flush=True)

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
