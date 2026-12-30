"""Explicit guarded activation of the already deployed private QR version.

Push/inspect only reads. No new resources, tags, IAM, DNS, orders, payments,
MAX subscriptions or mode changes. Operator must review actual billing and
Amvera telemetry before authorizing recurring ten-minute calls. Existing mode
remains forced, and only the independent QR routes can be promoted.
"""
import copy
import datetime as dt
import errno
import http.client
import json
import re
import socket
import ssl
import time
from urllib.request import Request,build_opener
from urllib.error import HTTPError,URLError

from reserve_auto_stage import (LIVE_TAG,STAGE_NAME,STAGE_PAYLOAD,LIVE_PAYLOAD,
    DESC_PREFIX,exact_live,check_pins,staged_matches,staged_rule,publish_request)
from reserve_auto_stage_guard import NAME as BOOTSTRAP_NAME,matches as bootstrap_matches,single_date,finite_single_cron
from reserve_auto_recovery import FID,TRIGGER_ID,OLD_SPEC
from reserve_auto_prepare import digest,proposal,invoke,object_body,write_report,dns_inventory,NEW_HOST,DEPLOYA_ORIGIN,NoRedirect,exact_manual,LEGACY,PRODUCT,public_probe
from reserve_integrated_deploy import require,wait
from reserve_live_activation import TRIGGERS,timers,versions,owner
from reserve_manual_deploy import (OLD,NEW,EXT,HOOK,MAIN,TAG as MANUAL_TAG,
    integration,environment,safe_status,smoke,same_spec,await_spec)
from reserve_rollout_preflight import FOLDER,FUNCTIONS,GATEWAYS,QR_ID,QR_HOST,cloud_list,spec,version,idna,valid_id
from reserve_domain_readiness import CERT,certificates,bounded_rows
from urllib.parse import urlencode

LIVE_TRIGGER="a1sbs4736n0qe38a1q7o"
LIVE_VERSION="d4ei3u97ja9qseafm671"
SOURCE="f9c8d6127ffb63d711ce93475d3cac0995e10d1e"
ECONOMY_VERSION="d4ehqqj0cttqlsa7boei"
ECONOMY_SOURCE="290518e6c3c37c888b52ca48de158cdc33face34"
AFTER_SPEC="e62d4cc37e87d89249ddcb4f07e9157a501d3f6edff54ad74f5167319290c1f1"
CRON="0/5 * * * ? *"
ECONOMY_PAYLOAD="reserve-auto-five-minute-v2"
ECONOMY_DESC="Prepared automatic QR economy v2 "
TEN_CRON="0/10 * * * ? *"
TEN_PAYLOAD="reserve-auto-ten-minute-v3"
TEN_DESC="Prepared automatic QR economy v3 "
TEN_V3_VERSION="d4eldau85384q6q870of"
TEN_V3_SOURCE="e2f46b3338c623183d6ca875c70afe276c9ab664"
SERIAL_PROFILE="serial-v4"
SERIAL_PAYLOAD="reserve-auto-ten-minute-v4"
SERIAL_DESC="Prepared automatic QR economy v4 "
SERIAL_VERSION="d4e582hkb487a491gj3j"
SERIAL_SOURCE="6b9cb1590c3de495373966092237d957cc065e73"
COMBINED_PROFILE="combined-v5"
COMBINED_PAYLOAD="reserve-auto-ten-minute-v5"
COMBINED_DESC="Prepared automatic QR combined v5 "
WARM_PROFILE="warm-first-v6"
WARM_PAYLOAD="reserve-auto-three-minute-v6"
WARM_DESC="Prepared automatic QR warm v6 "
WARM_HELP_DESC="Prepared automatic QR warm v6 customer help "
HELP_ACTIONS=("help-preflight","help-enable","help-rollback")
HELP_CONFIRM="REVIEWED_BUDGET_AND_MAX_CUSTOMER_HELP"
HELP_RETIRE_CONFIRM="REVIEWED_BUDGET_AND_RETIRE_FAILED_QR_TRIAL"
WARM_NOTICE_DESC="Prepared automatic QR warm v6 route notices "
NOTICE_ACTIONS=("notice-preflight","notice-enable","notice-rollback","notice-resume")
HOTFIX_ACTIONS=("health-hotfix-preflight","health-hotfix-enable")
BUDGET_ACTIONS=("budget-preflight","budget-enable")
HOTFIX_CONFIRM="REVIEWED_QR_HEALTH_HOTFIX"
HOTFIX_ROTATE_CONFIRM="REVIEWED_QR_HEALTH_HOTFIX_AND_REPLACE_OLD_ROLLBACK"
NOTICE_CONFIRM="REVIEWED_BUDGET_AND_MAX_ROUTE_NOTICES"
NOTICE_ROTATE_CONFIRM="REVIEWED_BUDGET_AND_REPLACE_HELP_ROLLBACK"
NOTICE_RESUME_CONFIRM="REVIEWED_BUDGET_AND_RESUME_MAX_NOTICES"
WARM_CRON="0/3 * * * ? *"
WARM_CONFIRM="REVIEWED_ACCOUNT_BILLING_AND_V6_ACTIVATION"
WARM_FINITE_CONFIRM="RUN_SIX_FINITE_V6_TIMER_EVENTS"
STAGED_V6_ACTIONS=("start-v6-monitor","promote-v6-monitor")
DIAGNOSTIC_VERSION="d4e52nt3ksp7ret3orkb"
DIAGNOSTIC_SHA="6d946a8b886f4a8cb62f4239da420c079d83b732607138b4d0c46297070eaa69"
COMBINED_DURATIONS=(10581,810,853,10807,1019,1371)
STATUS_RETRY_DELAYS=(8,20)
TRANSIENT_STATUS_CODES=frozenset((429,502,503,504))
TRANSIENT_TRANSPORT_CODES=frozenset(("TimeoutError","ConnectionResetError","RemoteDisconnected",
    "ConnectionRefusedError","ConnectionAbortedError","BrokenPipeError","TemporaryDNS",
    "NetworkUnreachable","HostUnreachable","NetworkDown"))
RECENT_DURATIONS=(1855,10359,2361,9992,9145,1555,10082)
PRIOR_DURATIONS=(9214,11370,9470,9944,1771,2872)
CONFIRM="REVIEWED_50_PERCENT_BUDGET_AND_AMVERA"
STATUS="/q/status"

def authorize(settings):
    action=settings.get("AUTO_QR_ACTION","inspect")
    event=settings.get("GITHUB_EVENT_NAME")
    require(action in ("inspect","activate","activate-v5","activate-v6","verify-v6-timer","rollback")+STAGED_V6_ACTIONS+HELP_ACTIONS+NOTICE_ACTIONS+HOTFIX_ACTIONS+BUDGET_ACTIONS and event in ("push","workflow_dispatch"),"Unexpected release operation")
    require(action=="inspect" or event=="workflow_dispatch","Live changes require explicit manual workflow")
    require(action not in ("activate","activate-v5") or settings.get("AUTO_QR_CONFIRM")==CONFIRM,"Review actual billing and Amvera metrics before activation")
    require(action not in ("activate-v6",)+STAGED_V6_ACTIONS or settings.get("AUTO_QR_CONFIRM")==WARM_CONFIRM,"Review whole-account billing before v6 activation")
    require(action!="verify-v6-timer" or settings.get("AUTO_QR_CONFIRM")==WARM_FINITE_CONFIRM,"Explicit approval required for six finite v6 timer events only")
    require(action not in ("help-enable","help-rollback") or settings.get("AUTO_QR_CONFIRM")==HELP_CONFIRM or
            action=="help-enable" and settings.get("AUTO_QR_CONFIRM")==HELP_RETIRE_CONFIRM,"Explicit MAX help release or rollback confirmation required")
    require(action not in ("notice-enable","notice-rollback") or settings.get("AUTO_QR_CONFIRM")==NOTICE_CONFIRM or
            action=="notice-enable" and settings.get("AUTO_QR_CONFIRM")==NOTICE_ROTATE_CONFIRM,"Explicit MAX notice release or rollback confirmation required")
    require(action!="notice-resume" or settings.get("AUTO_QR_CONFIRM")==NOTICE_RESUME_CONFIRM,"Explicit existing notice version resume confirmation required")
    require(action!="health-hotfix-enable" or settings.get("AUTO_QR_CONFIRM") in (HOTFIX_CONFIRM,HOTFIX_ROTATE_CONFIRM),"Explicit QR health hotfix review required")
    if action=="budget-enable":
        from reserve_ydb_budget_release import CONFIRM as budget_confirm, ROTATE_CONFIRM
        require(settings.get("AUTO_QR_CONFIRM") in (budget_confirm,ROTATE_CONFIRM),"Review actual whole-account billing before budget release")
    return action

def every_minute(value):
    if not isinstance(value,str):return False
    p=value.split()
    if len(p)==5:p.append("*")
    if len(p)!=6:return False
    m,h,d,mo,w,y=p
    if (h,mo,y)!=("*","*","*") or (d,w) not in (("*","?"),("?","*"),("*","*")):return False
    if m in ("*","0/1","*/1","0-59/1","0-59"):return True
    v=m.split(",")
    return len(v)==60 and all(re.fullmatch(r"[0-5]?[0-9]",x) for x in v) and {int(x) for x in v}==set(range(60))

def every_five_minutes(value):
    if not isinstance(value,str):return False
    p=value.split()
    if len(p)==5:p.append("*")
    if len(p)!=6:return False
    m,h,d,mo,w,y=p
    if (h,mo,y)!=("*","*","*") or (d,w) not in (("*","?"),("?","*"),("*","*")):return False
    if m in ("0/5","*/5","0-59/5","0-55/5"):return True
    v=m.split(",")
    return len(v)==12 and all(re.fullmatch(r"[0-5]?[0-9]",x) for x in v) and {int(x) for x in v}==set(range(0,60,5))


def every_ten_minutes(value):
    if not isinstance(value,str):return False
    p=value.split()
    if len(p)==5:p.append("*")
    if len(p)!=6:return False
    m,h,d,mo,w,y=p
    if (h,mo,y)!=("*","*","*") or (d,w) not in (("*","?"),("?","*"),("*","*")):return False
    if m in ("0/10","*/10","0-59/10","0-50/10"):return True
    v=m.split(",")
    return len(v)==6 and all(re.fullmatch(r"[0-5]?[0-9]",x) for x in v) and {int(x) for x in v}==set(range(0,60,10))


