"""Guarded reserve checkout release. Manual receipt mode upgrades the existing
worker first and preserves its heartbeat identity. No DNS, IAM or webhook changes."""
import base64
import copy
import datetime as dt
import hashlib
import json
import re
import time
import zipfile
from urllib.parse import urlencode, quote

from reserve_live_activation import (REPAIR_TAG,REPAIR_DESCRIPTION,TRIGGER_ID,CALLER_ID,TRIGGERS,NAME,TIMER,RUNTIME,MAX_SIZE,
    operations,tagged,versions,owner,gateway_update,live_env,timers,timer_rule,timer_matches,timer_result,smoke,need,body)
from reserve_integrated_deploy import wait
from reserve_rollout_preflight import (FUNCTIONS,GATEWAYS,PAY_HOST,DIRECT_PAY_HOST,DIRECT_PAY_ID,OBJECT,ROUTES,cloud_list,by_name,private_access,spec,version,
    checkout_gateway,domains,creds,rollback_state,provider_pending,catalog_state,valid_id,object_list,ROLLBACK)

PREVIEW_TAG="live-qr-preview-v1"
SCANNER_TAG="live-qr-scanner-v1"
COMPACT_TAG="live-qr-compact-v1"
MANUAL_TAG="live-qr-manual-receipt-v1"
BROWSER_TAG="live-qr-manual-receipt-r2"
CONTACT_TAG="live-qr-support-phone-v1"
RECEIPT_COPY_TAG="live-qr-support-phone-v2"
DIRECT_TAG="live-qr-direct-origin-v1"
CONTACT_CHECKOUT_TAGS=(CONTACT_TAG,RECEIPT_COPY_TAG,DIRECT_TAG)
MANUAL_CHECKOUT_TAGS=(MANUAL_TAG,BROWSER_TAG,*CONTACT_CHECKOUT_TAGS)
CONTACT_WORKER="contact-worker-v1"
WORKER_TAGS=(REPAIR_TAG,MANUAL_TAG,CONTACT_TAG)
COMPANY_EMAIL="XBOCTMAPKET@yandex.ru"
RECEIPT_WORKER="receipt-worker-v1"
TAGS=(REPAIR_TAG,PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG,*MANUAL_CHECKOUT_TAGS)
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
    need(tag in (PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG,*MANUAL_CHECKOUT_TAGS) and re.fullmatch(r"[a-f0-9]{64}",source),"Unexpected scanner release")
    need(not any(k in base for k in ("RESERVE_RECEIPT_PHONE_ENABLED","RESERVE_RECEIPT_CLEANUP_ENABLED","RESERVE_QR_SCANNER_ENABLED","RESERVE_QR_SCANNER_PREVIEW","RESERVE_QR_COMPACT_PREVIEW","RESERVE_RECEIPT_MANUAL_ENABLED","RESERVE_RECEIPT_ARCHIVE_EMAIL","RESERVE_CONTACT_PHONE_REQUIRED")),"Unexpected existing feature settings")
    result={**base,"RESERVE_RUNTIME_DIGEST":source,"RESERVE_QR_SCANNER_ENABLED":"1","RESERVE_QR_SCANNER_PREVIEW":"1" if tag==PREVIEW_TAG else "0"}
    if tag in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS):result["RESERVE_QR_COMPACT_PREVIEW"]="1"
    if tag in MANUAL_CHECKOUT_TAGS:result.update({"RESERVE_RECEIPT_MANUAL_ENABLED":"1","RESERVE_RECEIPT_ARCHIVE_EMAIL":COMPANY_EMAIL})
    if tag in CONTACT_CHECKOUT_TAGS:result["RESERVE_CONTACT_PHONE_REQUIRED"]="1"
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
    if action=="direct_origin":
        # Both reviewed support-phone versions use the same signed attempt,
        # fiscal flags and worker. The direct bundle includes the receipt-copy
        # improvement; publishing that cosmetic intermediate version is not
        # required. All environment, pin, readiness and worker checks below
        # remain mandatory before the gateway can be changed.
        need(serving in (CONTACT_TAG,RECEIPT_COPY_TAG,DIRECT_TAG),"Verified support-phone checkout required")
        return DIRECT_TAG
    if serving==DIRECT_TAG:
        raise SystemExit("Direct-origin checkout requires a compatible reviewed successor")
    if action=="preview":
        need(serving in (REPAIR_TAG,PREVIEW_TAG),"Preview would replace enabled scanner")
        return PREVIEW_TAG
    if action=="enable":
        need(serving in (PREVIEW_TAG,SCANNER_TAG),"First publish and check the phone preview")
        return SCANNER_TAG
    if action=="compact":
        need(serving in (SCANNER_TAG,COMPACT_TAG),"First enable the verified scanner")
        return COMPACT_TAG
    if action=="manual_receipt":
        need(serving in (COMPACT_TAG,MANUAL_TAG),"Compact checkout required")
        return MANUAL_TAG
    if action=="browser_fix":
        need(serving in MANUAL_CHECKOUT_TAGS,"Verified manual receipt checkout required")
        return BROWSER_TAG
    if action=="contact_phone":
        need(serving in (BROWSER_TAG,CONTACT_TAG),"Verified browser checkout required")
        return CONTACT_TAG
    if action=="receipt_copy":
        need(serving in CONTACT_CHECKOUT_TAGS,"Verified support-phone checkout required")
        return RECEIPT_COPY_TAG
    if action=="rollback_copy":
        need(serving in CONTACT_CHECKOUT_TAGS,"Unexpected receipt-copy rollback source")
        return CONTACT_TAG
    if action=="rollback_phone":
        need(serving in (BROWSER_TAG,*CONTACT_CHECKOUT_TAGS),"Unexpected support phone rollback source")
        return BROWSER_TAG
    if action=="rollback_receipt":
        need(serving in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS),"Unexpected manual receipt rollback source")
        return COMPACT_TAG
    if action=="rollback_compact":
        need(serving in (SCANNER_TAG,COMPACT_TAG),"Unexpected compact rollback source")
        return SCANNER_TAG
    if action=="rollback":
        return REPAIR_TAG
    raise SystemExit("Unknown scanner release action")


