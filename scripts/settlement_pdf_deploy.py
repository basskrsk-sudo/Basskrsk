"""Deploy one new, private settlement PDF tag on the previously reviewed function.
Only the explicitly selected manual main workflow can run this. No IAM changes,
new resources, public access, legacy report restoration, or live partner data.
"""
import base64, hashlib, json, os, sys, urllib.parse as u
from pathlib import Path
from cloud_media_auth import (auth, require, run_identity, request, wait,
    inherited_scopes, CloudHTTPError, TrialError)
from reserve_rollout_preflight import FOLDER, FUNCTIONS, RM, ORG, access_rows, scope_private, valid_id

FID="d4efheiubajqjon8ie24"
SA="aje57ev86nf6p6fihdh3"
TAG="settlement-pdf-v1"
ENV={"HM_SETTLEMENT_PDF_ENABLED":"1"}
DIRECT=FUNCTIONS+"/functions/"+FID
BINDING={"roleId":"functions.functionInvoker","subject":{"type":"serviceAccount","id":SA}}
LABELS={"project":"hvostmarket","purpose":"owner-pdf","run":"50581859912"}
MEMORY="268435456"
TIMEOUT="20s"
def approved(env):
    require(env.get("HM_SETTLEMENT_PDF_DEPLOY_CONFIRMED")=="true" and
            env.get("HM_PUBLIC_MEDIA_CONFIRMED")=="false" and env.get("HM_PUBLIC_MEDIA_AUDIT_CONFIRMED")=="false",
            "Select only settlement_pdf_deploy")
    run_identity({**env,"HM_PUBLIC_MEDIA_CONFIRMED":"true"})
def verify_access(get):
    f=get(DIRECT)
    require(f.get("id")==FID and f.get("folderId")==FOLDER and f.get("name")=="hvostmarket-owner-pdf" and f.get("labels")==LABELS,"Existing private PDF function not confirmed")
    cloud_id=inherited_scopes(get)
    cloud=get(RM+"/clouds/"+cloud_id)
    for p in (RM+"/folders/"+FOLDER,RM+"/clouds/"+cloud_id,ORG+cloud["organizationId"]):
        r=get(p+":listAccessBindings?pageSize=100")
        require(scope_private(r) and all(b["subject"]["id"]!=SA for b in access_rows(r)),"Invoker access changed")
    r=get(DIRECT+":listAccessBindings?pageSize=100")
    require(scope_private(r,True) and access_rows(r)==[BINDING],"Exact private invoker binding not confirmed")
def version_url():
    return FUNCTIONS+"/versions:byTag?"+u.urlencode({"functionId":FID,"tag":TAG})
def verify_version(v):
    require(v.get("functionId")==FID and valid_id(v.get("id")) and v.get("status")=="ACTIVE" and TAG in v.get("tags",[]) and v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and v.get("environment")==ENV and str(v.get("resources",{}).get("memory"))==MEMORY and v.get("executionTimeout")==TIMEOUT and str(v.get("concurrency"))=="1" and v.get("logOptions",{}).get("disabled") is True and not any(v.get(k) for k in ("serviceAccountId","secrets","namedServiceAccounts","connectivity","storageMounts","mounts","asyncInvocationConfig")),"Private PDF version settings not confirmed")
def main():
    approved(os.environ)
    root=Path(os.environ["RUNNER_TEMP"])/"settlement-pdf-input"
    bundle=(root/"settlement-pdf.zip").read_bytes()
    require(0<len(bundle)<3500000,"Bundle exceeds limit")
    payload=json.loads((root/"settlement-fixture.json").read_text())
    require(payload.get("action")==TAG and payload.get("report",{}).get("recipient")=="Тестовый получатель","Only synthetic fixture is permitted")
    iam=auth({**os.environ,"HM_PUBLIC_MEDIA_CONFIRMED":"true"})
    call=lambda url,data=None,**kw:request(url,iam,data,**kw)
    get=lambda url:call(url,label="Read verified private PDF resource")
    verify_access(get)
    try:
        old=get(version_url())
    except CloudHTTPError as e:
        require(e.status==404,"Unable to verify absence of tag")
        old=None
    require(old is None,"Tag already exists; no overwrite, inspect current version")
    v=wait(get,call(FUNCTIONS+"/versions",{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":"Settlement PDF on demand v1","resources":{"memory":MEMORY},"executionTimeout":TIMEOUT,"concurrency":"1","content":base64.b64encode(bundle).decode(),"environment":ENV,"tag":[TAG],"logOptions":{"disabled":True}},label="Create one private tagged PDF version"))
    require(v.get("functionId")==FID and valid_id(v.get("id")),"New version identity not confirmed")
    verify_access(get)
    actual=get(version_url());verify_version(actual);require(actual["id"]==v["id"],"Version changed")
    response=call("https://functions.yandexcloud.net/"+FID+"?"+u.urlencode({"tag":TAG,"integration":"raw"}),payload,label="Synthetic acceptance only")
    require(response.get("statusCode")==200 and isinstance(response.get("body"),str),"Synthetic PDF failed")
    result=json.loads(response["body"]);require(result.get("ok") is True and result.get("requestId")==payload["requestId"] and result.get("start")==payload["report"]["period"]["start"] and result.get("end")==payload["report"]["period"]["end"],"Synthetic identity mismatch")
    pdf=base64.b64decode(result["pdfBase64"],validate=True)
    require(1000<=len(pdf)<=1048576 and pdf.startswith(b"%PDF-") and result.get("bytes")==len(pdf) and result.get("sha256")==hashlib.sha256(pdf).hexdigest(),"Synthetic integrity mismatch")
    verify_access(get);verify_version(get(version_url()))
    (Path(os.environ["RUNNER_TEMP"])/"settlement-cloud-fixture.pdf").write_bytes(pdf)
    print("Private settlement PDF tag verified. No actual partner data was used.")
if __name__=="__main__":
    try:main()
    except Exception as e:
        print("Settlement PDF deployment stopped: "+(str(e) if isinstance(e,TrialError) else type(e).__name__)+". No public access or legacy changes.",file=sys.stderr)
        sys.exit(1)
