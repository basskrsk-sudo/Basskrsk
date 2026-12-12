"""Shared fail-closed guard for a disposable/paused auto-router bootstrap timer.

No cloud writes. An accidentally resumed bootstrap can invoke only the original
read-only QR tag once on a fixed calendar date, never a recurring schedule.
"""
import copy
import datetime as dt
import re
from reserve_rollout_preflight import FOLDER,valid_id
from reserve_live_activation import TIMER as OLD_TIMER,CRON as OLD_CRON,timer_diagnostics

NAME="hvostmarket-reserve-qr-auto-minute"
PURPOSE="reserve-auto-router-bootstrap"
PAYLOAD="reserve-auto-minute-bootstrap-v1"
TAG="qr-redirect"

def finite_single_cron(now):
    if now.tzinfo is None:raise ValueError("UTC clock required")
    day=now.astimezone(dt.timezone.utc).date()+dt.timedelta(days=2)
    return f"0 0 {day.day} {day.month} ? {day.year}"

def single_date(value):
    if not isinstance(value,str):return False
    p=value.split()
    if len(p)!=6 or p[4]!="?" or any(not re.fullmatch(r"\d{1,4}",p[i]) for i in (0,1,2,3,5)):
        return False
    try:
        dt.datetime(int(p[5]),int(p[3]),int(p[2]),int(p[1]),int(p[0]),tzinfo=dt.timezone.utc)
        return 2026<=int(p[5])<=2099
    except ValueError:return False

def rule(fid,caller,cron):
    if not valid_id(fid) or not valid_id(caller) or not single_date(cron):raise ValueError("Invalid bootstrap target")
    return {"timer":{"cronExpression":cron,"payload":PAYLOAD,"invokeFunction":{"functionId":fid,"functionTag":TAG,"serviceAccountId":caller}}}

def matches(t,fid,caller,paused=True):
    try:
        if t.get("name")!=NAME or t.get("folderId")!=FOLDER or not valid_id(t.get("id")) or t.get("labels")!={"project":"hvostmarket","purpose":PURPOSE}:return False
        if paused and t.get("status")!="PAUSED":return False
        if not paused and t.get("status") not in {"PAUSED","ACTIVE","CREATING"}:return False
        cron=t["rule"]["timer"]["cronExpression"]
        if not single_date(cron):return False
        # Reuse the production shape/target/retry/DLQ validator; the only
        # differences are this exact identity, payload and single-date cron.
        expected=rule(fid,caller,cron)
        normalized=copy.deepcopy(t)
        normalized["name"]=OLD_TIMER
        normalized["labels"]={"project":"hvostmarket","purpose":"reserve-payment-maintenance"}
        normalized["rule"]["timer"]["cronExpression"]=OLD_CRON
        expected["timer"]["cronExpression"]=OLD_CRON
        return all(v for k,v in timer_diagnostics(normalized,expected).items() if k!="active")
    except (TypeError,KeyError,AttributeError,ValueError):return False

def safe_references(rows,fid,caller):
    # All references, including unusual trigger kinds, must be accounted for.
    import json
    candidates=[t for t in rows if t.get("name")==NAME or fid in json.dumps(t)]
    return len(candidates)<=1 and all(matches(t,fid,caller) for t in candidates)