def page_check(html,tag,preview=False):
    need(isinstance(html,str) and "Резервная оплата" in html and 'action="/pay"' in html and 'name="point"' in html and "ТЕСТОВЫЙ МАГАЗИН" not in html,"Reserve form unavailable")
    scan=tag in (SCANNER_TAG,COMPACT_TAG,*MANUAL_CHECKOUT_TAGS) or tag==PREVIEW_TAG and preview
    need(('id="reserve-qr-open"' in html)==scan,"Unexpected scanner form")
    if tag in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS):
        need('id="reserve-cart-add"' in html and 'data-reserve-cart-row=' in html and '/?hm_asset=qr-scanner-v2' in html,"Compact cart not present")
    if tag in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS) and preview:
        need('name="a" value="scanner-preview"' in html and 'name="send_receipt_email" type="checkbox"' in html and 'name="email"' not in html and 'name="phone"' not in html and 'type="button" disabled>Тестирование без оплаты' in html,"Optional receipt preview is not read-only")
    elif tag in MANUAL_CHECKOUT_TAGS:
        if tag in CONTACT_CHECKOUT_TAGS:
            phone=html.find('name="contact_phone"')
            button=html.find('<button>Перейти к оплате через ЮKassa</button>')
            checkbox=html.find('name="send_receipt_email"')
            close=html.find('</form>')
            need(0<=phone<button<checkbox<close and re.search(r'<button>Перейти к оплате через ЮKassa</button>\s*<fieldset><legend>Кассовый чек</legend>',html),"Optional receipt must follow the payment button inside the form")
        need(bool(re.search(r'name="contact_phone" type="tel"[^>]*\brequired\b',html))==(tag in CONTACT_CHECKOUT_TAGS),"Support phone field differs")
        need('name="receipt_mode" value="manual-v1"' in html and 'name="send_receipt_email" type="checkbox"' in html and 'name="phone"' not in html and not re.search(r'name="email"[^>]*\brequired\b',html) and 'name="a" value="scanner-preview"' not in html and COMPANY_EMAIL not in html,"Optional receipt form not verified")
        if tag in (RECEIPT_COPY_TAG,DIRECT_TAG):
            receipt=re.search(r"<fieldset><legend>Кассовый чек</legend>.*?</fieldset>",html,re.S)
            need(receipt and "<small" not in receipt[0] and "Отправить чек на почту" in receipt[0] and 'class="receipt-email"' in receipt[0] and 'name="email"' in receipt[0],"Receipt explanatory copy was not removed")
    elif tag==PREVIEW_TAG and preview:
        need('name="a" value="scanner-preview"' in html and "Проверка сканера — оплата недоступна" in html and 'name="email"' not in html and 'name="phone"' not in html and 'type="button" disabled>Тестирование без оплаты' in html,"Preview is not read-only")
    else:
        need('name="a" value="scanner-preview"' not in html and re.search(r'name="email"[^>]*\brequired\b',html) and 'name="send_receipt_email"' not in html,"Live fiscal contact changed")


