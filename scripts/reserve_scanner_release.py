"""Guarded checkout-only scanner release. Do not change the pinned timer,
DNS, IAM, QR routing mode, YooKassa webhook or fiscal contact scheme."""
import base64
import datetime as dt
import hashlib
import json
import re
import time
import zipfile
from urllib.parse import urlencode

from reserve_live_activation import (REPAIR_TAG,REPAIR_DESCRIPTION,TRIGGER_ID,CALLER_ID,TRIGGERS,NAME,TIMER,RUNTIME,MAX_SIZE,
    operations,tagged,versions,owner,gateway_update,live_env,timers,timer_rule,timer_matches,timer_result,smoke,need,body)
from reserve_integrated_deploy import wait
from reserve_rollout_preflight import (FUNCTIONS,GATEWAYS,PAY_HOST,ROUTES,cloud_list,by_name,private_access,spec,version,
    checkout_gateway,domains,creds,rollback_state,provider_pending,catalog_state,valid_id)

PREVIEW_TAG="live-qr-preview-v1"
SCANNER_TAG="live-qr-scanner-v1"
COMPACT_TAG="live-qr-compact-v1"
TAGS=(REPAIR_TAG,PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG)
ASSETS={"qr-scanner-v1":"reserve-qr-scanner.cjs","qr-decoder-v1":"jsQR-1.4.0.js"}
FILES={"index.js","build-emergency-payment.cjs","reserve-cloud-entry.cjs","reserve-flow.cjs","reserve-event-journal.cjs","reserve-ydb-store.cjs",
       "reserve-notification-outbox.cjs","reserve-notice-worker.cjs","reserve-qr-scanner.cjs","jsQR-1.4.0.js","jsQR-LICENSE.txt","package.json","package-lock.json"}


def digest(bundle):
    need(bundle.is_file() and 0<bundle.stat().st_size<=MAX_SIZE,"Scanner bundle missing or oversized")
    h=hashlib.sha256()
    with zipfile.ZipFile(bundle) as z:
        names=z.namelist()
        need(set(names)==FILES and len(names)==len(FILES),"Unexpected scanner bundle contents")
        for name in sorted(names):
            need(0<z.getinfo(name).file_size<=2000000,"Unexpected scanner bundle member size")
            raw=z.read(name)
            h.update(name.encode()+b"\0"+str(len(raw)).encode()+b"\0"+raw)
    return h.hexdigest()


def release_env(base,tag,source):
    need(tag in (PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG) and re.fullmatch(r"[a-f0-9]{64}",source),"Unexpected scanner release")
    need(not any(k in base for k in ("RESERVE_RECEIPT_PHONE_ENABLED","RESERVE_RECEIPT_CLEANUP_ENABLED","RESERVE_QR_SCANNER_ENABLED","RESERVE_QR_SCANNER_PREVIEW","RESERVE_QR_COMPACT_PREVIEW")),"Unexpected existing feature settings")
    result={**base,"RESERVE_RUNTIME_DIGEST":source,"RESERVE_QR_SCANNER_ENABLED":"1","RESERVE_QR_SCANNER_PREVIEW":"1" if tag==PREVIEW_TAG else "0"}
    if tag==COMPACT_TAG:result["RESERVE_QR_COMPACT_PREVIEW"]="1"
    return result


def compatible(v,base,tag):
    env=v.get("environment",{})
    need(v.get("runtime")=="nodejs22" and v.get("entrypoint")=="index.handler" and v.get("serviceAccountId")==RUNTIME and not v.get("secrets"),
         "Unexpected checkout runtime")
    if tag==REPAIR_TAG:
        need(env==base and v.get("description")==REPAIR_DESCRIPTION,"Pinned maintenance release changed")
    else:
        source=env.get("RESERVE_RUNTIME_DIGEST","")
        need(v.get("description")=="Integrated live reserve "+tag and env==release_env(base,tag,source),"Scanner version or fiscal settings differ")


def destination(action,serving):
    need(serving in TAGS,"Unexpected serving tag")
    if action=="preview":
        need(serving in (REPAIR_TAG,PREVIEW_TAG),"Preview would replace enabled scanner")
        return PREVIEW_TAG
    if action=="enable":
        need(serving in (PREVIEW_TAG,SCANNER_TAG),"First publish and check the phone preview")
        return SCANNER_TAG
    if action=="compact":
        need(serving in (SCANNER_TAG,COMPACT_TAG),"First enable the verified scanner")
        return COMPACT_TAG
    if action=="rollback_compact":
        need(serving in (SCANNER_TAG,COMPACT_TAG),"Unexpected compact rollback source")
        return SCANNER_TAG
    if action=="rollback":
        return REPAIR_TAG
    raise SystemExit("Unknown scanner release action")


