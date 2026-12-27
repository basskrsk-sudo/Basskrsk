"""Bounded cloud authentication for the manually approved public-media pilot."""
import base64
import json
import os
import re
import time
import urllib.error
import urllib.parse as u
import urllib.request as req
from reserve_rollout_preflight import FOLDER, RM, ORG, scope_private, valid_id

ACCOUNT = "aje0incu0mskuknm4jf0"
AUDIENCE = "https://github.com/basskrsk-sudo"
REPO = "basskrsk-sudo/Basskrsk"
WORKFLOW = REPO + "/.github/workflows/analytics-pdf-pilot.yml@refs/heads/main"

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

def run_identity(env, *, confirmation="HM_PUBLIC_MEDIA_CONFIRMED"):
    require(env.get("GITHUB_REPOSITORY")==REPO and env.get("GITHUB_REF")=="refs/heads/main"
        and env.get("GITHUB_WORKFLOW_REF")==WORKFLOW and env.get("GITHUB_EVENT_NAME")=="workflow_dispatch"
        and env.get("GITHUB_RUN_ATTEMPT")=="1" and env.get(confirmation)=="true",
        "Only first, explicitly approved manual main run is allowed")
    run=env.get("GITHUB_RUN_ID","")
    require(re.fullmatch(r"[1-9][0-9]{0,19}",run) is not None,"Unexpected run ID")
    return "hm-public-media-"+run

def auth(env, *, confirmation="HM_PUBLIC_MEDIA_CONFIRMED"):
    require(confirmation in ("HM_PUBLIC_MEDIA_CONFIRMED", "HM_SALON_MEDIA_STAGE_CONFIRMED"), "Unexpected cloud confirmation")
    run_identity(env, confirmation=confirmation)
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