def browser_headers(headers,tag):
    if tag in (BROWSER_TAG,*CONTACT_CHECKOUT_TAGS):
        need(isinstance(headers,dict) and next((v for k,v in headers.items() if k.lower()=="referrer-policy"),None)=="strict-origin","Browser form referrer policy not verified")


def verify_pinned_public(verify,check_pin,tag,*,attempts=4,pause=time.sleep):
    """Bounded GET-only propagation check after an exact gateway update.

    Never retry a gateway write, weaken a form check, or proceed after a
    concurrent pin change. A persistent mismatch still triggers rollback.
    """
    need(type(attempts) is int and 1<=attempts<=4,"Invalid public verification limit")
    for attempt in range(1,attempts+1):
        check_pin()
        try:
            verify(tag)
        except (Exception,SystemExit):
            check_pin()
            print("Public scanner verification attempt "+str(attempt)+" not confirmed",flush=True)
            if attempt==attempts:
                raise
            pause(8)
        else:
            check_pin()
            print("Public scanner form, headers and assets verified",flush=True)
            return


def check_direct_session(html):
    # Inspect only the non-secret payload of the signed token, never log it.
    # This proves the live gateway actually forwarded its technical Host.
    match=re.search(r'name="a" value="([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}"',html)
    need(match is not None,"Direct gateway session unavailable")
    try:
        part=match.group(1)
        data=json.loads(base64.urlsafe_b64decode(part+"="*(-len(part)%4)))
    except Exception:
        raise SystemExit("Direct gateway session unreadable") from None
    need(isinstance(data,dict) and data.get("kind")=="attempt" and data.get("checkoutOrigin")=="https://"+DIRECT_PAY_HOST,"Direct gateway Host not verified")


def direct_catalog_smoke(public,storage):
    code,_,raw=storage(OBJECT)
    need(code==200 and len(raw)<=2*1024*1024,"Private catalog unavailable for direct QR smoke")
    c=json.loads(raw);p=next((x for x in c["points"] if x.get("defaultPartner")),None)
    v=next((x for x in c["variants"] if sum(1 for y in c["variants"] if y["slug"]==x["slug"] or y["productId"]==x["slug"])==1),None)
    need(p and v,"No catalog entry for direct QR smoke")
    for path in ("/point/"+quote(p["id"],safe=""),"/p/"+quote(p["id"],safe="")+"/"+quote(v["slug"],safe="")):
        code,_,raw=public("https://"+DIRECT_PAY_HOST+path)
        html=raw.decode("utf-8","replace")
        need(code==200 and 'value="'+p["id"]+'" selected' in html and 'value="'+p["defaultPartner"]+'" selected' in html,"Direct QR point or advisor smoke failed")
        if path.startswith("/p/"):
            need('value="'+v["id"]+'" selected' in html,"Direct QR product smoke failed")
    print("Direct catalog QR GET checks passed; public DNS routing not certified",flush=True)


def worker_tag(timer,fid,caller):
    matches=[tag for tag in WORKER_TAGS if timer_matches(timer,timer_rule(fid,tag,caller))]
    need(len(matches)==1,"Unexpected existing maintenance timer")
    return matches[0]


def worker_status_ok(status,tag,now,since=0):
    if status.get("release")!=REPAIR_TAG or not timer_result(status,REPAIR_TAG,now):
        return False
    h=status["heartbeat"]
    if tag==REPAIR_TAG:return True
    if h.get("receiptWorker")!=RECEIPT_WORKER or h["at"]<since:return False
    return tag!=CONTACT_TAG or h.get("contactWorker")==CONTACT_WORKER


def worker_ready_for(serving,worker):
    if serving in CONTACT_CHECKOUT_TAGS:return worker==CONTACT_TAG
    if serving in MANUAL_CHECKOUT_TAGS:return worker in (MANUAL_TAG,CONTACT_TAG)
    return worker in WORKER_TAGS


def move_worker(request,get,current,fid,caller,target):
    # Compare-and-update ONLY the existing trigger rule, preserving schedule,
    # payload, invoker, retries, identity and all other resource properties.
    path=TRIGGERS+"/"+TRIGGER_ID
    before=worker_tag(current,fid,caller)
    need(target in WORKER_TAGS and get(path)==current,"Maintenance timer changed concurrently")
    if target==before:return current
    rule=copy.deepcopy(current["rule"])
    timer=rule["timer"]
    action="invokeFunction" if "invokeFunction" in timer else "invokeFunctionWithRetry"
    timer[action]["functionTag"]=target
    wait(get,request(path,{"updateMask":"rule","rule":rule},label="Retarget existing receipt-capable timer",method="PATCH"))
    deadline=time.monotonic()+120
    while True:
        t=get(path)
        if timer_matches(t,timer_rule(fid,target,caller)):return t
        need(t.get("id")==TRIGGER_ID and t.get("status")!="PAUSED" and time.monotonic()<deadline,"Maintenance timer update not confirmed")
        time.sleep(3)