def page_check(html,tag,preview=False):
    need(isinstance(html,str) and "Резервная оплата" in html and 'action="/pay"' in html and 'name="point"' in html and "ТЕСТОВЫЙ МАГАЗИН" not in html,"Reserve form unavailable")
    scan=tag in (SCANNER_TAG,COMPACT_TAG) or tag==PREVIEW_TAG and preview
    need(('id="reserve-qr-open"' in html)==scan,"Unexpected scanner form")
    if tag==COMPACT_TAG:
        need('id="reserve-cart-add"' in html and 'data-reserve-cart-row=' in html and '/?hm_asset=qr-scanner-v2' in html,"Compact cart not present")
    if tag==COMPACT_TAG and preview:
        need('name="a" value="scanner-preview"' in html and 'name="send_receipt_email" type="checkbox"' in html and 'name="email"' not in html and 'name="phone"' not in html and 'type="button" disabled>Тестирование без оплаты' in html,"Optional receipt preview is not read-only")
    elif tag==PREVIEW_TAG and preview:
        need('name="a" value="scanner-preview"' in html and "Проверка сканера — оплата недоступна" in html and 'name="email"' not in html and 'name="phone"' not in html and 'type="button" disabled>Тестирование без оплаты' in html,"Preview is not read-only")
    else:
        need('name="a" value="scanner-preview"' not in html and re.search(r'name="email"[^>]*\brequired\b',html) and 'name="send_receipt_email"' not in html,"Live fiscal contact changed")


