"""Assign just one role to the manually created PDF invoker.

Uses the existing GitHub OIDC identity. No credentials or role escalation,
no account or function creation, no version changes, and no invocations.
"""
import json
import os
import sys
import urllib.parse as u
from analytics_pdf_cloud_trial import (
    ACCOUNT, FOLDER, FUNCTIONS, RM, ORG, TrialError, require, request, auth,
    run_identity, wait, inherited_scopes, inspection_label, valid_id, scope_private,
)
from owner_pdf_cloud_deploy import NAME, TAG, labels_for, same, verify_version
from reserve_rollout_preflight import access_rows

FID="d4efheiubajqjon8ie24"
DEPLOY_RUN="50581859912"
ACCOUNT_NAME="hm-owner-pdf-invoker"
ACCOUNTS="https://iam.api.cloud.yandex.net/iam/v1/serviceAccounts"
ROLE="functions.functionInvoker"

def approved_run(env):
    require(env.get("HM_OWNER_PDF_BIND_CONFIRMED")=="true"
            and env.get("HM_PDF_TRIAL_CONFIRMED")=="false"
            and env.get("HM_OWNER_PDF_DEPLOY_CONFIRMED")=="false",
            "Select only the owner_bind switch")
    run_identity({**env,"HM_PDF_TRIAL_CONFIRMED":"true"})

def find_account(get):
    r=get(ACCOUNTS+"?"+u.urlencode({"folderId":FOLDER,"pageSize":"100"}))
    rows=r.get("serviceAccounts",[])
    require(not r.get("nextPageToken") and isinstance(rows,list) and len(rows)<=100
            and all(isinstance(a,dict) and valid_id(a.get("id")) and a.get("folderId")==FOLDER for a in rows),
            "Service account inventory incomplete")
    matches=[a for a in rows if a.get("name")==ACCOUNT_NAME]
    require(len(matches)==1,"Exactly one manually created PDF invoker must exist")
    sid=matches[0]["id"]
    require(sid!=ACCOUNT,"Refusing deployment identity as invoker")
    a=get(ACCOUNTS+"/"+sid)
    require(a.get("id")==sid and a.get("folderId")==FOLDER and a.get("name")==ACCOUNT_NAME,
            "Service account identity not confirmed")
    return sid

def verify_scopes(get,sid):
    cloud=inherited_scopes(get)
    c=get(RM+"/clouds/"+cloud)
    require(c.get("id")==cloud and valid_id(c.get("organizationId")),"Cloud identity changed")
    for p in (RM+"/folders/"+FOLDER,RM+"/clouds/"+cloud,ORG+c["organizationId"]):
        r=get(p+":listAccessBindings?pageSize=100")
        require(scope_private(r) and all(b["subject"]["id"]!=sid for b in access_rows(r)),
                "Invoker has an ancestor assignment or access cannot be verified")

def bind(call):
    def get(url):
        return call(url,label="Read owner PDF invoker" if url.startswith(ACCOUNTS) else inspection_label(url))
    direct=FUNCTIONS+"/functions/"+FID
    access_url=direct+":listAccessBindings?pageSize=100"
    require(same(get(direct),NAME,labels_for(DEPLOY_RUN),FID),"Unexpected PDF function identity")
    sid=find_account(get)
    verify_scopes(get,sid)
    version=get(FUNCTIONS+"/versions:byTag?"+u.urlencode({"functionId":FID,"tag":TAG}))
    require(valid_id(version.get("id")),"Version identity unavailable")
    verify_version(get,FID,version["id"])
    binding={"roleId":ROLE,"subject":{"type":"serviceAccount","id":sid}}
    def read_direct():
        result=get(access_url)
        rows=access_rows(result)
        require(scope_private(result,True) and (not rows or rows==[binding]),
                "Unexpected direct access; existing roles were not changed")
        return rows
    if not read_direct():
        # One additive write to the exact deployed function; never replace access.
        wait(get,call(direct+":updateAccessBindings",{"accessBindingDeltas":[
            {"action":"ADD","accessBinding":binding}]},
            label="Grant only PDF functionInvoker"))
    require(read_direct()==[binding],"Exact direct binding not verified")
    verify_scopes(get,sid)
    require(find_account(get)==sid and same(get(direct),NAME,labels_for(DEPLOY_RUN),FID),
            "Resource identity changed")
    verify_version(get,FID,version["id"])
    result={"ownerPdfFunctionId":FID,"invokerAccountId":sid,"versionTag":TAG,
            "directBindingVerified":True,"ancestorAssignmentsAbsent":True,
            "keyCreated":False,"functionInvoked":False,"amveraEnabled":False}
    print(json.dumps(result,sort_keys=True),flush=True)
    return result

def main():
    approved_run(os.environ)
    iam=auth({**os.environ,"HM_PDF_TRIAL_CONFIRMED":"true"})
    bind(lambda url,data=None,**kw:request(url,iam,data,**kw))

if __name__=="__main__":
    try:main()
    except Exception as e:
        print("PDF invoker configuration stopped: "+(str(e) if isinstance(e,TrialError) else type(e).__name__),
              file=sys.stderr)
        sys.exit(1)