class VersionCreateThrottled(SystemExit):
    """Sanitized HTTP 429; the raw response is never logged."""
    def __init__(self,reason):
        self.reason=reason
        super().__init__("Create scanner checkout version: HTTP 429 ("+reason+")")


def tag_inventory(rows,fid):
    tags={}
    for row in rows:
        need(row.get("functionId")==fid and valid_id(row.get("id")),"Unexpected version inventory")
        labels=row.get("tags",[])
        need(isinstance(labels,list),"Invalid version tag inventory")
        for tag in labels:
            need(isinstance(tag,str) and re.fullmatch(r"\$latest|[a-z][-_0-9a-z]{0,62}",tag) and tag not in tags,"Ambiguous version tag inventory")
            tags[tag]=row["id"]
    need("$latest" in tags,"Latest version not confirmed")
    return tags


def free_retired_preview(request,get,fid,base,reason,verify_consumers):
    """One narrowly scoped quota repair for the support-phone release.

    Caller checks the current browser/receipt worker and every gateway/trigger.
    Retire the unused camera preview label only; keep every runnable version.
    Never change an active label or remove scaling policy.
    """
    before=tag_inventory(versions(get,fid),fid)
    print("Scanner version tag inventory: "+str(len(before)-1)+" custom tags; quota reason: "+reason,flush=True)
    # A specific concurrency/other quota must never trigger tag retirement.
    # An unclassified 429 is eligible only with an inventory already at the
    # documented default of ten custom labels. The retired label is restored
    # if publication subsequently fails without creating the target.
    need(reason=="serverless.functionTags.count" or reason=="unclassified" and len(before)-1>=10,
         "Tag quota not established; no tag removed")
    need(PREVIEW_TAG in before and CONTACT_TAG not in before,"Retired preview or target state differs; no tag removed")
    need(all(tag in before for tag in (REPAIR_TAG,SCANNER_TAG,COMPACT_TAG,MANUAL_TAG,BROWSER_TAG)),"Required rollback tag missing; no tag removed")
    preview=version(get,fid,PREVIEW_TAG)
    compatible(preview,base,PREVIEW_TAG)
    need(preview["id"]==before[PREVIEW_TAG] and preview["id"] not in [before[tag] for tag in ("$latest",REPAIR_TAG,SCANNER_TAG,COMPACT_TAG,MANUAL_TAG,BROWSER_TAG)],
         "Preview version is active or shared; no tag removed")
    verify_consumers()
    raw=get(FUNCTIONS+"/functions/"+fid+"/scalingPolicies?pageSize=100")
    need(isinstance(raw,dict) and set(raw)<={"scalingPolicies","nextPageToken"},"Scaling policy inventory unavailable")
    policies=object_list({"scalingPolicies":raw.get("scalingPolicies",[]),"nextPageToken":raw.get("nextPageToken")},"scalingPolicies")
    need(all(p.get("functionId")==fid and isinstance(p.get("tag"),str) and p["tag"]!=PREVIEW_TAG for p in policies),"Preview has a scaling policy; no tag removed")
    need(tag_inventory(versions(get,fid),fid)==before,"Version inventory changed; no tag removed")
    verify_consumers()
    response=wait(get,request(FUNCTIONS+"/versions/"+preview["id"]+":removeTag",{"tag":PREVIEW_TAG},label="Remove only retired scanner preview tag"))
    # Check the immutable version still exists, with every other tag unchanged.
    after=tag_inventory(versions(get,fid),fid)
    need(after=={k:v for k,v in before.items() if k!=PREVIEW_TAG},"Retired tag removal not confirmed; inspect cloud")
    retained=get(FUNCTIONS+"/versions/"+preview["id"])
    need(retained.get("id")==preview["id"] and retained.get("functionId")==fid and retained.get("status")=="ACTIVE" and PREVIEW_TAG not in retained.get("tags",[]),
         "Retired preview version retention not confirmed")
    verify_consumers()
    print("Retired scanner preview tag removed; version and all rollback tags retained",flush=True)
    return before