def every_three_minutes(value):
    if not isinstance(value,str):return False
    p=value.split()
    if len(p)==5:p.append("*")
    if len(p)!=6:return False
    m,h,d,mo,w,y=p
    if (h,mo,y)!=("*","*","*") or (d,w) not in (("*","?"),("?","*"),("*","*")):return False
    if m in ("0/3","*/3","0-59/3","0-57/3"):return True
    v=m.split(",")
    return len(v)==20 and all(re.fullmatch(r"[0-5]?[0-9]",x) for x in v) and {int(x) for x in v}==set(range(0,60,3))


def finite_warm_slots(cron):
    # Six exact UTC slots, on a single calendar date. No recurring cron.
    if not isinstance(cron,str):return None
    p=cron.split()
    if len(p)!=6 or p[4]!="?":return None
    m,h,d,mo,_,y=p
    if not all(re.fullmatch(r"[0-9]{1,2}",x) for x in (h,d)) or not re.fullmatch(r"[0-9]{4}",y):return None
    months={x:i+1 for i,x in enumerate(("JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"))}
    month=int(mo) if re.fullmatch(r"[0-9]{1,2}",mo) else months.get(mo.upper())
    if not month:return None
    if re.fullmatch(r"[0-9]{1,2}-[0-9]{1,2}/3",m):
        a,b=map(int,m[:-2].split("-"))
        if b-a!=15:return None
        values=list(range(a,b+1,3))
    else:
        v=m.split(",")
        if len(v)!=6 or not all(re.fullmatch(r"[0-9]{1,2}",x) for x in v):return None
        values=sorted(map(int,v))
    if values!=list(range(values[0],values[0]+16,3)) or values[0]%3 or not 0<=values[0]<=42 or not 2026<=int(y)<=2099:return None
    try:return tuple(int(dt.datetime(int(y),month,int(d),int(h),n,tzinfo=dt.timezone.utc).timestamp()*1000) for n in values)
    except ValueError:return None


def live_rule(caller,cadence=5,profile=None):
    require(profile is None or cadence==10 and profile in (SERIAL_PROFILE,COMBINED_PROFILE) or cadence==3 and profile==WARM_PROFILE,"Invalid monitor profile")
    # The exact same function, version alias, service account and trigger.
    r=staged_rule(FID,caller,"0 0 14 12 ? 2026")
    require(cadence in (5,10) or cadence==3 and profile==WARM_PROFILE,"Unsupported live schedule")
    r["timer"].update(cronExpression=WARM_CRON if cadence==3 else TEN_CRON if cadence==10 else CRON,payload=WARM_PAYLOAD if cadence==3 else COMBINED_PAYLOAD if profile==COMBINED_PROFILE else SERIAL_PAYLOAD if profile==SERIAL_PROFILE else TEN_PAYLOAD if cadence==10 else ECONOMY_PAYLOAD)
    return r

def timer_kind(t,caller):
    # Recognize a partial update ONLY for stopping/restoring this exact
    # resource. Mixed states are never valid for promotion or activation.
    try:
        if t.get("id")!=LIVE_TRIGGER or t.get("status") not in ("ACTIVE","PAUSED"):return "unknown"
        rule=t["rule"]["timer"];cron=rule["cronExpression"];payload=rule["payload"]
        finite=single_date(cron);minute=every_minute(cron);five=every_five_minutes(cron);ten=every_ten_minutes(cron)
        three=every_three_minutes(cron);warm_finite=finite_warm_slots(cron) is not None
        if not (finite or minute or five or ten or three or warm_finite) or payload not in (STAGE_PAYLOAD,LIVE_PAYLOAD,ECONOMY_PAYLOAD,TEN_PAYLOAD,SERIAL_PAYLOAD,COMBINED_PAYLOAD,WARM_PAYLOAD):return "unknown"
        x=copy.deepcopy(t)
        x["rule"]["timer"].update(cronExpression="0 0 14 12 ? 2026",payload=STAGE_PAYLOAD)
        if not staged_matches(x,FID,caller,LIVE_TRIGGER,paused=False):return "unknown"
        if finite and payload==STAGE_PAYLOAD:return "staged"
        if five and payload==ECONOMY_PAYLOAD:return "live"
        if ten and payload==TEN_PAYLOAD:return "live10"
        if ten and payload==SERIAL_PAYLOAD:return "live10v4"
        if ten and payload==COMBINED_PAYLOAD:return "live10v5"
        if three and payload==WARM_PAYLOAD:return "live3v6"
        if warm_finite and payload==WARM_PAYLOAD:return "finite3v6"
        if minute and payload==LIVE_PAYLOAD:return "legacy"
        return "mixed"
    except (Exception,SystemExit):return "unknown"

def gateway_pair(actual):
    # Reconstruct the exact pre-release spec from either known configuration.
    # A provider normalization that would prevent a later verified rollback
    # is NOT accepted as a successful cutover.
    if digest(actual)==OLD_SPEC:
        old=copy.deepcopy(actual);kind="manual"
    else:
        require(set(actual.get("paths",{}))==OLD|NEW|{STATUS},"Unknown QR gateway specification")
        old=copy.deepcopy(actual);old["paths"].pop(STATUS)
        for p in NEW:
            for op in old["paths"][p].values():op[EXT]["tag"]=MANUAL_TAG
        require(digest(old)==OLD_SPEC,"Exact old specification cannot be reconstructed")
        kind="automatic"
    caller=integration(old,FID)
    baseline=proposal(old,FID,LIVE_TAG)
    require(digest(baseline)==AFTER_SPEC,"Proposed automatic gateway changed")
    # Let the immutable runtime enforce its origin allowlist. Override any
    # gateway-wide CORS rule on this one status path only (YC path extension).
    after=copy.deepcopy(baseline)
    after["paths"][STATUS]["x-yc-apigateway-cors"]={"origin":False}
    if kind=="automatic":
        if same_spec(actual,baseline):
            # Recognize the exact old specification for verified rollback.
            # New promotion always requests and reads back the stricter spec.
            after=baseline
        else:require(same_spec(actual,after),"Automatic gateway has unexpected changes")
    return old,after,caller,kind

def gateway_binding(g):
    """Only the known gateway and its optional dedicated product QR domain.

    Never filter out disabled/unknown attachments. The exact binding and
    certificate must survive every spec-only change; no domain write here.
    """
    require(g.get("id")==QR_ID and g.get("folderId")==FOLDER and
            g.get("status")=="ACTIVE" and g.get("domain")==QR_HOST,
            "Unexpected QR gateway identity")
    rows=g.get("attachedDomains",[])
    require(isinstance(rows,list) and len(rows)<=1,"Unexpected QR domain inventory")
    if not rows:return None
    d=rows[0]
    require(isinstance(d,dict) and isinstance(d.get("domain"),str) and
            idna(d["domain"].removesuffix("."))==NEW_HOST and
            d.get("enabled") is True and valid_id(d.get("domainId")) and
            valid_id(d.get("certificateId")),"Unexpected QR domain binding")
    return (NEW_HOST,d["domainId"],d["certificateId"])


def same_gateway_binding(get,expected):
    require(gateway_binding(get(GATEWAYS+"/"+QR_ID))==expected,
            "QR domain/certificate binding changed")


def economy_env(env,sha,cadence=5):
    require(cadence in (5,10),"Unexpected economy cadence")
    require(isinstance(sha,str) and re.fullmatch(r"[a-f0-9]{40}",sha),"Invalid economy source SHA")
    return {**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":LIVE_TRIGGER,
            "RESERVE_AUTO_CADENCE_MINUTES":str(cadence),"RESERVE_AUTO_SOURCE_SHA":sha}


def economy_source(v,env=None):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"];sha=e.get("RESERVE_AUTO_SOURCE_SHA")
    if v.get("id")!=ECONOMY_VERSION or sha!=ECONOMY_SOURCE or e.get("RESERVE_AUTO_CADENCE_MINUTES")!="5" or v.get("description")!=ECONOMY_DESC+sha:return None
    normalized={**v,"description":DESC_PREFIX+sha}
    if not exact_live(normalized,LIVE_TRIGGER,None if env is None else economy_env(env,sha)):return None
    return sha


def ten_source(v,env=None):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"];sha=e.get("RESERVE_AUTO_SOURCE_SHA")
    if v.get("id") in (LIVE_VERSION,ECONOMY_VERSION) or not isinstance(sha,str) or not re.fullmatch(r"[a-f0-9]{40}",sha) or e.get("RESERVE_AUTO_CADENCE_MINUTES")!="10" or v.get("description")!=TEN_DESC+sha:return None
    normalized={**v,"description":DESC_PREFIX+sha}
    if not exact_live(normalized,LIVE_TRIGGER,None if env is None else economy_env(env,sha,10)):return None
    return sha


def serial_env(env,sha):
    return {**economy_env(env,sha,10),"RESERVE_AUTO_PROBE_PROFILE":SERIAL_PROFILE}


def serial_source(v,env=None):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"];sha=e.get("RESERVE_AUTO_SOURCE_SHA")
    if v.get("id")!=SERIAL_VERSION or sha!=SERIAL_SOURCE or e.get("RESERVE_AUTO_CADENCE_MINUTES")!="10" or e.get("RESERVE_AUTO_PROBE_PROFILE")!=SERIAL_PROFILE or v.get("description")!=SERIAL_DESC+sha:return None
    normalized={**v,"description":DESC_PREFIX+sha}
    if not exact_live(normalized,LIVE_TRIGGER,None if env is None else serial_env(env,sha)):return None
    return sha


def combined_env(env,sha):
    return {**economy_env(env,sha,10),"RESERVE_AUTO_PROBE_PROFILE":COMBINED_PROFILE}


def combined_source(v,env=None):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"];sha=e.get("RESERVE_AUTO_SOURCE_SHA")
    if (v.get("id") in (LIVE_VERSION,ECONOMY_VERSION,TEN_V3_VERSION,SERIAL_VERSION,DIAGNOSTIC_VERSION)
            or not isinstance(sha,str) or not re.fullmatch(r"[a-f0-9]{40}",sha)
            or e.get("RESERVE_AUTO_CADENCE_MINUTES")!="10" or e.get("RESERVE_AUTO_PROBE_PROFILE")!=COMBINED_PROFILE
            or e.get("RESERVE_AUTO_REQUEST_PROBE") is not None or v.get("description")!=COMBINED_DESC+sha):return None
    normalized={**v,"description":DESC_PREFIX+sha}
    if not exact_live(normalized,LIVE_TRIGGER,None if env is None else combined_env(env,sha)):return None
    return sha


