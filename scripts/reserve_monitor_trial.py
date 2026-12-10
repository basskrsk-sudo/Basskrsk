"""Finite actual timer acceptance, using the existing private staging function.
No permanent schedule, live routing, DNS, payment or MAX subscription changes."""
import base64
import copy
import datetime as dt
import hashlib
import json
import re
import time
from urllib.parse import urlencode,urlsplit,parse_qs

from reserve_integrated_deploy import FID,RUNTIME,target,unique_tag,wait,require
from reserve_rollout_preflight import FOLDER,FUNCTIONS,YDB,YDB_ID,BUCKET,version,private_access,valid_id
from reserve_live_activation import TRIGGERS,CALLER_ID,TIMER as OLD_TIMER,CRON as OLD_CRON,timer_diagnostics,timers

PURPOSE="reserve-minute-trial"
MAX_DURATION=25*60
TAG_PREFIX="minute-test-"


def finite_cron(now):
    start=now.replace(second=0,microsecond=0)+dt.timedelta(minutes=1)
    if start.hour==23 and start.minute>52:
        start=(start+dt.timedelta(days=1)).replace(hour=0,minute=0)
    times=[start+dt.timedelta(minutes=i) for i in range(15) if (start+dt.timedelta(minutes=i)).date()==start.date()]
    require(len(times)>=8,"Insufficient finite trial window")
    values=lambda field:','.join(str(v) for v in sorted({getattr(t,field) for t in times}))
    # At most 30 invocations, even if crossing an hour boundary. Explicit
    # calendar date/year prevents any recurring charge on subsequent days.
    return " ".join((values("minute"),values("hour"),str(start.day),str(start.month),"?",str(start.year)))


def expand(field,lo,hi):
    if not isinstance(field,str):return None
    values=set()
    for part in field.split(","):
        if not re.fullmatch(r"\d{1,4}(?:-\d{1,4})?",part):return None
        a,*b=map(int,part.split("-"));z=b[0] if b else a
        if not lo<=a<=z<=hi:return None
        values.update(range(a,z+1))
    return values


def same_schedule(actual,expected):
    if not isinstance(actual,str):return False
    a,b=actual.split(),expected.split()
    if len(a)!=6 or len(b)!=6 or a[4]!="?" or b[4]!="?":return False
    return all(expand(a[i],lo,hi)==expand(b[i],lo,hi) and expand(b[i],lo,hi) is not None for i,lo,hi in ((0,0,59),(1,0,23),(2,1,31),(3,1,12),(5,1970,2099)))


def matches(row,name,rule,active=True):
    if row.get("name")!=name or row.get("folderId")!=FOLDER or not valid_id(row.get("id")) or row.get("labels",{}).get("purpose")!=PURPOSE:return False
    try:
        if not same_schedule(row["rule"]["timer"]["cronExpression"],rule["timer"]["cronExpression"]):return False
        normalized=copy.deepcopy(row);wanted=copy.deepcopy(rule)
        normalized["rule"]["timer"]["cronExpression"]=OLD_CRON
        wanted["timer"]["cronExpression"]=OLD_CRON
        normalized["name"]=OLD_TIMER;normalized["labels"]["purpose"]="reserve-payment-maintenance"
        checks=timer_diagnostics(normalized,wanted)
        return all(v for k,v in checks.items() if active or k!="active")
    except (TypeError,KeyError,AttributeError):return False