def restore_retired_preview(request,get,fid,before,verify_consumers):
    """Restore only the exact old label when failed creation made no changes."""
    after=tag_inventory(versions(get,fid),fid)
    if after!={k:v for k,v in before.items() if k!=PREVIEW_TAG}:
        print("Version inventory changed; no automatic tag restoration",flush=True)
        return
    verify_consumers()
    wait(get,request(FUNCTIONS+"/versions/"+before[PREVIEW_TAG]+":setTag",{"tag":PREVIEW_TAG},label="Restore retired preview tag after unsuccessful publication"))
    need(tag_inventory(versions(get,fid),fid)==before,"Preview tag restoration not confirmed")
    print("Restored retired preview tag; live checkout unchanged",flush=True)


# Exact known version pins from read-only inventory run 52811671996,
# 2026-12-30 18:22 UTC. Three unknown historical labels are not candidates.
AUDITED_DIRECT_PINS={
    "$latest":"d4e1249lhgh2mhs8419e",
    CONTACT_TAG:"d4e1249lhgh2mhs8419e",
    REPAIR_TAG:"d4e7so6epjcdmq95pf5h",
    SCANNER_TAG:"d4e803g8h6gu9t3ecqpr",
    COMPACT_TAG:"d4e49e716639cmrdrsl5",
    MANUAL_TAG:"d4epcphmcgp5hvbhru48",
    BROWSER_TAG:"d4epsg8710q0l0r8o037",
    ROLLBACK:"d4eks8sev1pe170kce99",
}


def direct_retirement_allowed(action,serving,worker,settings):
    return (action=="direct_origin" and serving==CONTACT_TAG and worker==CONTACT_TAG
            and settings.get("SCANNER_RETIRE_CONFIRMED")=="true")


def free_retired_scanner(request,get,fid,base,reason,verify_consumers):
    """Retire only the reviewed first scanner label, never its version.
    Manual explicit approval is required by the caller. A full, unchanged
    inventory and a tag quota (or unclassified 429) are both required.
    """
    before=tag_inventory(versions(get,fid),fid)
    print("Direct checkout tag inventory: "+str(len(before)-1)+" custom tags; quota reason: "+reason,flush=True)
    need(reason in ("serverless.functionTags.count","unclassified") and len(before)-1==10,
         "Reviewed tag capacity not established; no tag removed")
    need(all(before.get(k)==v for k,v in AUDITED_DIRECT_PINS.items())
         and not any(k in before for k in (PREVIEW_TAG,RECEIPT_COPY_TAG,DIRECT_TAG)),
         "Audited checkout pins changed; no tag removed")
    retired_id=AUDITED_DIRECT_PINS[SCANNER_TAG]
    need([k for k,v in before.items() if v==retired_id]==[SCANNER_TAG],
         "Retired scanner version has another pin; no tag removed")
    retired=version(get,fid,SCANNER_TAG)
    compatible(retired,base,SCANNER_TAG)
    need(retired["id"]==retired_id and retired.get("tags")==[SCANNER_TAG],
         "Retired scanner version changed; no tag removed")
    verify_consumers()
    raw=get(FUNCTIONS+"/functions/"+fid+"/scalingPolicies?pageSize=100")
    need(isinstance(raw,dict) and set(raw)<={"scalingPolicies","nextPageToken"},"Scaling policy inventory unavailable")
    policies=object_list({"scalingPolicies":raw.get("scalingPolicies",[]),"nextPageToken":raw.get("nextPageToken")},"scalingPolicies")
    need(all(p.get("functionId")==fid and p.get("tag") in before and p["tag"]!=SCANNER_TAG for p in policies),
         "Scanner scaling policy or unexpected policy; no tag removed")
    need(tag_inventory(versions(get,fid),fid)==before,"Version inventory changed; no tag removed")
    verify_consumers()
    print("Removing only reviewed historical scanner tag; checkout and worker unchanged",flush=True)
    wait(get,request(FUNCTIONS+"/versions/"+retired_id+":removeTag",{"tag":SCANNER_TAG},label="Remove only reviewed historical scanner tag"))
    need(tag_inventory(versions(get,fid),fid)=={k:v for k,v in before.items() if k!=SCANNER_TAG},
         "Historical tag removal not confirmed; inspect cloud")
    retained=get(FUNCTIONS+"/versions/"+retired_id)
    need(retained.get("id")==retired_id and retained.get("functionId")==fid and retained.get("status")=="ACTIVE" and not retained.get("tags",[]),
         "Historical scanner version retention not confirmed")
    verify_consumers()
    print("Historical scanner tag removed; immutable version retained; serving, worker and rollback pins unchanged",flush=True)
    return before