def release(request,provider,public,storage,bundle,settings,action):
    get=lambda url:request(url,label="Read-only scanner release inspection")
    need(settings.get("GITHUB_REPOSITORY")=="basskrsk-sudo/Basskrsk" and settings.get("GITHUB_REF")=="refs/heads/main","Unexpected scanner release caller")
    f=by_name(cloud_list(get,FUNCTIONS+"/functions","functions"),NAME)
    need(f and valid_id(f.get("id")) and f.get("status")=="ACTIVE" and f.get("labels",{}).get("purpose")=="reserve-checkout","Expected reserve function unavailable")
    fid=f["id"];need(private_access(get,fid),"Live function not private")
    gs=cloud_list(get,GATEWAYS,"apiGateways");g=checkout_gateway(gs)
    need(g and g.get("status")=="ACTIVE" and domains(g)=={PAY_HOST} and str((g.get("canary") or {}).get("weight","0"))=="0","Reserve-only gateway unavailable")
    for other in gs:
        if other["id"]!=g["id"]:need(fid not in json.dumps(spec(get,other)),"Another gateway references checkout")
    before=spec(get,g);serving,caller=operations(before,fid,set(ROUTES))
    need(caller==CALLER_ID and serving in TAGS,"Unexpected serving checkout")
    target=destination(action,serving)
    old=version(get,fid,REPAIR_TAG);old_env=old["environment"]
    try:since=int(old_env.get("RESERVE_MAINTENANCE_SINCE","0"))
    except (ValueError,TypeError):raise SystemExit("Invalid maintenance start") from None
    need(0<since<=int(time.time()*1000)+60000 and re.fullmatch(r"[a-f0-9]{64}",old_env.get("RESERVE_RUNTIME_DIGEST","")),"Invalid pinned runtime identity")
    base={**live_env(old,settings,get,since),"RESERVE_MAINTENANCE_TRIGGER":TRIGGER_ID,"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"RESERVE_RUNTIME_DIGEST":old_env["RESERVE_RUNTIME_DIGEST"]}
    compatible(old,base,REPAIR_TAG)
    previous=version(get,fid,serving);compatible(previous,base,serving)
    need(all(v for k,v in rollback_state(previous,old).items() if k!="sameVersion"),"Payment/rollback compatibility not verified")

    def invoke(tag,event):
        return request("https://functions.yandexcloud.net/"+fid+"?"+urlencode({"tag":tag,"integration":"raw"}),event,label="Private reserve GET verification")

    def maintenance(fresh=True):
        listed=timers(get)
        matching=[t for t in listed if t.get("name")==TIMER]
        need(len(matching)==1 and matching[0].get("id")==TRIGGER_ID and all(t.get("id")==TRIGGER_ID or fid not in json.dumps(t) for t in listed),"Unexpected maintenance consumers")
        actual=get(TRIGGERS+"/"+TRIGGER_ID)
        need(timer_matches(actual,timer_rule(fid,REPAIR_TAG,caller)),"Maintenance timer is not pinned to old release")
        if fresh:
            status=body(invoke(REPAIR_TAG,{"action":"reserve-maintenance-status"}),"Existing timer status")
            need(status.get("release")==REPAIR_TAG and timer_result(status,REPAIR_TAG,int(time.time()*1000)),"Existing timer heartbeat not fresh")

    def pending():
        p=provider_pending(provider,creds(base))
        need(all(v["complete"] and v["reserveCount"]==0 for v in p.values()),"Open reserve payments or incomplete list; no checkout switch")

    def verify_public(tag):
        smoke(public,storage)
        for q,preview in [("",False),("?scanner=1",True)]:
            code,_,raw=public("https://"+PAY_HOST+"/"+q)
            need(code==200,"Public scanner form unavailable")
            page_check(raw.decode("utf-8","replace"),tag,preview)
        if tag!=REPAIR_TAG:
            for name in ({**ASSETS,"qr-scanner-v2":"reserve-qr-scanner.cjs"} if tag==COMPACT_TAG else ASSETS):
                code,headers,raw=public("https://"+PAY_HOST+"/?hm_asset="+name)
                need(code==200 and "javascript" in next((v for k,v in headers.items() if k.lower()=="content-type"),"") and 1000<len(raw)<400000,"Public scanner asset unavailable")

    if action in ("rollback","rollback_compact"):
        # Rollback must not depend on the broken scanner, provider-list or
        # fresh heartbeat. Credentials and form protocol are identical.
        # Restore only the known old gateway spec; never revert to a broken
        # scanner because the post-rollback read-only checks fail.
        maintenance(fresh=False)
        prior=version(get,fid,target);compatible(prior,base,target)
        if serving!=target:
            need(spec(get,g)==before and version(get,fid,target)["id"]==prior["id"],"Rollback version or gateway changed")
            gateway_update(request,get,g,before,tagged(before,target))
        verify_public(target)
        maintenance()
        print("Old checkout restored and verified; timer unchanged",flush=True)
        return

    maintenance()
    catalog=catalog_state(storage,dt.datetime.now(dt.timezone.utc))
    need(catalog.get("bucket")=="private" and catalog.get("object")=="fresh" and catalog.get("ageHours",999)<=12,"Fresh private catalog not confirmed")
    verify_public(serving)
    if target==serving:
        print("Requested checkout mode already verified; maintenance unchanged",flush=True)
        return
    pending()
    source=digest(bundle)
    if action=="enable":
        need(previous["environment"].get("RESERVE_RUNTIME_DIGEST")==source,"Preview source differs; re-test exact bundle before enabling")
    env=release_env(base,target,source)
    existing=owner(versions(get,fid),target)
    if existing:
        new=version(get,fid,target);need(new["id"]==existing,"Existing scanner tag changed")
    else:
        need(spec(get,g)==before and private_access(get,fid),"Gateway or access changed before publication")
        result=wait(get,request(FUNCTIONS+"/versions",{"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler","description":"Integrated live reserve "+target,"resources":{"memory":"268435456"},"executionTimeout":"90s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[target]},label="Create one immutable scanner checkout version"))
        new=version(get,fid,target);need(new["id"]==result.get("id"),"Scanner version identity not confirmed")
    compatible(new,base,target)
    need(new["environment"]==env and private_access(get,fid),"Scanner source or access differs")
    ready=body(invoke(target,{"action":"reserve-live-readiness"}),"New checkout read-only readiness")
    need(ready.get("release")==REPAIR_TAG and all(ready.get(k) is True for k in ("catalog","ydb","maxIdentity","providerRead")),"Scanner dependencies not ready")
    for q,preview in [({},False),({"scanner":"1"},True)]:
        page=invoke(target,{"httpMethod":"GET","path":"/","queryStringParameters":q})
        need(page.get("statusCode")==200,"Private scanner form unavailable")
        page_check(page.get("body"),target,preview)
    with zipfile.ZipFile(bundle) as z:
        for name,filename in ({**ASSETS,"qr-scanner-v2":"reserve-qr-scanner.cjs"} if target==COMPACT_TAG else ASSETS).items():
            asset=invoke(target,{"httpMethod":"GET","path":"/","queryStringParameters":{"hm_asset":name}})
            need(asset.get("statusCode")==200 and isinstance(asset.get("body"),str) and asset["body"].encode()==z.read(filename),"Private scanner asset differs from bundle")

    maintenance();pending()
    need(spec(get,g)==before and version(get,fid,serving)["id"]==previous["id"] and version(get,fid,target)["id"]==new["id"],"Pinned releases or gateway changed")
    after=tagged(before,target)
    try:
        gateway_update(request,get,g,before,after)
        verify_public(target)
        maintenance()
    except (Exception,SystemExit):
        observed=spec(get,g)
        if observed==after:
            gateway_update(request,get,g,after,before)
            verify_public(serving)
            maintenance()
            print("Restored prior pinned checkout; timer untouched",flush=True)
        raise SystemExit("Scanner checkout switch not confirmed; inspect gateway before retry") from None
    print("Scanner checkout mode verified: "+action+"; existing maintenance timer, fiscal mode and DNS unchanged",flush=True)
