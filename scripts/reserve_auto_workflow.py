"""Verified GitHub OIDC entrypoint for independent catalog and trial steps."""
import os,re,json,base64,time,urllib.request,urllib.error,urllib.parse
from pathlib import Path

folder="b1ga2ubagm7oghmjb5i1"
account="aje0incu0mskuknm4jf0"
audience="https://github.com/basskrsk-sudo"
if os.environ.get("GITHUB_REPOSITORY")!="basskrsk-sudo/Basskrsk" or os.environ.get("GITHUB_REF")!="refs/heads/main" or os.environ.get("GITHUB_WORKFLOW_REF")!="basskrsk-sudo/Basskrsk/.github/workflows/reserve-auto-trial.yml@refs/heads/main" or os.environ.get("GITHUB_EVENT_NAME") not in ("push","workflow_dispatch","schedule"):
    raise SystemExit("Unexpected QR preparation caller")
action=os.environ.get("AUTO_QR_ACTION")
if action not in ("catalog","trial","audit") or (os.environ["GITHUB_EVENT_NAME"]=="schedule" and action!="catalog") or (action=="trial" and os.environ["GITHUB_EVENT_NAME"]!="workflow_dispatch"):
    raise SystemExit("Unexpected QR operation")
def valid_id(value):
    return isinstance(value,str) and bool(re.fullmatch(r"[a-z0-9]{20}",value))
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None
opener=urllib.request.build_opener(NoRedirect)
def request(url,token=None,data=None,form=False,label="API",method=None):
    headers={"Accept":"application/json"}
    if token:
        headers["Authorization"]="Bearer "+token
    body=None
    if data is not None:
        headers["Content-Type"]="application/x-www-form-urlencoded" if form else "application/json"
        body=(urllib.parse.urlencode(data) if form else json.dumps(data)).encode()
    try:
        with opener.open(urllib.request.Request(url,data=body,headers=headers,method=method),timeout=75) as r:
            raw=r.read(8_000_001)
        if len(raw)>8_000_000:
            raise ValueError("Oversized response")
        result=json.loads(raw)
        if not isinstance(result,dict):
            raise ValueError("Unexpected response")
        return result
    except urllib.error.HTTPError as e:
        raise SystemExit(f"{label}: HTTP {e.code}") from None
    except Exception as e:
        raise SystemExit(f"{label}: {type(e).__name__}") from None

url=os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
url+=("&" if "?" in url else "?")+urllib.parse.urlencode({"audience":audience})
jwt=request(url,os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],label="GitHub OIDC")["value"]
print("::add-mask::"+jwt,flush=True)
part=jwt.split(".")[1]
claims=json.loads(base64.urlsafe_b64decode(part+"="*(-len(part)%4)))
expected={"iss":"https://token.actions.githubusercontent.com","sub":"repo:basskrsk-sudo@331745451/Basskrsk@1378691703:ref:refs/heads/main","aud":audience,"ref":"refs/heads/main","repository":"basskrsk-sudo/Basskrsk","repository_id":"1378691703","repository_owner_id":"331745451"}
if any(claims.get(k)!=v for k,v in expected.items()):
    raise SystemExit("Unexpected OIDC identity")
iam=request("https://auth.yandex.cloud/oauth/token",data={"grant_type":"urn:ietf:params:oauth:grant-type:token-exchange","requested_token_type":"urn:ietf:params:oauth:token-type:access_token","audience":account,"subject_token":jwt,"subject_token_type":"urn:ietf:params:oauth:token-type:id_token"},form=True,label="Yandex OIDC exchange")["access_token"]
print("::add-mask::"+iam,flush=True)
print("Verified OIDC identity and cloud authentication")
import sys
sys.path.insert(0,str(Path(os.environ["GITHUB_WORKSPACE"])/"scripts"))
from reserve_auto_trial import run
from reserve_auto_recovery import recover,refresh_catalog
from reserve_auto_budget import audit
tmp=Path(os.environ["RUNNER_TEMP"])
cloud=lambda url,data=None,label="Auto QR",method=None:request(url,iam,data,label=label,method=method)
if action=="catalog":
    refresh_catalog(iam,Path(os.environ["GITHUB_WORKSPACE"]),tmp)
elif action=="audit":
    audit(cloud,tmp/"auto-budget-report.json",include_metrics=os.environ["GITHUB_EVENT_NAME"]=="workflow_dispatch")
else:
    recover(cloud,os.environ,tmp/"auto-recovery-report.json")
    run(cloud,tmp/"auto-preparation.zip",os.environ,tmp/"auto-trial-report.json")