def restore_retired_scanner(request,get,fid,before,verify_consumers):
    """Restore the exact historical label only if failed publication made no change."""
    after=tag_inventory(versions(get,fid),fid)
    if after!={k:v for k,v in before.items() if k!=SCANNER_TAG}:
        print("Version inventory changed; historical tag restoration requires inspection",flush=True)
        return
    verify_consumers()
    retired_id=AUDITED_DIRECT_PINS[SCANNER_TAG]
    need(before.get(SCANNER_TAG)==retired_id,"Unexpected restoration pin")
    retained=get(FUNCTIONS+"/versions/"+retired_id)
    need(retained.get("id")==retired_id and retained.get("functionId")==fid and retained.get("status")=="ACTIVE" and not retained.get("tags",[]),
         "Historical scanner version changed; no automatic restoration")
    wait(get,request(FUNCTIONS+"/versions/"+retired_id+":setTag",{"tag":SCANNER_TAG},label="Restore reviewed historical scanner tag"))
    need(tag_inventory(versions(get,fid),fid)==before,"Historical scanner tag restoration not confirmed")
    verify_consumers()
    print("Historical scanner tag restored; live checkout unchanged",flush=True)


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
    if action=="direct_origin":need(g["id"]==DIRECT_PAY_ID,"Technical checkout gateway identity differs")
    before=spec(get,g);serving,caller=operations(before,fid,set(ROUTES))
    need(caller==CALLER_ID and serving in TAGS,"Unexpected serving checkout")
    # Only emit known checkout tag names, never arbitrary cloud metadata.
    print("Reviewed checkout route: "+serving,flush=True)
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
        tag=worker_tag(actual,fid,caller)
        compatible(version(get,fid,tag),base,tag)
        if fresh:
            status=body(invoke(tag,{"action":"reserve-maintenance-status"}),"Existing timer status")
            need(worker_status_ok(status,tag,int(time.time()*1000)),"Existing timer heartbeat not fresh")
        return actual,tag

    def upgrade_worker(new,target):
        current,prior_tag=maintenance()
        if worker_ready_for(target,prior_tag):return
        since=int(time.time()*1000)
        try:
            move_worker(request,get,current,fid,caller,target)
            deadline=time.monotonic()+440
            while True:
                actual,tag=maintenance(fresh=False)
                need(tag==target and version(get,fid,tag)["id"]==new["id"],"New worker identity changed")
                status=body(invoke(tag,{"action":"reserve-maintenance-status"}),"Receipt worker heartbeat")
                if worker_status_ok(status,tag,int(time.time()*1000),since):
                    print("Receipt-capable worker heartbeat verified; original routing identity preserved",flush=True)
                    return
                need(time.monotonic()<deadline,"Receipt worker heartbeat not confirmed")
                time.sleep(8)
        except (Exception,SystemExit):
            actual=get(TRIGGERS+"/"+TRIGGER_ID)
            # No new checkout has been switched yet. If exact new timer is
            # observed, restore the former worker; never move unexpected state.
            if timer_matches(actual,timer_rule(fid,target,caller)) and spec(get,g)==before and worker_ready_for(serving,prior_tag):
                move_worker(request,get,actual,fid,caller,prior_tag)
                print("Restored prior maintenance worker; checkout unchanged",flush=True)
            raise SystemExit("Receipt worker upgrade failed; no checkout switch") from None

    def pending():
        p=provider_pending(provider,creds(base))
        need(all(v["complete"] and v["reserveCount"]==0 for v in p.values()),"Open reserve payments or incomplete list; no checkout switch")

    def verify_public(tag):
        direct=action=="direct_origin"
        host=DIRECT_PAY_HOST if direct else PAY_HOST
        if direct:
            direct_catalog_smoke(public,storage)
        else:
            smoke(public,storage)
        for q,preview in [("",False),("?scanner=1",True)]:
            code,headers,raw=public("https://"+host+"/"+q)
            need(code==200,"Public scanner form unavailable")
            print("Public scanner page check: "+("preview" if preview else "checkout"),flush=True)
            page_check(raw.decode("utf-8","replace"),tag,preview)
            if tag==DIRECT_TAG and direct and not preview:check_direct_session(raw.decode("utf-8","replace"))
            print("Public scanner header check: "+("preview" if preview else "checkout"),flush=True)
            browser_headers(headers,tag)
        if tag!=REPAIR_TAG:
            for name in ({**ASSETS,"qr-scanner-v2":"reserve-qr-scanner.cjs"} if tag in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS) else ASSETS):
                print("Public scanner asset check: "+name,flush=True)
                code,headers,raw=public("https://"+host+"/?hm_asset="+name)
                need(code==200 and "javascript" in next((v for k,v in headers.items() if k.lower()=="content-type"),"") and 1000<len(raw)<400000,"Public scanner asset unavailable")

    if action in ("rollback","rollback_compact","rollback_receipt","rollback_phone","rollback_copy"):
        # Rollback must not depend on the broken scanner, provider-list or
        # fresh heartbeat. Credentials and form protocol are identical.
        # Restore only the known old gateway spec; never revert to a broken
        # scanner because the post-rollback read-only checks fail.
        _,worker=maintenance(fresh=False)
        need(worker_ready_for(serving,worker),"Private-contact worker must remain active for pending tasks")
        prior=version(get,fid,target);compatible(prior,base,target)
        if serving!=target:
            need(spec(get,g)==before and version(get,fid,target)["id"]==prior["id"],"Rollback version or gateway changed")
            gateway_update(request,get,g,before,tagged(before,target))
        verify_public(target)
        maintenance()
        print("Old checkout restored and verified; timer unchanged",flush=True)
        return

    _,active_worker=maintenance()
    need(worker_ready_for(serving,active_worker),"Checkout without compatible private-contact worker")
    print("Verified maintenance worker: "+active_worker,flush=True)
    catalog=catalog_state(storage,dt.datetime.now(dt.timezone.utc))
    need(catalog.get("bucket")=="private" and catalog.get("object")=="fresh" and catalog.get("ageHours",999)<=12,"Fresh private catalog not confirmed")
    verify_public(serving)
    if target==serving:
        print("Requested checkout mode already verified; maintenance unchanged",flush=True)
        return
    if action not in ("browser_fix","contact_phone","receipt_copy","direct_origin"):pending()
    source=digest(bundle)
    if action=="enable":
        need(previous["environment"].get("RESERVE_RUNTIME_DIGEST")==source,"Preview source differs; re-test exact bundle before enabling")
    env=release_env(base,target,source)
    if action=="browser_fix":
        # Header-only fix: keep all old signed attempts, fiscal fields, pending
        # payments and receipt tasks valid. No provider creation/list gate.
        need(active_worker in (MANUAL_TAG,CONTACT_TAG) and {k:v for k,v in env.items() if k!="RESERVE_RUNTIME_DIGEST"}=={k:v for k,v in previous["environment"].items() if k!="RESERVE_RUNTIME_DIGEST"},"Browser fix changed payment protocol")
    if action=="contact_phone":
        need({k:v for k,v in env.items() if k not in ("RESERVE_RUNTIME_DIGEST","RESERVE_CONTACT_PHONE_REQUIRED")}=={k:v for k,v in previous["environment"].items() if k not in ("RESERVE_RUNTIME_DIGEST","RESERVE_CONTACT_PHONE_REQUIRED")},"Support phone changed existing payment settings")
    if action in ("receipt_copy","direct_origin"):
        # Exact existing payment configuration and compatible worker.
        # Cosmetic checkout release: exact existing payment configuration,
        # the same contact-capable worker, and no new trigger or routing change.
        need(active_worker==CONTACT_TAG and {k:v for k,v in env.items() if k!="RESERVE_RUNTIME_DIGEST"}=={k:v for k,v in previous["environment"].items() if k!="RESERVE_RUNTIME_DIGEST"},"Receipt copy changed payment protocol")
    existing=owner(versions(get,fid),target)
    if existing:
        new=version(get,fid,target);need(new["id"]==existing,"Existing scanner tag changed")
    else:
        need(spec(get,g)==before and private_access(get,fid),"Gateway or access changed before publication")
        definition={"functionId":fid,"runtime":"nodejs22","entrypoint":"index.handler","description":"Integrated live reserve "+target,"resources":{"memory":"268435456"},"executionTimeout":"90s","serviceAccountId":RUNTIME,"content":base64.b64encode(bundle.read_bytes()).decode(),"environment":env,"logOptions":{"disabled":True},"tag":[target]}
        def create():
            return wait(get,request(FUNCTIONS+"/versions",definition,label="Create one immutable scanner checkout version"))
        try:
            result=create()
        except VersionCreateThrottled as exc:
            preview_recovery=action=="contact_phone" and serving==BROWSER_TAG and active_worker==MANUAL_TAG
            direct_recovery=direct_retirement_allowed(action,serving,active_worker,settings)
            print("Scanner version creation throttled: "+exc.reason,flush=True)
            need(preview_recovery or direct_recovery,"No approved retired tag recovery for this release")
            def verify_consumers():
                current=checkout_gateway(cloud_list(get,GATEWAYS,"apiGateways"))
                need(current and current["id"]==g["id"] and spec(get,current)==before and private_access(get,fid),"Live gateway or access changed; no tag removed")
                for other in cloud_list(get,GATEWAYS,"apiGateways"):
                    if other["id"]!=g["id"]:need(fid not in json.dumps(spec(get,other)),"Another gateway references checkout; no tag removed")
                _,worker=maintenance()
                need(worker==active_worker and version(get,fid,serving)["id"]==previous["id"] and version(get,fid,REPAIR_TAG)["id"]==old["id"],"Live or rollback identity changed; no tag removed")
            retire=free_retired_scanner if direct_recovery else free_retired_preview
            restore=restore_retired_scanner if direct_recovery else restore_retired_preview
            retired=retire(request,get,fid,base,exc.reason,verify_consumers)
            try:
                result=create()
            except (Exception,SystemExit):
                restore(request,get,fid,retired,verify_consumers)
                raise
        new=version(get,fid,target);need(new["id"]==result.get("id"),"Scanner version identity not confirmed")
    compatible(new,base,target)
    need(new["environment"]==env and private_access(get,fid),"Scanner source or access differs")
    ready=body(invoke(target,{"action":"reserve-live-readiness"}),"New checkout read-only readiness")
    need(ready.get("release")==REPAIR_TAG and all(ready.get(k) is True for k in ("catalog","ydb","maxIdentity","providerRead")),"Scanner dependencies not ready")
    if target in MANUAL_CHECKOUT_TAGS:need(ready.get("receiptWorker")==RECEIPT_WORKER,"Receipt worker source not verified")
    if target in CONTACT_CHECKOUT_TAGS:need(ready.get("contactWorker")==CONTACT_WORKER,"Support worker source not verified")
    for q,preview in [({},False),({"scanner":"1"},True)]:
        page=invoke(target,{"httpMethod":"GET","path":"/","queryStringParameters":q})
        need(page.get("statusCode")==200,"Private scanner form unavailable")
        page_check(page.get("body"),target,preview)
        browser_headers(page.get("headers"),target)
    if target==DIRECT_TAG:
        direct_page=invoke(target,{"httpMethod":"GET","path":"/","headers":{"Host":DIRECT_PAY_HOST}})
        need(direct_page.get("statusCode")==200,"Private direct form unavailable")
        check_direct_session(direct_page.get("body",""))
    with zipfile.ZipFile(bundle) as z:
        for name,filename in ({**ASSETS,"qr-scanner-v2":"reserve-qr-scanner.cjs"} if target in (COMPACT_TAG,*MANUAL_CHECKOUT_TAGS) else ASSETS).items():
            asset=invoke(target,{"httpMethod":"GET","path":"/","queryStringParameters":{"hm_asset":name}})
            need(asset.get("statusCode")==200 and isinstance(asset.get("body"),str) and asset["body"].encode()==z.read(filename),"Private scanner asset differs from bundle")

    if target in (MANUAL_TAG,CONTACT_TAG):upgrade_worker(new,target)
    _,current_worker=maintenance()
    need(worker_ready_for(target,current_worker),"Private-contact worker changed during checkout release")
    if action in ("receipt_copy","direct_origin"):need(current_worker==active_worker==CONTACT_TAG,"Checkout release must keep maintenance timer pinned")
    if action not in ("browser_fix","contact_phone","receipt_copy","direct_origin"):pending()
    need(spec(get,g)==before and version(get,fid,serving)["id"]==previous["id"] and version(get,fid,target)["id"]==new["id"],"Pinned releases or gateway changed")
    after=tagged(before,target)
    def check_pin(expected,tag,version_id):
        need(spec(get,g)==expected and version(get,fid,tag)["id"]==version_id,
             "Gateway or pinned version changed during public verification")
    try:
        gateway_update(request,get,g,before,after)
        print("Exact gateway update confirmed; verifying public propagation",flush=True)
        verify_pinned_public(verify_public,lambda:check_pin(after,target,new["id"]),target)
        print("Public verification complete; checking private maintenance worker",flush=True)
        maintenance()
    except (Exception,SystemExit):
        observed=spec(get,g)
        if observed==after:
            # The old handler can verify the existing signed cookie/attempt on
            # GET /return, but cannot retry direct POST. Preserve the journal
            # and warn rather than repeat a payment after rollback.
            gateway_update(request,get,g,after,before)
            verify_pinned_public(verify_public,lambda:check_pin(before,serving,previous["id"]),serving)
            maintenance()
            print("Restored prior pinned checkout; timer untouched",flush=True)
        raise SystemExit("Scanner checkout switch not confirmed; inspect gateway before retry") from None
    print("Scanner checkout mode verified: "+action+"; receipt worker checked, payment credentials and DNS unchanged",flush=True)