def warm_env(env,sha):
    require(isinstance(sha,str) and re.fullmatch(r"[a-f0-9]{40}",sha),"Invalid v6 source SHA")
    return {**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":LIVE_TRIGGER,
            "RESERVE_AUTO_CADENCE_MINUTES":"3","RESERVE_AUTO_SOURCE_SHA":sha,"RESERVE_AUTO_PROBE_PROFILE":WARM_PROFILE}


def help_predecessor(v):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    match=re.fullmatch(re.escape(WARM_HELP_DESC)+r"([a-f0-9]{40}) ([a-z0-9]{20})",v.get("description",""))
    if not match or match[1]!=v["environment"].get("RESERVE_AUTO_SOURCE_SHA") or v["environment"].get("RESERVE_MAX_CUSTOMER_HELP")!="1" or match[2]==v.get("id"):return None
    return match[2]


def notice_predecessor(v):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"]
    match=re.fullmatch(re.escape(WARM_NOTICE_DESC)+r"([a-f0-9]{40}) ([a-z0-9]{20})",v.get("description",""))
    if not match or match[1]!=e.get("RESERVE_AUTO_SOURCE_SHA") or e.get("RESERVE_AUTO_ROUTE_NOTICES")!="1" or e.get("RESERVE_MAX_CUSTOMER_HELP")!="1" or match[2]==v.get("id"):return None
    return match[2]


def warm_source(v,env=None):
    if not isinstance(v,dict) or not isinstance(v.get("environment"),dict):return None
    e=v["environment"];sha=e.get("RESERVE_AUTO_SOURCE_SHA")
    if (not isinstance(sha,str) or not re.fullmatch(r"[a-f0-9]{40}",sha)
            or e.get("RESERVE_AUTO_CADENCE_MINUTES")!="3" or e.get("RESERVE_AUTO_PROBE_PROFILE")!=WARM_PROFILE
            or e.get("RESERVE_AUTO_REQUEST_PROBE") is not None):return None
    notice_enabled=notice_predecessor(v) is not None
    help_enabled=help_predecessor(v) is not None or notice_enabled
    if not help_enabled and (v.get("description")!=WARM_DESC+sha or "RESERVE_MAX_CUSTOMER_HELP" in e):return None
    if not notice_enabled and "RESERVE_AUTO_ROUTE_NOTICES" in e:return None
    expected=None if env is None else {**warm_env(env,sha),**({"RESERVE_MAX_CUSTOMER_HELP":"1"} if help_enabled else {}),**({"RESERVE_AUTO_ROUTE_NOTICES":"1"} if notice_enabled else {})}
    return sha if exact_live({**v,"description":DESC_PREFIX+sha},LIVE_TRIGGER,expected) else None

def legacy_version(v,env=None):
    expected=None if env is None else {**env,"RESERVE_AUTO_ROUTER":"1","RESERVE_AUTO_TRIGGER_ID":LIVE_TRIGGER}
    return v.get("id")==LIVE_VERSION and v.get("description")==DESC_PREFIX+SOURCE and exact_live(v,LIVE_TRIGGER,expected) and "RESERVE_AUTO_CADENCE_MINUTES" not in v.get("environment",{})


def candidate(get):
    v=version(get,FID,LIVE_TAG)
    require(legacy_version(v) or economy_source(v) or (v.get("id")==TEN_V3_VERSION and ten_source(v)==TEN_V3_SOURCE) or serial_source(v) or combined_source(v) or warm_source(v),"Prepared live version differs")
    require(owner(versions(get,FID),LIVE_TAG)==v["id"],"Live alias changed")
    return v


# Exact live read-only audit 52773339174 (30 December 2026).
# This pin alone is NOT permission to publish or rewrite a gateway.
ATTACHED_BUDGET_SPEC="618e4176b63f6e9d56c19c09be806a115c20cfb95c96358fca8a7002b91c811b"

def without_attached_server(actual,binding):
    """Produce a proof copy, excluding only the verified custom QR host."""
    from urllib.parse import urlsplit
    require(isinstance(binding,tuple) and len(binding)==3 and binding[0]==NEW_HOST
            and all(valid_id(x) for x in binding[1:]),"Known attached QR domain required")
    rows=actual.get("servers")
    require(isinstance(rows,list) and len(rows)==2,"Unexpected gateway server list")
    names=[]
    for row in rows:
        require(isinstance(row,dict) and set(row) in ({"url"},{"url","description"})
                and isinstance(row.get("url"),str)
                and ("description" not in row or isinstance(row["description"],str)),
                "Unexpected gateway server fields")
        try:
            u=urlsplit(row["url"])
            host=idna(u.hostname) if u.hostname else None
            good=u.scheme=="https" and u.username is None and u.password is None and u.port is None and u.path in ("","/") and not u.query and not u.fragment
        except (ValueError,TypeError,AttributeError,UnicodeError):
            raise SystemExit("Unexpected gateway server URL") from None
        require(good and host in (QR_HOST,NEW_HOST),"Unexpected gateway server URL")
        names.append(host)
    require(set(names)=={QR_HOST,NEW_HOST},"Exact technical and attached servers required")
    proof=copy.deepcopy(actual)
    proof["servers"]=[copy.deepcopy(rows[names.index(QR_HOST)])]
    return proof

def budget_gateway_pair(actual,binding):
    """Alias-only release proof; never used for gateway activation/rollback."""
    require(isinstance(actual,dict) and isinstance(actual.get("paths"),dict)
            and isinstance(actual["paths"].get(STATUS),dict)
            and actual["paths"][STATUS].get("x-yc-apigateway-cors")=={"origin":False},
            "Budget release requires strict public status CORS")
    try:
        old,_,caller,kind=gateway_pair(actual)
    except SystemExit:
        require(digest(actual)==ATTACHED_BUDGET_SPEC,"Attached gateway differs from reviewed audit")
        proof=without_attached_server(actual,binding)
        old,_,caller,kind=gateway_pair(proof)
    require(kind=="automatic","Budget release requires existing automatic gateway")
    # Guard the actual full specification throughout alias publication/rollback.
    return old,copy.deepcopy(actual),caller,kind

def inventory(get,budget_only=False):
    g=get(GATEWAYS+"/"+QR_ID)
    binding=gateway_binding(g)
    actual=spec(get,g)
    before,after,caller,route=(budget_gateway_pair(actual,binding) if budget_only else gateway_pair(actual))
    check_pins(get)
    candidate(get)
    for other in cloud_list(get,GATEWAYS,"apiGateways"):
        if other["id"]!=QR_ID:require(FID not in json.dumps(spec(get,other)),"Other gateway references QR function")
    refs=[r for r in timers(get) if r.get("name") in (BOOTSTRAP_NAME,STAGE_NAME) or FID in json.dumps(r)]
    require(len(refs)==2 and {r.get("id") for r in refs}=={TRIGGER_ID,LIVE_TRIGGER},"Unexpected QR trigger inventory")
    require(bootstrap_matches(get(TRIGGERS+"/"+TRIGGER_ID),FID,caller),"Original bootstrap not paused")
    t=get(TRIGGERS+"/"+LIVE_TRIGGER)
    require(timer_kind(t,caller)!="unknown","Unexpected prepared trigger rule")
    return g,before,after,caller,route,t

def private_status_transport_code(error):
    """Fixed diagnostic codes for the exact read-only private-status call.

    urllib wraps socket/DNS/TLS failures in URLError. Inspect its typed reason,
    not exception text. Certificate failures, permanent DNS failures, malformed
    input and unknown causes remain terminal. Never log the reason or URL.
    """
    if isinstance(error,HTTPError):
        return "HTTPError"
    reason=error.reason if isinstance(error,URLError) else error
    if isinstance(reason,ssl.SSLCertVerificationError):
        return "TLSVerificationError"
    if isinstance(reason,ssl.SSLError):
        return "TLSFailure"
    if isinstance(reason,socket.gaierror):
        return "TemporaryDNS" if reason.errno==socket.EAI_AGAIN else "DNSFailure"
    if isinstance(reason,http.client.RemoteDisconnected):
        return "RemoteDisconnected"
    if isinstance(reason,TimeoutError):
        return "TimeoutError"
    if isinstance(reason,OSError):
        code={errno.ETIMEDOUT:"TimeoutError",errno.ECONNRESET:"ConnectionResetError",
            errno.ECONNREFUSED:"ConnectionRefusedError",errno.ECONNABORTED:"ConnectionAbortedError",
            errno.EPIPE:"BrokenPipeError",errno.ENETUNREACH:"NetworkUnreachable",
            errno.EHOSTUNREACH:"HostUnreachable",errno.ENETDOWN:"NetworkDown"}.get(reason.errno)
        if code:return code
        # Some Python socket exceptions have no errno.
        for kind in (ConnectionResetError,ConnectionRefusedError,ConnectionAbortedError,BrokenPipeError):
            if isinstance(reason,kind):return kind.__name__
    return "URLError" if isinstance(error,URLError) else "UnclassifiedTransportError"


class TransientPrivateStatus(SystemExit):
    """Only allowlisted temporary failures of the exact read-only action."""
    def __init__(self,reason):
        self.reason=reason
        super().__init__("Temporary private QR status failure: "+reason)