def environment(get,test_id,now):
    db=get(YDB)
    require(db.get("id")==YDB_ID and db.get("folderId")==FOLDER and db.get("name")=="hvostmarket-reserve-events" and db.get("status")=="RUNNING" and "serverlessDatabase" in db,"Expected YDB unavailable")
    ep=urlsplit(db.get("endpoint",""));paths=parse_qs(ep.query).get("database",[])
    require(ep.scheme=="grpcs" and ep.netloc=="ydb.serverless.yandexcloud.net:2135" and len(paths)==1 and re.fullmatch(r"/ru-central1/[a-z0-9]{20}/"+YDB_ID,paths[0]),"Unexpected database endpoint")
    start=int(now*1000)
    return {"RESERVE_MONITOR_TRIAL":"1","RESERVE_STAGE_ONLY":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_MONITOR_TEST_ID":test_id,"RESERVE_MONITOR_START":str(start),"RESERVE_MONITOR_EXPIRES":str(start+MAX_DURATION*1000),"RESERVE_YDB_ENDPOINT":"grpcs://"+ep.netloc,"RESERVE_YDB_DATABASE":paths[0],"RESERVE_CATALOG_BUCKET":BUCKET}


def body(envelope,test_id):
    try:
        r=json.loads(envelope["body"])
        require(envelope.get("statusCode")==200 and r.get("ok") is True and r.get("trialId")==test_id and r.get("liveRoutingChanged") is False,"Trial response not confirmed")
        return r
    except (KeyError,ValueError,TypeError):
        raise SystemExit("Invalid trial response") from None


def evidence(r,ident,now):
    if r.get("observed") is not True:return False
    return r.get("triggerId")==ident and type(r.get("consecutive")) is int and 3<=r["consecutive"]<=15 and type(r.get("at")) is int and type(r.get("slot")) is int and r["slot"]==r["at"]//60000 and -5000<=now-r["at"]<=150000 and type(r.get("completedAt")) is int and 0<=r["completedAt"]-r["at"]<=150000 and r.get("telemetryFresh") is True and r.get("main") in ("healthy","down","uncertain") and all(r.get(k) is True for k in ("catalog","maintenance","form","reserveReady"))


def deploy(request,bundle,settings):
    get=lambda url:request(url,label="Read-only trial resource inspection")
    rows=target(get)
    tag=TAG_PREFIX+unique_tag(settings).removeprefix("integrated-")
    require(not any(tag in v.get("tags",[]) for v in rows),"Trial tag exists; rerun as new attempt")
    test_id=hashlib.sha256(tag.encode()).hexdigest()[:32]
    name="hvostmarket-minute-trial-"+test_id[:12]
    require(not any(t.get("name")==name for t in timers(get)),"Trial timer already exists")
    env=environment(get,test_id,time.time())
    require(bundle.is_file() and 0<bundle.stat().st_size<=3500000,"Trial bundle missing or oversized")
    v=wait(get,request(FUNCTIONS+"/versions",{"functionId":FID,"runtime":"nodejs22","entrypoint":"index.handler","description":"Disabled checkout staging actual minute monitor "+settings["GITHUB_SHA"][:12],"resources":{"memory":"268435456"},"executionTimeout":"45s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[tag]},label="Create one finite private monitor candidate"))
    current=version(get,FID,tag)
    require(current.get("id")==v.get("id") and current.get("environment")==env and current.get("serviceAccountId")==RUNTIME and current.get("entrypoint")=="index.handler" and not current.get("secrets") and current.get("runtime")=="nodejs22" and private_access(get,FID),"Candidate configuration mismatch")
    invoke=lambda action:body(request("https://functions.yandexcloud.net/"+FID+"?"+urlencode({"tag":tag,"integration":"raw"}),{"action":action},label="Private minute trial status"),test_id)
    initial=invoke("reserve-monitor-trial-status")
    require(initial.get("observed") is False,"Trial namespace not empty")
    require(int(env["RESERVE_MONITOR_EXPIRES"])/1000-time.time()>12*60,"Insufficient trial time remaining")
    cron=finite_cron(dt.datetime.now(dt.timezone.utc))
    rule={"timer":{"cronExpression":cron,"payload":"reserve-monitor-trial-v1:"+test_id,"invokeFunction":{"functionId":FID,"functionTag":tag,"serviceAccountId":CALLER_ID}}}
    ident=None;accepted=False;stopped=False
    try:
        print("Creating finite calendar-bound minute test; no recurring production timer",flush=True)
        t=wait(get,request(TRIGGERS,{"folderId":FOLDER,"name":name,"description":"Finite private actual-minute health acceptance","labels":{"project":"hvostmarket","purpose":PURPOSE},"rule":rule},label="Create finite trial timer"))
        require(valid_id(t.get("id")),"Trial trigger identity not confirmed")
        ident=t["id"]
        path=TRIGGERS+"/"+ident
        deadline=time.monotonic()+240
        while True:
            t=get(path)
            require(t.get("id")==ident and matches(t,name,rule,False),"Unexpected trial timer configuration")
            if matches(t,name,rule):break
            require(t.get("status")!="PAUSED" and time.monotonic()<deadline,"Trial trigger not active")
            time.sleep(5)
        print("Exact finite timer target and schedule verified",flush=True)
        deadline=time.monotonic()+420
        last=None
        while time.monotonic()<deadline:
            r=invoke("reserve-monitor-trial-status")
            if r.get("observed"):
                require(r.get("triggerId")==ident,"Unexpected actual trigger identity")
                safe={k:r.get(k) for k in ("consecutive","main","reserveReady","telemetryFresh","catalog","maintenance","form","wouldRoute")}
                require(safe["main"] in ("healthy","down","uncertain","unknown") and safe["wouldRoute"] in ("main","reserve","hold") and type(safe["consecutive"]) is int and 1<=safe["consecutive"]<=15 and all(type(safe[k]) is bool for k in ("reserveReady","telemetryFresh","catalog","maintenance","form")),"Unexpected trial telemetry")
                if safe!=last:print("Actual minute observation: "+json.dumps(safe,sort_keys=True),flush=True);last=safe
                if evidence(r,ident,int(time.time()*1000)):
                    accepted=True;break
            time.sleep(15)
    finally:
        if ident is not None:
            path=TRIGGERS+"/"+ident
            t=get(path)
            require(t.get("id")==ident and matches(t,name,rule,False),"Trial timer changed; finite schedule limits remaining calls")
            if t.get("status")!="PAUSED":
                wait(get,request(path+":pause",{},label="Pause exact finite trial timer"))
            t=get(path)
            require(t.get("id")==ident and t.get("status")=="PAUSED" and matches(t,name,rule,False),"Trial pause not confirmed; finite schedule limits remaining calls")
            stopped=True
            print("Finite trial timer paused; waiting for in-flight invocation to finish",flush=True)
            time.sleep(50)
            require(invoke("reserve-monitor-trial-cleanup").get("ok") is True,"Isolated trial cleanup not confirmed")
            # Remove only this exact paused disposable trigger. The function
            # version remains private and expired for later log verification.
            t=get(path)
            require(t.get("id")==ident and t.get("status")=="PAUSED" and matches(t,name,rule,False),"Trial timer changed before deletion")
            wait(get,request(path,label="Delete exact paused disposable trial timer",method="DELETE"))
            require(not any(t.get("id")==ident or t.get("name")==name for t in timers(get)),"Trial timer deletion not confirmed")
            print("Isolated test rows and disposable trigger cleaned up",flush=True)
    require(accepted and stopped,"Three consecutive actual minute observations with ready reserve not confirmed")
    print("Actual minute monitor acceptance: three consecutive real trigger observations; reserve catalog/form/payment heartbeat verified; live routing unchanged; trial stopped and cleaned up",flush=True)