def read_status(request,tag=LIVE_TAG):
    try:
        envelope=invoke(request,FID,tag,{"action":"reserve-auto-status"})
    except SystemExit as error:
        # The authenticated workflow transport emits a fixed label and safe
        # HTTP code/type. Never retry IAM, malformed payload or unknown errors.
        label="Private QR read-only invocation: "
        transient={label+"HTTP "+str(code):"http_"+str(code) for code in TRANSIENT_STATUS_CODES}
        transient.update({label+name:"transport_"+name for name in TRANSIENT_TRANSPORT_CODES})
        if str(error) not in transient:raise
        raise TransientPrivateStatus(transient[str(error)]) from None
    code=envelope.get("statusCode")
    if code in TRANSIENT_STATUS_CODES:
        # Known auto_router failure may be YDB, function runtime or network;
        # do not invent the root cause or count this as an observation.
        try:body=json.loads(envelope["body"])
        except (KeyError,TypeError,ValueError):body=None
        if isinstance(body,dict) and body.get("ok") is False and body.get("stage")=="auto_router":
            raise TransientPrivateStatus("router_http_"+str(code))
        if code in (429,502,504) and not (isinstance(body,dict) and "stage" in body):
            raise TransientPrivateStatus("envelope_http_"+str(code))
    s=object_body(envelope).get("status")
    require(isinstance(s,dict) and s.get("mode") in ("force_main","force_reserve","auto") and type(s.get("revision")) is int and s["revision"]>=0 and s.get("target") in ("main","reserve","hold") and s.get("main") in ("healthy","down","uncertain","unknown"),"Invalid live status")
    require(all(type(s.get(k)) is bool for k in ("reserveReady","mainHealthy","telemetryFresh")) and type(s.get("healthy")) is int and 0<=s["healthy"]<=6 and type(s.get("failures")) is int and 0<=s["failures"]<=3,"Invalid observation counters")
    result={k:s[k] for k in ("mode","revision","target","main","mainHealthy","reserveReady","telemetryFresh","healthy","failures")}
    cadence=s.get("cadenceMinutes",1)
    require(type(cadence) is int and cadence in (1,3,5,10),"Invalid monitor cadence")
    result["cadenceMinutes"]=cadence
    if cadence in (3,5,10):
        at=s.get("sampleAt");duration=s.get("observationMs")
        require(at is None or type(at) is int and at>=0 and at//60000%cadence==0,"Invalid observation time")
        require(duration is None or type(duration) is int and 0<=duration<=60000,"Invalid observation duration")
        result.update(sampleAt=at,observationMs=duration)
        if s.get("probeProfile") in (SERIAL_PROFILE,COMBINED_PROFILE) and cadence==10:
            profile=s["probeProfile"]
            result["probeProfile"]=profile
            if profile==COMBINED_PROFILE:
                require(isinstance(s.get("sourceSha"),str) and re.fullmatch(r"[a-f0-9]{40}",s["sourceSha"]),"Invalid v5 runtime source")
                result["sourceSha"]=s["sourceSha"]
            if s.get("sampleProfile")==profile:
                d=s.get("readiness")
                require(isinstance(d,dict) and set(d)=={"form","catalog","maintenance"} and all(type(x) is bool for x in d.values()),"Invalid reserve readiness diagnostics")
                if profile==COMBINED_PROFILE:
                    require(s.get("sampleMain") in ("healthy","down","uncertain") and type(s.get("sampleReserveReady")) is bool and type(s.get("recovered")) is bool,"Invalid v5 scheduled evidence")
                    require(all(d.values())==s["sampleReserveReady"],"Inconsistent scheduled reserve readiness")
                    result.update(sampleMain=s["sampleMain"],sampleReserveReady=s["sampleReserveReady"],recovered=s["recovered"])
                else:require(all(d.values())==s["reserveReady"],"Inconsistent reserve readiness diagnostics")
                result.update(sampleProfile=profile,readiness=d)
            elif profile==COMBINED_PROFILE:require(at is None,"Missing v5 scheduled profile")
        if cadence==10 and isinstance(s.get("probeCodes"),dict):
            probes=s["probeCodes"]
            result["probeCodes"]={"first":safe_probe_codes(probes.get("first")),
                "second":None if probes.get("second") is None else safe_probe_codes(probes.get("second"))}
    if cadence==3:
        require(s.get("probeProfile")==WARM_PROFILE and isinstance(s.get("sourceSha"),str) and re.fullmatch(r"[a-f0-9]{40}",s["sourceSha"]) and s["failures"]<=2,"Invalid v6 runtime identity")
        result.update(probeProfile=WARM_PROFILE,sourceSha=s["sourceSha"])
        if result.get("sampleAt") is not None:
            d=s.get("readiness");p=s.get("probeCodes")
            require(s.get("sampleProfile")==WARM_PROFILE and type(result.get("observationMs")) is int and s.get("sampleMain") in ("healthy","down","uncertain") and type(s.get("sampleReserveReady")) is bool and type(s.get("warmFallback")) is bool,"Invalid v6 sample")
            require(isinstance(d,dict) and set(d)=={"form","catalog","maintenance"} and all(type(v) is bool for v in d.values()) and all(d.values())==s["sampleReserveReady"],"Invalid v6 readiness")
            require(isinstance(p,dict) and set(p)=={"first","second"} and isinstance(p["first"],dict) and all(q is None or isinstance(q,dict) and set(q)==set(PROBE_NAMES) and all(isinstance(v,str) and v in PROBE_CODES for v in q.values()) for q in p.values()),"Invalid v6 probe evidence")
            if s["sampleMain"]=="healthy":require(not s["warmFallback"] and p["second"] is None and all(p["first"][k]=="ok" for k in ("live","health","checkout")),"Invalid healthy v6 evidence")
            if s["sampleMain"]=="down":require(s["warmFallback"] and s.get("outageClass") in ("main_unavailable","main_storage_failure","main_unreachable") and p["second"] is not None,"Invalid down v6 evidence")
            if s["sampleMain"]=="uncertain":require(s["warmFallback"],"Invalid uncertain v6 evidence")
            result.update(sampleProfile=WARM_PROFILE,readiness=d,probeCodes=p,sampleMain=s["sampleMain"],sampleReserveReady=s["sampleReserveReady"],warmFallback=s["warmFallback"])
        else:require(s.get("sampleProfile") is None,"Unexpected v6 sample profile")
    if result.get("sampleProfile")==COMBINED_PROFILE:
        require(type(result.get("sampleAt")) is int and type(result.get("observationMs")) is int and
                isinstance(s.get("probeCodes"),dict) and set(s["probeCodes"])=={"first","second"},
                "Missing v5 observation evidence")
        probes=s["probeCodes"]
        require(all(p is None or isinstance(p,dict) and set(p)==set(PROBE_NAMES) and
                    all(isinstance(v,str) and v in PROBE_CODES for v in p.values()) for p in (probes["first"],probes["second"]))
                and isinstance(probes["first"],dict),"Invalid v5 probe evidence")
        if result["recovered"]:
            require(result["sampleMain"]=="uncertain" and result["sampleReserveReady"] and
                recovered_timeout(probes),"Invalid recovered timeout evidence")
    return result

def read_status_retry(request,tag=LIVE_TAG,verify_retry=None,deadline=None):
    """At most three reads; no writes, no fabricated samples, no retry of
    invalid state/security/configuration. Recheck exact inventory on retry."""
    for attempt in range(len(STATUS_RETRY_DELAYS)+1):
        try:return read_status(request,tag)
        except TransientPrivateStatus as error:
            print("QR private status transient: "+error.reason+"; attempt "+str(attempt+1),flush=True)
            if attempt==len(STATUS_RETRY_DELAYS):raise
            delay=STATUS_RETRY_DELAYS[attempt]
            if deadline is not None:
                require(time.monotonic()+delay<deadline,"Private status retry would exceed acceptance deadline")
            time.sleep(delay)
            if verify_retry is not None:verify_retry()
            if deadline is not None:require(time.monotonic()<deadline,"Private status retry deadline reached")


def main_mode(status,revision):
    return status.get("mode")=="force_main" and status.get("revision")==revision and status.get("target")=="main"

def observation_ready(s,revision,cadence=5):
    return s.get("cadenceMinutes")==cadence and main_mode(s,revision) and s["telemetryFresh"] and s["mainHealthy"] and s["reserveReady"] and s["healthy"]==6 and s["failures"]==0

# The private manual router already supplies these fixed, non-sensitive
# diagnostic codes. Do not copy upstream responses or arbitrary strings.
PROBE_NAMES=("live","health","checkout","reserve")
PROBE_CODES=frozenset(("ok","form_available","http_5xx","unexpected_http",
    "unexpected_form","invalid_json","unexpected_live","database_or_storage",
    "unexpected_health","unexpected_checkout","timeout","request_failed",
    "no_stock","sample_changed","invalid_price","pricing_mismatch",
    "receipt_mismatch","db_read_error","payment_not_configured","unknown"))


def safe_probe_codes(codes):
    if not isinstance(codes,dict):codes={}
    return {k:codes[k] if isinstance(codes.get(k),str) and codes[k] in PROBE_CODES else "unknown" for k in PROBE_NAMES}


def recovered_timeout(probes):
    healthy={"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"}
    return probes=={"first":{**healthy,"health":"timeout","checkout":"timeout"},"second":healthy}


def combined_acceptance(runtime_samples,status,revision,not_before,source):
    """Acceptance only, not the live failure/recovery counters.
    Six contiguous real v5 samples; four or more clean, at most two
    exact recovered transport timeouts, last two clean, all reserve-ready.
    A down/unknown sample or missing slot can never be counted as ready.
    """
    if not (main_mode(status,revision) and status.get("probeProfile")==COMBINED_PROFILE
            and status.get("sourceSha")==source and status.get("sampleProfile")==COMBINED_PROFILE
            and status.get("telemetryFresh") is True and status.get("mainHealthy") is True
            and status.get("reserveReady") is True and status.get("sampleMain")=="healthy"
            and status.get("sampleReserveReady") is True and status.get("failures")==0
            and type(status.get("sampleAt")) is int and status["sampleAt"]>=not_before):return False
    last=status["sampleAt"]//60000
    slots=list(range(last-50,last+1,10))
    if any(k not in runtime_samples for k in slots):return False
    rows=[runtime_samples[k] for k in slots]
    clean=lambda r:r["main"]=="healthy" and r["reserveReady"] is True and r.get("recovered") is False
    recovered=lambda r:r["main"]=="uncertain" and r["reserveReady"] is True and r.get("recovered") is True
    return (all(r.get("sourceSha")==source and (clean(r) or recovered(r)) for r in rows)
            and sum(clean(r) for r in rows)>=4 and all(clean(r) for r in rows[-2:]))


def manual_status(request):
    body=object_body(invoke(request,FID,MANUAL_TAG,{"action":"reserve-manual-status"}))
    status=safe_status(body)
    codes=body["status"].get("probeCodes")
    status["probeCodes"]=safe_probe_codes(codes)
    return status


def manual_diagnostic(request):
    # At most one private read-only invocation. The deployed manual router
    # itself bounds its probes. Never print the raw provider response.
    try:
        return {"available":True,**manual_status(request)}
    except (Exception,SystemExit):
        return {"available":False,"reason":"manual_health_unconfirmed"}


def record_runtime(samples,status,not_before=0,cadence=5):
    """Budget includes every distinct observed cycle, not just healthy ones.

    Missing, stale, pre-activation and old-runtime observations are never
    counted as zero duration. The readiness streak is tracked separately.
    """
    at=status.get("sampleAt");duration=status.get("observationMs")
    if (status.get("cadenceMinutes")!=cadence or status.get("telemetryFresh") is not True
            or type(at) is not int or at<not_before or at//60000%cadence!=0
            or type(duration) is not int or not 0<=duration<=60000):
        return False
    slot=at//60000
    row={"durationMs":duration,"main":status.get("main"),
         "reserveReady":status.get("reserveReady") is True}
    if status.get("sampleProfile")==COMBINED_PROFILE:
        require(status.get("probeProfile")==COMBINED_PROFILE and type(status.get("recovered")) is bool
                and status.get("sampleMain") in ("healthy","down","uncertain") and
                type(status.get("sampleReserveReady")) is bool,"Invalid v5 budget evidence")
        row.update(main=status["sampleMain"],reserveReady=status["sampleReserveReady"],
                   recovered=status["recovered"],sourceSha=status.get("sourceSha"))
    require(row["main"] in ("healthy","down","uncertain","unknown"),"Invalid budget observation")
    if slot in samples:
        require(samples[slot]==row,"Recorded observation changed")
        return False
    require(len(samples)<60,"Too many observations in one bounded activation")
    samples[slot]=row
    return True


def runtime_budget(samples,cadence=5):
    from reserve_auto_budget import economy_projection
    if not samples:return {"sampleCount":0,"forecast":None,"enoughSamples":False}
    durations=[s["durationMs"] for s in samples.values()]
    slots=sorted(samples)
    return {"sampleCount":len(samples),
        "healthyCount":sum(s["main"]=="healthy" and s["reserveReady"] for s in samples.values()),
        "uncertainCount":sum(s["main"]=="uncertain" for s in samples.values()),
        "unobservedSlotsBetweenSamples":(slots[-1]-slots[0])//cadence+1-len(slots),
        "missingSamplesAreNotZero":True,
        "enoughSamples":len(samples)>=6,
        "minMs":min(durations),"maxMs":max(durations),
        "forecast":economy_projection(durations,cadence)}


def require_runtime_budget(report,final=False):
    if final:require(report["enoughSamples"],"Insufficient complete runtime observations for budget")
    if report["enoughSamples"]:
        require(report["forecast"]["withinTarget"],"All observed economy cycles exceed 50% compute target")
    if final:require(report["unobservedSlotsBetweenSamples"]==0,"Budget cannot be confirmed with missing scheduled observations")


def record_activation(samples,status,not_before=0,cadence=5):
    # Count distinct scheduled observations, not manual evidence or status calls.
    at=status.get("sampleAt");duration=status.get("observationMs")
    if status.get("cadenceMinutes")!=cadence or not status.get("telemetryFresh") or not status.get("mainHealthy") or not status.get("reserveReady") or type(at) is not int or at<not_before or type(duration) is not int:
        samples.clear()
        return
    slot=at//60000
    if slot%cadence!=0:
        samples.clear();return
    if slot in samples:return
    if samples and slot!=max(samples)+cadence:samples.clear()
    samples[slot]=duration
    while len(samples)>6:del samples[min(samples)]


def consistent_status(request,get,expected_id,revision=None,consecutive=1):
    """Bounded read-only retry of a known old runtime response.

    The provider's control-plane alias and the invoked runtime disagreed in
    run 15. Do not equate metadata readback with runtime readiness. Never
    count an old response or retry a changed owner revision/unknown version.
    No payment calls, Amvera probes, publishes, or writes here.
    """
    require(valid_id(expected_id) and consecutive in (1,2),"Unexpected runtime verification request")
    expected=None
    streak=0
    observed_mode=None
    for attempt in range(5):
        v=candidate(get)
        require(v["id"]==expected_id,"Private alias changed during runtime verification")
        profile=v.get("environment",{}).get("RESERVE_AUTO_PROBE_PROFILE")
        expected=3 if profile==WARM_PROFILE else 5 if expected_id==ECONOMY_VERSION else 1 if expected_id==LIVE_VERSION else 10
        s=read_status_retry(request,verify_retry=lambda:require(candidate(get)["id"]==expected_id,"Private alias changed during retry"))
        identity=(s["mode"],s["revision"],s["target"])
        if observed_mode is None:observed_mode=identity
        # The target can legitimately change as health changes; the owner
        # mode/revision cannot change during this bounded verification.
        require(identity[:2]==observed_mode[:2],"Owner mode changed during runtime verification")
        if revision is not None:require(main_mode(s,revision),"Owner mode changed during runtime verification")
        if s["cadenceMinutes"]==expected and s.get("probeProfile")==profile:
            if profile==COMBINED_PROFILE:require(s.get("sourceSha")==combined_source(v),"Unexpected v5 runtime source")
            if profile==WARM_PROFILE:require(s.get("sourceSha")==warm_source(v),"Unexpected v6 runtime source")
            streak+=1
            if streak>=consecutive:return s
        else:
            require((s["cadenceMinutes"] in (1,5) and s["cadenceMinutes"]<expected) or (expected==10 and profile in (SERIAL_PROFILE,COMBINED_PROFILE) and s["cadenceMinutes"]==10 and s.get("probeProfile") in ((None,SERIAL_PROFILE) if profile==COMBINED_PROFILE else (None,))) or (expected==3 and s["cadenceMinutes"]==10 and s.get("probeProfile")==COMBINED_PROFILE and s.get("sourceSha")=="323bd7db04f84219f0b4fc24e7b102f6607de014"),"Unexpected running cadence/profile")
            streak=0
            print("QR runtime verification: old cadence response ignored",flush=True)
        if attempt<4:time.sleep(10)
    raise SystemExit("Prepared version and runtime cadence differ after bounded verification")


def stage_economy(request,get,env,binding,revision,save):
    # Reuse the economy version published by run 15. Do not create another
    # cloud version or move a tag from an unknown state on retry.
    g,_,_,caller,route,t=inventory(get)
    require(gateway_binding(g)==binding and route=="manual" and timer_kind(t,caller)=="staged" and t["status"]=="PAUSED","Economy retry requires exact paused private candidate")
    current=candidate(get)
    require(economy_source(current,env)==ECONOMY_SOURCE,"Previously published economy alias not confirmed; inspect, do not republish")
    status=consistent_status(request,get,ECONOMY_VERSION,revision,consecutive=2)
    require(not status["telemetryFresh"],"Wait for old observations to expire before a new activation")
    unsigned=invoke(request,FID,LIVE_TAG,{"httpMethod":"POST","path":HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(unsigned.get("statusCode")==401,"Unsigned MAX request not rejected")
    require(candidate(get)["id"]==ECONOMY_VERSION,"Private alias changed concurrently")
    save("economy_private_candidate_reused",candidateVersion=current["id"],candidateCadenceMinutes=5,permanentMonitorEnabled=False,newCloudVersionsCreated=0)
    return current


def stage_ten(request,get,settings,bundle,env,binding,revision,save):
    # Publish at most one immutable candidate. No new function, trigger or tag.
    sha=settings.get("GITHUB_SHA","")
    require(re.fullmatch(r"[a-f0-9]{40}",sha or ""),"Invalid ten-minute source SHA")
    def guard(expected_id):
        g,_,_,caller,route,t=inventory(get)
        require(gateway_binding(g)==binding and route=="manual" and timer_kind(t,caller)=="staged" and t["status"]=="PAUSED","Ten-minute staging requires exact paused manual state")
        require(candidate(get)["id"]==expected_id,"Private alias changed concurrently")
        require(main_mode(read_status(request),revision),"Owner mode changed during staging")
    current=candidate(get)
    guard(current["id"])
    if ten_source(current,env):
        status=consistent_status(request,get,current["id"],revision,consecutive=2)
        require(not status["telemetryFresh"],"Wait for old observations to expire before a new activation")
        save("ten_minute_private_candidate_reused",candidateVersion=current["id"],candidateCadenceMinutes=10,permanentMonitorEnabled=False,newCloudVersionsCreated=0)
        return current
    require(economy_source(current,env)==ECONOMY_SOURCE,"Only the exact five-minute candidate can be upgraded")
    latest=version(get,FID,"$latest")
    if latest["id"]==ECONOMY_VERSION:
        require(bundle is not None,"Ten-minute bundle not assembled")
        payload=publish_request(bundle,economy_env(env,sha,10),sha)
        payload["description"]=TEN_DESC+sha
        guard(ECONOMY_VERSION)
        require(version(get,FID,"$latest")["id"]==ECONOMY_VERSION,"Unreferenced version changed before publication")
        published=wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one unreferenced ten-minute candidate"))
        latest=version(get,FID,"$latest")
        require(valid_id(published.get("id")) and latest["id"]==published["id"],"Ten-minute publication readback differs")
        save("ten_minute_version_published",newCloudVersionsCreated=1,candidateVersion=latest["id"])
    require(ten_source(latest,env)==sha,"Unreferenced version is not this exact reviewed source; inspect, do not republish")
    checked=read_status(request,"$latest")
    require(checked["cadenceMinutes"]==10 and main_mode(checked,revision) and not checked["telemetryFresh"],"Private ten-minute runtime not confirmed")
    unsigned=invoke(request,FID,"$latest",{"httpMethod":"POST","path":HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(unsigned.get("statusCode")==401,"Unsigned MAX request not rejected")
    guard(ECONOMY_VERSION)
    require(version(get,FID,"$latest")["id"]==latest["id"],"Unreferenced version changed before alias update")
    wait(get,request(FUNCTIONS+"/versions/"+latest["id"]+":setTag",{"tag":LIVE_TAG},label="Move only the unused prepared QR alias"))
    current=candidate(get)
    require(current["id"]==latest["id"] and ten_source(current,env)==sha,"Ten-minute alias readback differs")
    guard(current["id"])
    status=consistent_status(request,get,current["id"],revision,consecutive=2)
    require(not status["telemetryFresh"],"Unexpected new-runtime telemetry")
    save("ten_minute_private_candidate_ready",candidateVersion=current["id"],candidateCadenceMinutes=10,permanentMonitorEnabled=False)
    return current


def stage_serial(request,get,settings,bundle,env,binding,revision,save):
    # Run 28 already published and validated this immutable candidate.
    # No more bundles, cloud publications, alias moves or tag allocation.
    def guard():
        g,_,_,caller,route,t=inventory(get)
        require(gateway_binding(g)==binding and route=="manual" and timer_kind(t,caller)=="staged" and t["status"]=="PAUSED","Serial staging requires exact paused manual state")
        current=candidate(get)
        require(current["id"]==SERIAL_VERSION and serial_source(current,env)==SERIAL_SOURCE,"Published serial version changed")
        return current
    current=guard()
    status=consistent_status(request,get,SERIAL_VERSION,revision,consecutive=2)
    require(not status["telemetryFresh"] and status.get("probeProfile")==SERIAL_PROFILE,"Serial candidate runtime/stale telemetry not confirmed")
    guard()
    save("serial_private_candidate_reused",candidateVersion=current["id"],candidateCadenceMinutes=10,permanentMonitorEnabled=False,newCloudVersionsCreated=0)
    return current


def stage_combined(request,get,settings,bundle,env,binding,revision,save):
    # Reuse the already allocated $latest slot. The exact diagnostic run44
    # version is the only allowed predecessor. No resource/tag creation.
    from reserve_combined_diagnostic import exact_version
    sha=settings.get("GITHUB_SHA","")
    require(re.fullmatch(r"[a-f0-9]{40}",sha or ""),"Invalid v5 source SHA")
    def guard(expected_id):
        g,_,_,caller,route,t=inventory(get)
        require(gateway_binding(g)==binding and route=="manual" and timer_kind(t,caller)=="staged"
                and t["status"]=="PAUSED","V5 publication requires paused manual routing")
        v=candidate(get)
        require(v["id"]==expected_id,"Live alias changed during v5 staging")
        return v
    def named_pins():
        rows=versions(get,FID)
        pairs=[(tag,v["id"]) for v in rows for tag in v.get("tags",[]) if tag not in ("$latest",LIVE_TAG)]
        require(len(pairs)==len({t for t,_ in pairs}),"Duplicate named tag")
        require(any(v.get("id")==SERIAL_VERSION for v in rows),"Pinned v4 version no longer present")
        return dict(pairs)
    current=candidate(get);expected_id=current["id"];guard(expected_id)
    pins=named_pins()
    def verify_pins():require(named_pins()==pins,"Existing named pins changed")
    if combined_source(current,env)==sha:
        status=consistent_status(request,get,expected_id,revision,consecutive=2)
        require(not status["telemetryFresh"],"Wait for old v5 observations to expire")
        verify_pins()
        save("combined_private_candidate_reused",candidateVersion=expected_id,newCloudVersionsCreated=0)
        return current
    require(serial_source(current,env)==SERIAL_SOURCE,"Only the exact pinned v4 can be upgraded")
    require(main_mode(read_status_retry(request),revision),"Owner mode changed before v5 publication")
    latest=version(get,FID,"$latest")
    if latest.get("id")==DIAGNOSTIC_VERSION:
        require(exact_version(latest,DIAGNOSTIC_SHA,"$latest"),"Run44 diagnostic configuration differs")
        require(bundle is not None,"V5 release bundle missing")
        payload=publish_request(bundle,combined_env(env,sha),sha)
        payload["description"]=COMBINED_DESC+sha
        guard(expected_id);verify_pins()
        require(version(get,FID,"$latest")["id"]==DIAGNOSTIC_VERSION,"Latest slot changed")
        save("combined_publication_requested",publicationOutcome="unconfirmed")
        published=wait(get,request(FUNCTIONS+"/versions",payload,label="Publish one unreferenced v5 version"))
        latest=version(get,FID,"$latest")
        require(valid_id(published.get("id")) and latest["id"]==published["id"],"V5 version readback differs")
        save("combined_version_published",newCloudVersionsCreated=1,candidateVersion=latest["id"],publicationOutcome="confirmed")
    require(combined_source(latest,env)==sha,"Unexpected latest version; inspect instead of republishing")
    verify_pins();guard(expected_id)
    checked=read_status_retry(request,"$latest")
    require(checked.get("probeProfile")==COMBINED_PROFILE and checked.get("sourceSha")==sha
            and main_mode(checked,revision) and not checked["telemetryFresh"],"Unreferenced v5 runtime not confirmed")
    unsigned=invoke(request,FID,"$latest",{"httpMethod":"POST","path":HOOK,"headers":{},"body":"{}","queryStringParameters":{}})
    require(unsigned.get("statusCode")==401,"Unsigned MAX request not rejected")
    guard(expected_id);verify_pins()
    require(main_mode(read_status_retry(request),revision),"Owner mode changed before alias update")
    require(version(get,FID,"$latest")["id"]==latest["id"],"Unreferenced v5 version changed")
    wait(get,request(FUNCTIONS+"/versions/"+latest["id"]+":setTag",{"tag":LIVE_TAG},label="Move only the unused prepared QR alias"))
    current=guard(latest["id"])
    require(combined_source(current,env)==sha,"Combined alias readback differs")
    verify_pins()
    status=consistent_status(request,get,current["id"],revision,consecutive=2)
    require(not status["telemetryFresh"],"Unexpected new v5 telemetry")
    save("combined_private_candidate_ready",candidateVersion=current["id"],candidateCadenceMinutes=10,permanentMonitorEnabled=False)
    return current


def require_reserve_readiness(runtime_samples,cadence=10):
    # Three distinct consecutive not-ready samples cannot be treated as a
    # successful trial. Stop early rather than run for two hours again.
    slots=sorted(runtime_samples)[-3:]
    if len(slots)==3 and slots[1]-slots[0]==cadence and slots[2]-slots[1]==cadence:
        require(any(runtime_samples[s]["reserveReady"] for s in slots),"Reserve unready for three consecutive cycles; stop and inspect catalog/maintenance/form")


def wait_timer(get,caller,predicate,seconds=300):
    deadline=time.monotonic()+seconds
    while True:
        t=get(TRIGGERS+"/"+LIVE_TRIGGER)
        if timer_kind(t,caller)!="unknown" and predicate(t):return t
        require(time.monotonic()<deadline,"Exact timer readback not confirmed")
        time.sleep(3)

def patch_timer(request,get,caller,wanted,kind):
    path=TRIGGERS+"/"+LIVE_TRIGGER
    current=get(path)
    require(timer_kind(current,caller)!="unknown" and current["status"]=="PAUSED","Timer must be exact and stopped before rule update")
    # Keep the existing function target. Only schedule and payload differ.
    wait(get,request(path,{"updateMask":"rule","rule":wanted},label="Update exact QR timer schedule and payload",method="PATCH"))
    return wait_timer(get,caller,lambda t:timer_kind(t,caller)==kind)

def restore_timer(request,get,caller):
    path=TRIGGERS+"/"+LIVE_TRIGGER
    t=get(path);kind=timer_kind(t,caller)
    require(kind!="unknown","Unknown timer state; inspect manually")
    if t["status"]=="ACTIVE":
        wait(get,request(path+":pause",{},label="Pause exact QR timer"))
        t=wait_timer(get,caller,lambda t:t["status"]=="PAUSED")
    if timer_kind(t,caller)!="staged":
        wanted=staged_rule(FID,caller,finite_single_cron(dt.datetime.now(dt.timezone.utc)))
        t=patch_timer(request,get,caller,wanted,"staged")
        # Provider may activate an updated paused trigger.
        if t["status"]=="ACTIVE":
            wait(get,request(path+":pause",{},label="Pause restored bounded timer"))
            t=wait_timer(get,caller,lambda t:timer_kind(t,caller)=="staged" and t["status"]=="PAUSED")
    require(staged_matches(get(path),FID,caller,LIVE_TRIGGER),"Bounded stopped timer not confirmed")

def change_gateway(request,get,g,expected,wanted):
    require(same_spec(spec(get,g),expected),"Gateway changed concurrently")
    binding=gateway_binding(g)
    same_gateway_binding(get,binding)
    wait(get,request(GATEWAYS+"/"+QR_ID,{"updateMask":"openapiSpec","openapiSpec":json.dumps(wanted,ensure_ascii=False)},label="Update only verified independent QR routes",method="PATCH"))
    current=await_spec(get,g,wanted,attempts=12)
    same_gateway_binding(get,binding)
    return current

def status_http(origin,host=QR_HOST):
    require(host in (QR_HOST,NEW_HOST),"Unexpected public status host")
    req=Request("https://"+host+STATUS,headers={"Origin":origin,"Accept":"application/json","Cache-Control":"no-cache"},method="GET")
    with build_opener(NoRedirect()).open(req,timeout=12) as r:
        raw=r.read(4097)
        require(len(raw)<=4096 and r.status==200,"Public status unavailable")
        body=json.loads(raw)
        # Never silently collapse duplicate CORS headers into one value.
        require(len(r.headers.get_all("Access-Control-Allow-Origin",[]))<=1,
                "Public status CORS duplicate headers")
        return body,dict((k.lower(),v) for k,v in r.headers.items())

def inspect_public_status(origin=None,opener_factory=lambda:build_opener(NoRedirect())):
    """One bounded public GET, including non-200 JSON, with no raw response logging."""
    require(origin in (None,"https://"+LEGACY,DEPLOYA_ORIGIN),"Unexpected diagnostic origin")
    headers={"Accept":"application/json","Cache-Control":"no-cache"}
    if origin is not None:headers["Origin"]=origin
    request=Request("https://"+QR_HOST+STATUS,headers=headers,method="GET")
    checked=int(time.time()*1000)
    try:
        try:
            with opener_factory().open(request,timeout=10) as response:
                code=response.status;received=response.headers;raw=response.read(4097)
        except HTTPError as error:
            with error:
                code=error.code;received=error.headers;raw=error.read(4097)
    except (OSError,URLError,http.client.HTTPException):
        return {"checkedAtMs":checked,"http":None,"result":"unreachable"}
    origins=received.get_all("Access-Control-Allow-Origin",[])
    cors=("duplicate" if len(origins)>1 else "absent" if not origins else
          "match" if origin is not None and origins[0]==origin else "unexpected")
    result={"checkedAtMs":checked,"http":code,"cors":cors,
            "noStore":"no-store" in received.get("Cache-Control","").lower()}
    if len(raw)>4096:
        return {**result,"result":"oversized"}
    try:body=json.loads(raw)
    except (ValueError,TypeError):return {**result,"result":"invalid_json"}
    if isinstance(body,dict):
        if code==200 and body.get("ok") is True and set(body)=={"ok","target"} and body["target"] in ("main","reserve","hold","check"):
            return {**result,"result":"confirmed","target":body["target"]}
        if body=={"ok":False}:
            return {**result,"result":"unconfirmed"}
        if body=={"ok":False,"target":"hold"}:
            return {**result,"result":"hold"}
    return {**result,"result":"unexpected_response"}


def inspect_public_qr():
    # A finite read-only comparison. Do not follow the synthetic product QR
    # redirect, query the catalogue, start payments, or change monitor cadence.
    return {"direct":inspect_public_status(),
            "legacyOrigin":inspect_public_status("https://"+LEGACY),
            "deployaOrigin":inspect_public_status(DEPLOYA_ORIGIN),
            "productRoute":public_probe(QR_HOST,PRODUCT)}


def recovery_evidence(status,public,source):
    """Report only independently corroborated routing state. No new probes,
    health samples, state changes or inference from a successful cloud deploy.
    """
    s=status if isinstance(status,dict) else {}
    p=public if isinstance(public,dict) else {}
    target=s.get("target")
    source_ok=bool(isinstance(source,str) and re.fullmatch(r"[a-f0-9]{40}",source) and s.get("sourceSha")==source)
    fresh=(s.get("telemetryFresh") is True and s.get("cadenceMinutes")==3
           and s.get("probeProfile")==WARM_PROFILE and s.get("sampleProfile")==WARM_PROFILE
           and type(s.get("sampleAt")) is int)
    def public_match(key,cors):
        row=p.get(key)
        return isinstance(row,dict) and row.get("http")==200 and row.get("result")=="confirmed" and row.get("target")==target and row.get("noStore") is True and row.get("cors")==cors
    product=p.get("productRoute")
    public_ok=(target in ("main","reserve") and public_match("direct","absent") and
        public_match("legacyOrigin","match") and public_match("deployaOrigin","match") and
        isinstance(product,dict) and product.get("tls") is True and product.get("http")==302 and product.get("redirect")==target and product.get("cors") is True)
    healthy=s.get("healthy") if type(s.get("healthy")) is int and 0<=s["healthy"]<=6 else None
    reserve_ready=s.get("reserveReady") is True and s.get("sampleReserveReady") is True
    recovered=(source_ok and fresh and public_ok and s.get("mode")=="auto" and target=="main"
        and healthy==6 and s.get("failures")==0 and s.get("mainHealthy") is True and s.get("sampleMain")=="healthy")
    if recovered:state="automatic_main_confirmed"
    elif source_ok and fresh and public_ok and s.get("mode")=="auto" and target=="reserve":
        state="automatic_reserve_confirmed"
    else:state="recovery_unconfirmed"
    return {"state":state,"automaticRecoveryConfirmed":recovered,"sourceVerified":source_ok,
        "publicRouteConfirmed":public_ok,"telemetryFresh":fresh,"reserveReady":reserve_ready,
        "healthySamples":healthy,"realPurchaseVerified":False}


def public_smoke(binding=None):
    for origin in (DEPLOYA_ORIGIN,"https://"+NEW_HOST,"https://evil.example"):
        body,h=status_http(origin)
        require(body=={"ok":True,"target":"main"} and "no-store" in h.get("cache-control",""),"Public status invalid or cacheable")
        value=h.get("access-control-allow-origin")
        code=("absent" if "access-control-allow-origin" not in h else
              "wildcard" if value=="*" else "match" if value==origin else
              "empty" if value=="" else "other")
        print("Public status CORS "+("untrusted" if origin=="https://evil.example" else "trusted")+": "+code,flush=True)
        if origin=="https://evil.example":
            require("access-control-allow-origin" not in h,"Public status CORS too broad")
        else:require(value==origin,"Required status CORS missing")
    smoke("main")
    if binding:
        body,h=status_http("https://"+NEW_HOST,NEW_HOST)
        require(body=={"ok":True,"target":"main"} and "no-store" in h.get("cache-control","") and
                h.get("access-control-allow-origin")=="https://"+NEW_HOST,
                "Custom QR HTTPS/status probe failed")


def verify_attached_activation(get,binding):
    # First activation can still happen on the unattached technical domain.
    # After a rollback, reactivation with an existing QR domain is allowed
    # only if its exact certificate and DNS are independently confirmed.
    if not binding:return
    rows=bounded_rows(get(CERT+"?"+urlencode({"folderId":FOLDER,"pageSize":"100","view":"BASIC"})),"certificates",100)
    matches=[c for c in rows if c.get("id")==binding[2]]
    require(len(matches)==1 and certificates(matches,NEW_HOST,dt.datetime.now(dt.timezone.utc))["usable"],
            "Attached QR certificate not verified")
    dns=dns_inventory()
    require(dns["newPointsToGateway"] and dns["newCname"]["public"]["confirmed"] and
            dns["newCname"]["public"]["values"]==dns["newCname"]["authoritative"],
            "Attached QR DNS not verified")


def dns_report(get):
    result={"dns":dns_inventory(),"certificate":{"available":False}}
    try:
        rows=bounded_rows(get(CERT+"?"+urlencode({"folderId":FOLDER,"pageSize":"100","view":"BASIC"})),"certificates",100)
        result["certificate"]={"available":True,**certificates(rows,NEW_HOST,dt.datetime.now(dt.timezone.utc))}
    except (Exception,SystemExit):pass
    return result

def restore_failed_activation(request,get,g,binding,after,before,caller,revision,active_id):
    # Before promotion the exact manual gateway does not consult the automatic
    # timer. Pausing that timer is safe even if YDB/status is unavailable or
    # the owner has changed force_main/force_reserve: no mode write occurs.
    # After promotion, retain the stronger owner-state guard before touching
    # any serving route. Never overwrite an unknown specification.
    same_gateway_binding(get,binding)
    require(candidate(get)["id"]==active_id,"Private alias changed; inspect before rollback")
    actual=spec(get,g)
    if digest(actual)!=OLD_SPEC:
        # Also recognize the exact legacy automatic spec if the provider did
        # not preserve the path CORS override. No unknown spec may be changed.
        old,serving,_,kind=gateway_pair(actual)
        require(kind=="automatic" and same_spec(old,before),"Unknown gateway state; explicit inspection required")
        status=read_status_retry(request,verify_retry=lambda:require(candidate(get)["id"]==active_id,"Private alias changed during rollback"))
        require(main_mode(status,revision),"Owner mode changed; explicit rollback required")
        require(digest(change_gateway(request,get,g,serving,before))==OLD_SPEC,"Previous gateway restoration not confirmed")
    require(digest(spec(get,g))==OLD_SPEC,"Manual gateway not confirmed before timer stop")
    require(candidate(get)["id"]==active_id,"Private alias changed before timer stop")
    restore_timer(request,get,caller)
    same_gateway_binding(get,binding)


def read_only_inspection(request,url):
    # Retry only GET responses known to be transient. Never replay a
    # mutation, accept an unknown state, or retry authentication failures.
    label="Read-only QR release inspection"
    for attempt in range(3):
        try:return request(url,label=label)
        except SystemExit as error:
            if str(error) not in tuple(label+": HTTP "+str(code) for code in (502,503,504)) or attempt==2:
                raise
            print("QR control-plane GET transient; retry "+str(attempt+1),flush=True)
            time.sleep((2,5)[attempt])


def release(request,settings,report_path,bundle=None,catalog_preflight=None):
    action=authorize(settings)
    get=lambda url:read_only_inspection(request,url)
    report={"readOnly":action=="inspect","operation":action,"billingVerifiedByApi":False,
      "operatorConfirmedReview":action in ("activate","activate-v5","activate-v6")+STAGED_V6_ACTIONS,"dnsChanged":False,"paymentsCreated":0,"modeChanged":False}
    def save(stage,**fields):
        report.update(stage=stage,**fields);write_report(report_path,report)
    if action in BUDGET_ACTIONS:
        # Alias-only path independently verifies the full live gateway.
        from reserve_ydb_budget_release import operate
        return operate(request,get,settings,bundle,action,save,report)
    g,before,after,caller,route,t=inventory(get)
    binding=gateway_binding(g)
    v=candidate(get)
    if action in HOTFIX_ACTIONS:
        from reserve_health_hotfix import operate
        return operate(request,get,settings,bundle,action,save,report)
    if action in HELP_ACTIONS+NOTICE_ACTIONS:
        from reserve_max_help_release import operate
        return operate(request,get,settings,bundle,action,save,report)
    cadence=3 if warm_source(v) else 10 if (ten_source(v) or serial_source(v) or combined_source(v)) else 5 if economy_source(v) else 1
    # For rollback, do not let an intermittent old runtime read prevent
    # returning the exact stopped timer. Its owner state must still match.
    status=read_status_retry(request) if action=="rollback" else consistent_status(request,get,v["id"])
    save("preflight",gateway=route,customQrDomainAttached=binding is not None,candidateCadenceMinutes=cadence,
      timerKind=timer_kind(t,caller),timerStatus=t["status"],
      permanentMonitorEnabled=timer_kind(t,caller) in ("live","live10","live10v4","live10v5","live3v6","legacy","mixed") and t["status"]=="ACTIVE",status=status,candidateVersion=v["id"],newCloudVersionsCreated=0)
    if action=="inspect":
        # One bounded health diagnosis only while the exact manual gateway
        # and staged timer are stopped. Never duplicate a running monitor.
        diagnostic=({"available":False,"reason":"monitor_not_staged_and_paused"}
            if route!="manual" or timer_kind(t,caller)!="staged" or t["status"]!="PAUSED"
            else manual_diagnostic(request))
        # The private control plane can be healthy while the public gateway
        # returns an unconfirmed response. Inspect both in this same run.
        if route=="automatic":
            public=inspect_public_qr()
            save("public_route_inspected",publicQrInspection=public,
                 recoveryEvidence=recovery_evidence(status,public,warm_source(v)))
            if warm_source(v):
                from reserve_max_help_release import retirement_inspection
                capacity=retirement_inspection(request,get,settings,v)
                from reserve_release_plan import classify
                save("help_capacity_inspected",helpCapacity=capacity,
                     releasePlan=classify(settings.get("GITHUB_WORKSPACE"),v["id"],warm_source(v),capacity))
        save("inspection_complete",manualHealthDiagnostic=diagnostic,**dns_report(get))
        return report
    # The existing private version is checked against the exact approved
    # manual settings, without recording credentials in the report.
    env=environment(get,settings);exact_manual(get,FID,env)
    require(legacy_version(v,env) or economy_source(v,env) or (v.get("id")==TEN_V3_VERSION and ten_source(v,env)==TEN_V3_SOURCE) or serial_source(v,env) or combined_source(v,env) or warm_source(v,env),"Live configuration changed")
    if action=="rollback":
        # Manual router supports both explicit modes but not automatic
        # decisions. Never silently convert auto or override the owner.
        require(status["mode"] in ("force_main","force_reserve"),"Set an explicit main/reserve mode before rollback")
        if route=="automatic":
            manual=safe_status(object_body(invoke(request,FID,MANUAL_TAG,{"action":"reserve-manual-status"})))
            require((manual["mode"],manual["revision"])==(status["mode"],status["revision"]),"Owner mode changed")
            require(manual["mainHealthy"] if status["mode"]=="force_main" else manual["reserveReady"],"Requested rollback target is not ready")
            rechecked=read_status_retry(request)
            require((rechecked["mode"],rechecked["revision"])==(status["mode"],status["revision"]),"Owner mode changed before rollback")
            require(digest(change_gateway(request,get,g,after,before))==OLD_SPEC,"Exact previous gateway not confirmed")
        same_gateway_binding(get,binding)
        restore_timer(request,get,caller)
        same_gateway_binding(get,binding)
        save("rolled_back",gateway="manual",timerKind="staged",timerStatus="PAUSED",permanentMonitorEnabled=False)
        return report
    if action in STAGED_V6_ACTIONS:
        from reserve_v6_activation import operate_verified_monitor
        return operate_verified_monitor(request,get,settings,env,binding,catalog_preflight,save,report)
    require(route=="manual" and timer_kind(t,caller)=="staged" and t["status"]=="PAUSED","Use inspect/rollback for an existing activation")
    if action in ("activate-v6","verify-v6-timer"):
        from reserve_v6_activation import activate
        return activate(request,get,settings,bundle,env,binding,catalog_preflight,save,report)
    require(not warm_source(v),"Use activate-v6 for prepared three-minute profile")
    from reserve_auto_budget import economy_projection
    combined=action=="activate-v5"
    profile=COMBINED_PROFILE if combined else SERIAL_PROFILE
    live_kind="live10v5" if combined else "live10v4"
    forecast=economy_projection(COMBINED_DURATIONS if combined else RECENT_DURATIONS,10)
    prior=economy_projection(PRIOR_DURATIONS,10)
    save("budget_preflight",economyForecast=forecast,priorSlowTrialForecast=prior)
    require(forecast["withinTarget"] and prior["withinTarget"],"Ten-minute forecast exceeds 50% compute target")
    verify_attached_activation(get,binding)
    require(callable(catalog_preflight),"Catalog preflight unavailable; monitor remains paused")
    catalog=catalog_preflight()
    require(catalog.get("verified") is True and catalog.get("withinAutoCatalogLimit") is True and type(catalog.get("ageMinutes")) is int and 0<=catalog["ageMinutes"]<240,"Recent catalog not confirmed")
    save("catalog_readiness_preflight",catalogPreflight=catalog)
    manual=manual_status(request)
    save("manual_readiness_preflight",manualHealthDiagnostic={"available":True,**manual})
    revision=manual["revision"]
    require(manual["mode"]=="force_main" and manual["mainHealthy"] and manual["reserveReady"] and main_mode(status,revision),"Healthy forced main and reserve required")
    require(not status["telemetryFresh"],"Wait for old observations to expire before a new activation")
    v=stage_combined(request,get,settings,bundle,env,binding,revision,save) if combined else stage_serial(request,get,settings,bundle,env,binding,revision,save)
    source=combined_source(v,env) if combined else serial_source(v,env)
    require(source,"Only the verified ten-minute monitor may be activated")
    active_id=v["id"]
    path=TRIGGERS+"/"+LIVE_TRIGGER
    attempted=False
    try:
        same_gateway_binding(get,binding)
        require(digest(spec(get,g))==OLD_SPEC and staged_matches(get(path),FID,caller,LIVE_TRIGGER),"Preflight configuration changed")
        consistent_status(request,get,active_id,revision)
        require(staged_matches(get(path),FID,caller,LIVE_TRIGGER),"Prepared timer changed before activation")
        require(digest(spec(get,g))==OLD_SPEC,"Gateway changed before activation")
        activation_started=int(time.time()*1000)
        save("starting_authorized_monitor",originalGatewaySha256=OLD_SPEC,activationStartedAt=activation_started)
        attempted=True
        t=patch_timer(request,get,caller,live_rule(caller,10,profile),live_kind)
        if t["status"]=="PAUSED":
            wait(get,request(path+":resume",{},label="Resume exact authorized ten-minute monitor"))
            t=wait_timer(get,caller,lambda t:timer_kind(t,caller)==live_kind and t["status"]=="ACTIVE")
        require(timer_kind(t,caller)==live_kind and t["status"]=="ACTIVE","Recurring monitor not confirmed")
        save("monitor_active_forced_main",permanentMonitorEnabled=True,timerKind=live_kind,timerStatus="ACTIVE")
        # No additional health requests to Amvera: inspect stored results.
        # Six contiguous ten-minute observations prove the actual schedule.
        # Estimate observed runtime plus a margin before route promotion.
        deadline=time.monotonic()+7320
        samples={}
        runtime_samples={}
        stale_runtime_reads=0
        def ready(s):
            if combined:return combined_acceptance(runtime_samples,s,revision,activation_started,source)
            return observation_ready(s,revision,10) and len(samples)==6
        def verify_active():
            same_gateway_binding(get,binding)
            require(digest(spec(get,g))==OLD_SPEC,"Gateway changed during activation")
            current=get(path)
            require(timer_kind(current,caller)==live_kind and current["status"]=="ACTIVE","Monitor changed during activation")
            require(candidate(get)["id"]==active_id,"Economy alias changed during activation")
        while True:
            status=read_status_retry(request,verify_retry=verify_active,deadline=deadline)
            require(main_mode(status,revision),"Owner changed mode during activation")
            verify_active()
            if status["cadenceMinutes"]!=10 or status.get("probeProfile")!=profile:
                # Not an observation of the running ten-minute monitor.
                # Preserve the sample series; the next real sample will
                # detect a missed slot. Three old responses in a row fail closed.
                require(status["cadenceMinutes"] in (1,5) or status["cadenceMinutes"]==10 and status.get("probeProfile") in ((None,SERIAL_PROFILE) if combined else (None,)),"Unexpected runtime cadence/profile during activation")
                stale_runtime_reads+=1
                save("observe_old_runtime_ignored",status=status,distinctReadySamples=len(samples),staleRuntimeReads=stale_runtime_reads)
                require(stale_runtime_reads<3,"Repeated old cadence responses during activation")
                require(time.monotonic()<deadline,"Economy runtime not confirmed before deadline")
                time.sleep(20)
                continue
            stale_runtime_reads=0
            if combined:require(status.get("sourceSha")==source,"Unexpected v5 source during activation")
            if status.get("sampleAt") is not None:
                require(status.get("sampleProfile")==profile or status["sampleAt"]<activation_started,"New sample profile not confirmed")
            changed=record_runtime(runtime_samples,status,activation_started,10)
            record_activation(samples,status,activation_started,10)
            measured=runtime_budget(runtime_samples,10)
            save("observe_live_while_forced_main",status=status,distinctReadySamples=len(samples),staleRuntimeReads=0,
                 observedRuntimeBudget=measured)
            # Do not let a sequence of slow/uncertain checks disappear from
            # the projection just because a healthy streak starts later.
            if changed:
                require_runtime_budget(measured)
                require_reserve_readiness(runtime_samples,10)
            if ready(status):
                require_runtime_budget(measured,final=True)
                save("economy_observed_budget",observedForecast=measured["forecast"],distinctReadySamples=len(samples),acceptedWindowSamples=6,acceptanceProfile=profile)
                break
            require(time.monotonic()<deadline,"Six acceptable ten-minute observations not confirmed" if combined else "Six consecutive healthy ten-minute observations not confirmed")
            # Fewer private YDB/status invocations while the timer runs.
            # Two-minute polling remains shorter than the ten-minute sample slot.
            time.sleep(min(120,max(0,deadline-time.monotonic())))
        # No force_auto write. Promote only the known independent QR paths;
        # original incident and payment routes remain unchanged.
        status=consistent_status(request,get,active_id,revision)
        record_runtime(runtime_samples,status,activation_started,10)
        record_activation(samples,status,activation_started,10)
        measured=runtime_budget(runtime_samples,10)
        save("economy_budget_before_cutover",observedRuntimeBudget=measured)
        require_runtime_budget(measured,final=True)
        require(ready(status),"Readiness changed before gateway cutover")
        save("promoting_independent_routes")
        actual=change_gateway(request,get,g,before,after)
        _,_,_,kind=gateway_pair(actual)
        require(kind=="automatic","Gateway cannot be safely rolled back later")
        public_smoke(binding)
        status=consistent_status(request,get,active_id,revision)
        record_runtime(runtime_samples,status,activation_started,10)
        record_activation(samples,status,activation_started,10)
        measured=runtime_budget(runtime_samples,10)
        save("economy_budget_after_cutover",observedRuntimeBudget=measured)
        require_runtime_budget(measured,final=True)
        require(ready(status),"Readiness changed during public smoke")
        final=inventory(get)
        require(gateway_binding(final[0])==binding and final[4]=="automatic" and timer_kind(final[5],caller)==live_kind and final[5]["status"]=="ACTIVE","Final monitor and gateway readback differ")
        save("promoted_force_main",gateway="automatic",permanentMonitorEnabled=True,publicStatusVerified=True,
          automaticModeEnabled=False,realPurchaseVerified=False)
        return report
    except (Exception,SystemExit):
        if attempted:
            save("activation_failed_rollback_attempt")
            restore_failed_activation(request,get,g,binding,after,before,caller,revision,active_id)
            save("activation_failed_rolled_back",gateway="manual",timerKind="staged",timerStatus="PAUSED",permanentMonitorEnabled=False)
            # Diagnose only after the actual stop/rollback has been reported.
            # No health request is needed to restore the previous route.
            save("activation_failed_rolled_back",manualHealthDiagnostic=manual_diagnostic(request))
        raise
