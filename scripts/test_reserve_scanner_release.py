import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from reserve_scanner_release import *

class Tests(unittest.TestCase):
    def test_public_propagation_retries_only_read_checks(self):
        calls=[]
        def check_pin():calls.append("pin")
        def verify(tag):
            calls.append(tag)
            if calls.count(tag)<3:raise SystemExit("Old form")
        verify_pinned_public(verify,check_pin,CONTACT_TAG,pause=lambda seconds:calls.append(seconds))
        self.assertEqual(calls,["pin",CONTACT_TAG,"pin",8,"pin",CONTACT_TAG,"pin",8,"pin",CONTACT_TAG,"pin"])

    def test_public_propagation_persistent_mismatch_fails_closed(self):
        calls=[]
        def verify(tag):
            calls.append(tag)
            raise SystemExit("Form mismatch")
        with self.assertRaisesRegex(SystemExit,"Form mismatch"):
            verify_pinned_public(verify,lambda:None,CONTACT_TAG,pause=lambda seconds:calls.append(seconds))
        self.assertEqual(calls,[CONTACT_TAG,8,CONTACT_TAG,8,CONTACT_TAG,8,CONTACT_TAG])

    def test_public_propagation_stops_on_concurrent_pin_change(self):
        calls=[]
        def check_pin():
            calls.append("pin")
            if len(calls)>1:raise SystemExit("Pin changed")
        def verify(tag):
            calls.append(tag)
            raise SystemExit("Old form")
        with self.assertRaisesRegex(SystemExit,"Pin changed"):
            verify_pinned_public(verify,check_pin,CONTACT_TAG,pause=lambda seconds:calls.append(seconds))
        self.assertEqual(calls,["pin",CONTACT_TAG,"pin"])

    def test_public_propagation_rechecks_pin_after_success(self):
        calls=[]
        def check_pin():
            calls.append("pin")
            if len(calls)>1:raise SystemExit("Pin changed")
        with self.assertRaisesRegex(SystemExit,"Pin changed"):
            verify_pinned_public(lambda tag:calls.append(tag),check_pin,CONTACT_TAG,pause=lambda seconds:calls.append(seconds))
        self.assertEqual(calls,["pin",CONTACT_TAG,"pin"])

    def test_destinations(self):
        self.assertEqual(destination("preview",REPAIR_TAG),PREVIEW_TAG)
        self.assertEqual(destination("enable",PREVIEW_TAG),SCANNER_TAG)
        self.assertEqual(destination("rollback",SCANNER_TAG),REPAIR_TAG)
        for action,tag in [("enable",REPAIR_TAG),("preview",SCANNER_TAG),("preview","$latest"),("other",REPAIR_TAG)]:
            with self.assertRaises(SystemExit):destination(action,tag)

    def test_env_keeps_timer_and_fiscal_settings(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        for tag in (PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG):
            env=release_env(base,tag,"a"*64)
            self.assertEqual(env["RESERVE_MAINTENANCE_RELEASE"],REPAIR_TAG)
            self.assertEqual(env["EMERGENCY_SIGNING_KEY"],"fixture")
            self.assertNotIn("RESERVE_RECEIPT_PHONE_ENABLED",env)
            self.assertNotIn("RESERVE_RECEIPT_CLEANUP_ENABLED",env)
            v={"environment":env,"description":"Integrated live reserve "+tag,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME}
            compatible(v,base,tag)
            with self.assertRaises(SystemExit):compatible({**v,"environment":{**env,"RESERVE_RECEIPT_PHONE_ENABLED":"1"}},base,tag)

    def test_preview_has_no_payment_token_or_email(self):
        common='Резервная оплата <form action="/pay"><select name="point"></select>'
        plain=common+'<input name="a" value="signed"><input name="email" type="email" required>'
        preview=common+'<input name="a" value="scanner-preview"><p>Проверка сканера — оплата недоступна</p><button id="reserve-qr-open"></button><button type="button" disabled>Тестирование без оплаты</button>'
        page_check(plain,REPAIR_TAG);page_check(plain,PREVIEW_TAG)
        page_check(preview,PREVIEW_TAG,True)
        page_check(plain+'<button id="reserve-qr-open"></button>',SCANNER_TAG)
        for html,tag,flag in [(preview,SCANNER_TAG,False),(plain,PREVIEW_TAG,True),(preview+'<input name="email">',PREVIEW_TAG,True),(plain+'<button id="reserve-qr-open"></button>',PREVIEW_TAG,False)]:
            with self.assertRaises(SystemExit):page_check(html,tag,flag)

    def test_source_bundle_is_exact_and_digest_independent_of_zip_order(self):
        with tempfile.TemporaryDirectory() as d:
            paths=[Path(d)/"one.zip",Path(d)/"two.zip"]
            for path,files in zip(paths,[sorted(FILES),sorted(FILES,reverse=True)]):
                with zipfile.ZipFile(path,"w") as z:
                    for name in files:z.writestr(name,name)
            self.assertEqual(digest(paths[0]),digest(paths[1]))
            with zipfile.ZipFile(paths[1],"a") as z:z.writestr("unexpected","fixture")
            with self.assertRaises(SystemExit):digest(paths[1])

    def test_compact_release_preserves_previous_scanner(self):
        self.assertEqual(destination("compact",SCANNER_TAG),COMPACT_TAG)
        self.assertEqual(destination("compact",COMPACT_TAG),COMPACT_TAG)
        self.assertEqual(destination("rollback_compact",COMPACT_TAG),SCANNER_TAG)
        with self.assertRaises(SystemExit):destination("compact",REPAIR_TAG)

    def test_compact_checkout_keeps_fiscal_contact_and_optional_receipt_preview_is_nonpayable(self):
        common='Резервная оплата <form action="/pay"><select name="point"></select><button id="reserve-qr-open"></button><button id="reserve-cart-add"></button><fieldset data-reserve-cart-row="0"></fieldset><script src="/?hm_asset=qr-scanner-v2"></script>'
        normal=common+'<input name="a" value="signed"><input name="email" required>'
        page_check(normal,COMPACT_TAG)
        demo=common+'<input name="a" value="scanner-preview"><input name="send_receipt_email" type="checkbox"><button type="button" disabled>Тестирование без оплаты</button>'
        page_check(demo,COMPACT_TAG,True)
        with self.assertRaises(SystemExit):page_check(demo,COMPACT_TAG)
        with self.assertRaises(SystemExit):page_check(normal,COMPACT_TAG,True)
        with self.assertRaises(SystemExit):page_check(demo+'<input name="email">',COMPACT_TAG,True)

    def test_manual_release_and_rollback_preserve_payment_and_router_identity(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        env=release_env(base,MANUAL_TAG,"a"*64)
        self.assertEqual(env["RESERVE_RECEIPT_ARCHIVE_EMAIL"],"XBOCTMAPKET@yandex.ru")
        self.assertEqual(env["RESERVE_RECEIPT_MANUAL_ENABLED"],"1")
        self.assertEqual(env["RESERVE_MAINTENANCE_RELEASE"],REPAIR_TAG)
        self.assertNotIn("RESERVE_RECEIPT_PHONE_ENABLED",env)
        self.assertEqual(destination("manual_receipt",COMPACT_TAG),MANUAL_TAG)
        self.assertEqual(destination("rollback_receipt",MANUAL_TAG),COMPACT_TAG)
        with self.assertRaises(SystemExit):destination("manual_receipt",REPAIR_TAG)
        v={"environment":env,"description":"Integrated live reserve "+MANUAL_TAG,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME}
        compatible(v,base,MANUAL_TAG)
        with self.assertRaises(SystemExit):compatible({**v,"environment":{**env,"RESERVE_RECEIPT_ARCHIVE_EMAIL":"wrong@example.com"}},base,MANUAL_TAG)

    def test_manual_form_accepts_optional_email_but_not_required_or_phone(self):
        common='Резервная оплата <form action="/pay"><select name="point"></select><button id="reserve-qr-open"></button><button id="reserve-cart-add"></button><fieldset data-reserve-cart-row="0"></fieldset><script src="/?hm_asset=qr-scanner-v2"></script>'
        normal=common+'<input name="a" value="signed"><input name="receipt_mode" value="manual-v1"><input name="send_receipt_email" type="checkbox"><input name="email">'
        page_check(normal,MANUAL_TAG)
        with self.assertRaises(SystemExit):page_check(normal.replace('name="email"','name="email" required'),MANUAL_TAG)
        with self.assertRaises(SystemExit):page_check(normal+'<input name="phone">',MANUAL_TAG)

    def test_worker_must_write_new_fresh_heartbeat_before_cutover(self):
        at=1234567
        status={"release":REPAIR_TAG,"heartbeat":{"at":at,"release":REPAIR_TAG,"triggerId":TRIGGER_ID,"stage":"done","ok":True,"complete":True},
                "trace":{"at":at,"release":REPAIR_TAG,"stage":"done","shape":{k:True for k in ("object","hasMessages","bounded","type","folder","trigger","payload","fresh","noOperatorAction")}}}
        self.assertTrue(worker_status_ok(status,REPAIR_TAG,at))
        self.assertFalse(worker_status_ok(status,MANUAL_TAG,at))
        status["heartbeat"]["receiptWorker"]=RECEIPT_WORKER
        self.assertTrue(worker_status_ok(status,MANUAL_TAG,at,since=at))
        self.assertFalse(worker_status_ok(status,MANUAL_TAG,at,since=at+1))

    def test_worker_retarget_changes_only_the_existing_rule(self):
        fid="a"*20
        old={"id":TRIGGER_ID,"status":"ACTIVE","rule":timer_rule(fid,REPAIR_TAG,CALLER_ID)}
        new={**old,"rule":timer_rule(fid,MANUAL_TAG,CALLER_ID)}
        calls=[]
        def get(url):return old if not calls else new
        def request(url,data,label,method):
            calls.append((url,data,label,method))
            return {"done":True,"response":{}}
        with patch("reserve_scanner_release.timer_matches",side_effect=lambda t,rule:t["rule"]==rule):
            self.assertEqual(move_worker(request,get,old,fid,CALLER_ID,MANUAL_TAG),new)
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0][1],{"updateMask":"rule","rule":new["rule"]})
        self.assertEqual(calls[0][3],"PATCH")

    def test_browser_fix_preserves_worker_and_fiscal_settings(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        old=release_env(base,MANUAL_TAG,"a"*64)
        new=release_env(base,BROWSER_TAG,"c"*64)
        self.assertEqual({k:v for k,v in old.items() if k!="RESERVE_RUNTIME_DIGEST"},{k:v for k,v in new.items() if k!="RESERVE_RUNTIME_DIGEST"})
        self.assertEqual(destination("browser_fix",MANUAL_TAG),BROWSER_TAG)
        self.assertEqual(destination("browser_fix",BROWSER_TAG),BROWSER_TAG)
        self.assertEqual(destination("rollback_receipt",BROWSER_TAG),COMPACT_TAG)
        with self.assertRaises(SystemExit):destination("browser_fix",COMPACT_TAG)
        browser_headers({"Referrer-Policy":"strict-origin"},BROWSER_TAG)
        browser_headers({"referrer-policy":"strict-origin"},BROWSER_TAG)
        browser_headers({"Referrer-Policy":"no-referrer"},MANUAL_TAG)
        for headers in ({},{"Referrer-Policy":"no-referrer"},None):
            with self.assertRaises(SystemExit):browser_headers(headers,BROWSER_TAG)

    def test_support_phone_release_keeps_browser_and_fiscal_settings(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        old=release_env(base,BROWSER_TAG,"a"*64)
        new=release_env(base,CONTACT_TAG,"c"*64)
        self.assertEqual(new["RESERVE_CONTACT_PHONE_REQUIRED"],"1")
        self.assertEqual({k:v for k,v in old.items() if k!="RESERVE_RUNTIME_DIGEST"},{k:v for k,v in new.items() if k not in ("RESERVE_RUNTIME_DIGEST","RESERVE_CONTACT_PHONE_REQUIRED")})
        self.assertEqual(destination("contact_phone",BROWSER_TAG),CONTACT_TAG)
        self.assertEqual(destination("rollback_phone",CONTACT_TAG),BROWSER_TAG)
        self.assertTrue(worker_ready_for(BROWSER_TAG,CONTACT_TAG))
        self.assertFalse(worker_ready_for(CONTACT_TAG,MANUAL_TAG))
        self.assertTrue(worker_ready_for(CONTACT_TAG,CONTACT_TAG))
        at=1234567
        status={"release":REPAIR_TAG,"heartbeat":{"at":at,"release":REPAIR_TAG,"triggerId":TRIGGER_ID,"stage":"done","ok":True,"complete":True,"receiptWorker":RECEIPT_WORKER},
                "trace":{"at":at,"release":REPAIR_TAG,"stage":"done","shape":{k:True for k in ("object","hasMessages","bounded","type","folder","trigger","payload","fresh","noOperatorAction")}}}
        self.assertFalse(worker_status_ok(status,CONTACT_TAG,at))
        status["heartbeat"]["contactWorker"]=CONTACT_WORKER
        self.assertTrue(worker_status_ok(status,CONTACT_TAG,at,since=at))
        self.assertFalse(worker_status_ok(status,CONTACT_TAG,at,since=at+1))
        common='Резервная оплата <form action="/pay"><select name="point"></select><button id="reserve-qr-open"></button><button id="reserve-cart-add"></button><fieldset data-reserve-cart-row="0"></fieldset><script src="/?hm_asset=qr-scanner-v2"></script><input name="a" value="signed">'
        phone='<input name="contact_phone" type="tel" required>'
        submit='<button>Перейти к оплате через ЮKassa</button>'
        receipt='<fieldset><legend>Кассовый чек</legend><input name="receipt_mode" value="manual-v1"><input name="send_receipt_email" type="checkbox"><input name="email"></fieldset>'
        with self.assertRaises(SystemExit):page_check(common+submit+receipt+'</form>',CONTACT_TAG)
        with self.assertRaises(SystemExit):page_check(common+phone+receipt+submit+'</form>',CONTACT_TAG)
        with self.assertRaises(SystemExit):page_check(common+phone+submit+'</form>'+receipt,CONTACT_TAG)
        page_check(common+phone+submit+receipt+'</form>',CONTACT_TAG)
        browser_headers({"Referrer-Policy":"strict-origin"},CONTACT_TAG)



    def test_direct_origin_release_and_session(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        old=release_env(base,RECEIPT_COPY_TAG,"a"*64)
        new=release_env(base,DIRECT_TAG,"c"*64)
        self.assertEqual({k:v for k,v in old.items() if k!="RESERVE_RUNTIME_DIGEST"},{k:v for k,v in new.items() if k!="RESERVE_RUNTIME_DIGEST"})
        contact=release_env(base,CONTACT_TAG,"d"*64)
        self.assertEqual({k:v for k,v in contact.items() if k!="RESERVE_RUNTIME_DIGEST"},
                         {k:v for k,v in new.items() if k!="RESERVE_RUNTIME_DIGEST"})
        self.assertEqual(destination("direct_origin",CONTACT_TAG),DIRECT_TAG)
        self.assertEqual(destination("direct_origin",RECEIPT_COPY_TAG),DIRECT_TAG)
        self.assertEqual(destination("direct_origin",DIRECT_TAG),DIRECT_TAG)
        self.assertTrue(worker_ready_for(DIRECT_TAG,CONTACT_TAG))
        self.assertNotIn(DIRECT_TAG,WORKER_TAGS)
        for tag in (REPAIR_TAG,PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG,MANUAL_TAG,BROWSER_TAG,"unknown"):
            with self.assertRaises(SystemExit):destination("direct_origin",tag)
        for tag in (CONTACT_TAG,RECEIPT_COPY_TAG,DIRECT_TAG):
            self.assertTrue(worker_ready_for(tag,CONTACT_TAG))
            for worker in (REPAIR_TAG,MANUAL_TAG):
                self.assertFalse(worker_ready_for(tag,worker))
        for action in ("receipt_copy","rollback_copy","rollback","browser_fix"):
            with self.assertRaises(SystemExit):destination(action,DIRECT_TAG)
        def page(origin):
            data=base64.urlsafe_b64encode(json.dumps({"kind":"attempt","checkoutOrigin":origin}).encode()).decode().rstrip("=")
            return '<input name="a" value="'+data+"."+"A"*43+'">'
        check_direct_session(page("https://"+DIRECT_PAY_HOST))
        for html in (page("https://"+PAY_HOST),page("https://"+DIRECT_PAY_HOST+".evil.example"),''):
            with self.assertRaises(SystemExit):check_direct_session(html)

    def test_receipt_copy_keeps_support_phone_and_existing_worker(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        old=release_env(base,CONTACT_TAG,"a"*64)
        new=release_env(base,RECEIPT_COPY_TAG,"c"*64)
        self.assertEqual({k:v for k,v in old.items() if k!="RESERVE_RUNTIME_DIGEST"},{k:v for k,v in new.items() if k!="RESERVE_RUNTIME_DIGEST"})
        self.assertEqual(destination("receipt_copy",CONTACT_TAG),RECEIPT_COPY_TAG)
        self.assertEqual(destination("receipt_copy",RECEIPT_COPY_TAG),RECEIPT_COPY_TAG)
        self.assertEqual(destination("rollback_copy",RECEIPT_COPY_TAG),CONTACT_TAG)
        with self.assertRaises(SystemExit):destination("receipt_copy",BROWSER_TAG)
        self.assertTrue(worker_ready_for(RECEIPT_COPY_TAG,CONTACT_TAG))
        self.assertFalse(worker_ready_for(RECEIPT_COPY_TAG,MANUAL_TAG))
        self.assertNotIn(RECEIPT_COPY_TAG,WORKER_TAGS)
        common='Резервная оплата <form action="/pay"><select name="point"></select><button id="reserve-qr-open"></button><button id="reserve-cart-add"></button><fieldset data-reserve-cart-row="0"></fieldset><script src="/?hm_asset=qr-scanner-v2"></script><input name="a" value="signed"><input name="contact_phone" type="tel" required><button>Перейти к оплате через ЮKassa</button>'
        receipt='<fieldset><legend>Кассовый чек</legend><input name="receipt_mode" value="manual-v1"><input name="send_receipt_email" type="checkbox"><label>Отправить чек на почту</label><div class="receipt-email"><input name="email"></div></fieldset></form>'
        page_check(common+receipt,RECEIPT_COPY_TAG)
        browser_headers({"Referrer-Policy":"strict-origin"},RECEIPT_COPY_TAG)
        stale=receipt.replace("</fieldset>","<small>Кассовый чек оформляется независимо от выбора.</small></fieldset>")
        page_check(common+stale,CONTACT_TAG)
        with self.assertRaises(SystemExit):page_check(common+stale,RECEIPT_COPY_TAG)
        with self.assertRaises(SystemExit):page_check(common+receipt.replace('name="email"','name="email" required'),RECEIPT_COPY_TAG)

    def quota_fixture(self):
        fid="a"*20
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        tags=[REPAIR_TAG,PREVIEW_TAG,SCANNER_TAG,COMPACT_TAG,MANUAL_TAG,BROWSER_TAG,"historical-one","historical-two","historical-three","historical-four"]
        rows=[]
        for i,tag in enumerate(tags):
            v={"id":str(i)*20,"functionId":fid,"status":"ACTIVE","tags":[tag],
               "environment":base if tag==REPAIR_TAG else release_env(base,tag,"a"*64) if tag in TAGS else {},
               "description":"Integrated live reserve "+tag,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME}
            if tag==BROWSER_TAG:v["tags"].append("$latest")
            rows.append(v)
        calls=[]
        preview=rows[1]
        def get(url):
            if "/scalingPolicies?" in url:return {"scalingPolicies":[]}
            if url==FUNCTIONS+"/versions/"+preview["id"]:return copy.deepcopy(preview)
            if "/versions?" in url:return {"versions":copy.deepcopy(rows)}
            if "/versions:byTag?" in url and "tag="+PREVIEW_TAG in url:return copy.deepcopy(preview)
            raise AssertionError("Unexpected read")
        def request(url,data,label):
            calls.append((url,data,label))
            self.assertEqual(data,{"tag":PREVIEW_TAG})
            if url.endswith(":removeTag"):preview["tags"].remove(PREVIEW_TAG)
            elif url.endswith(":setTag"):preview["tags"].append(PREVIEW_TAG)
            else:raise AssertionError("Unexpected write")
            return {"done":True,"response":{}}
        return fid,base,rows,calls,get,request
    def test_quota_recovery_removes_one_retired_label_not_a_version(self):
        fid,base,rows,calls,get,request=self.quota_fixture()
        checks=[]
        verify=lambda:checks.append(True)
        before=free_retired_preview(request,get,fid,base,"serverless.functionTags.count",verify)
        self.assertEqual(len(calls),1)
        self.assertEqual(calls[0][0],FUNCTIONS+"/versions/"+rows[1]["id"]+":removeTag")
        self.assertEqual(len(checks),3)
        self.assertEqual(tag_inventory(rows,fid),{k:v for k,v in before.items() if k!=PREVIEW_TAG})
        self.assertEqual(len(rows),10)
        restore_retired_preview(request,get,fid,before,verify)
        self.assertEqual(tag_inventory(rows,fid),before)
        self.assertEqual(calls[-1][0],FUNCTIONS+"/versions/"+rows[1]["id"]+":setTag")
    def test_quota_recovery_rejects_other_quotas_unknown_low_count_and_used_preview(self):
        for reason,mode in [("serverless.concurrentFunctionOperations.count","normal"),("unclassified","low"),("serverless.functionTags.count","shared"),("serverless.functionTags.count","policy"),("serverless.functionTags.count","changed")]:
            fid,base,rows,calls,get,request=self.quota_fixture()
            if mode=="low":rows.pop()
            if mode=="shared":
                rows[5]["tags"].remove("$latest");rows[1]["tags"].append("$latest")
            original=get
            if mode=="policy":
                def get(url):
                    if "/scalingPolicies?" in url:return {"scalingPolicies":[{"functionId":fid,"tag":PREVIEW_TAG}]}
                    return original(url)
            def verify():
                if mode=="changed":raise SystemExit("Gateway changed")
            with self.assertRaises(SystemExit):free_retired_preview(request,get,fid,base,reason,verify)
            self.assertEqual(calls,[])
    def test_unclassified_full_tag_inventory_can_recover_only_preview(self):
        fid,base,rows,calls,get,request=self.quota_fixture()
        free_retired_preview(request,get,fid,base,"unclassified",lambda:None)
        self.assertEqual(len(calls),1)
        self.assertTrue(calls[0][0].endswith(":removeTag"))

    def direct_quota_fixture(self):
        fid="f"*20
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        rows=[]
        for tag,vid in AUDITED_DIRECT_PINS.items():
            existing=next((v for v in rows if v["id"]==vid),None)
            if existing:
                existing["tags"].append(tag)
            else:
                env=base if tag==REPAIR_TAG else release_env(base,tag,"a"*64) if tag in TAGS else {}
                rows.append({"id":vid,"functionId":fid,"status":"ACTIVE","tags":[tag],
                             "environment":env,"description":"Integrated live reserve "+tag,
                             "runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME})
        for i in range(3):
            rows.append({"id":str(i)*20,"functionId":fid,"status":"ACTIVE","tags":["historical-"+str(i)]})
        scanner=next(v for v in rows if SCANNER_TAG in v["tags"])
        calls=[]
        def get(url):
            if "/scalingPolicies?" in url:return {"scalingPolicies":[]}
            if url==FUNCTIONS+"/versions/"+scanner["id"]:return copy.deepcopy(scanner)
            if "/versions?" in url:return {"versions":copy.deepcopy(rows)}
            if "/versions:byTag?" in url and "tag="+SCANNER_TAG in url:return copy.deepcopy(scanner)
            raise AssertionError("Unexpected read")
        def request(url,data,label):
            calls.append((url,data,label))
            self.assertEqual(data,{"tag":SCANNER_TAG})
            self.assertTrue(url.startswith(FUNCTIONS+"/versions/"+scanner["id"]+":"))
            if url.endswith(":removeTag"):scanner["tags"].remove(SCANNER_TAG)
            elif url.endswith(":setTag"):scanner["tags"].append(SCANNER_TAG)
            else:raise AssertionError("Unexpected write")
            return {"done":True,"response":{}}
        return fid,base,rows,scanner,calls,get,request

    def test_direct_retirement_requires_explicit_approval_and_exact_serving_worker(self):
        for action,serving,worker,flag in (
            ("direct_origin",CONTACT_TAG,CONTACT_TAG,"false"),
            ("direct_origin",CONTACT_TAG,MANUAL_TAG,"true"),
            ("direct_origin",RECEIPT_COPY_TAG,CONTACT_TAG,"true"),
            ("receipt_copy",CONTACT_TAG,CONTACT_TAG,"true")):
            self.assertFalse(direct_retirement_allowed(action,serving,worker,{"SCANNER_RETIRE_CONFIRMED":flag}))
        self.assertTrue(direct_retirement_allowed("direct_origin",CONTACT_TAG,CONTACT_TAG,{"SCANNER_RETIRE_CONFIRMED":"true"}))

    def test_direct_retirement_preserves_all_other_pins_and_version_then_restores(self):
        for reason in ("serverless.functionTags.count","unclassified"):
            fid,base,rows,scanner,calls,get,request=self.direct_quota_fixture()
            original=tag_inventory(rows,fid)
            checks=[]
            before=free_retired_scanner(request,get,fid,base,reason,lambda:checks.append(True))
            self.assertEqual(before,original)
            self.assertEqual(scanner["tags"],[])
            self.assertEqual(tag_inventory(rows,fid),{k:v for k,v in original.items() if k!=SCANNER_TAG})
            self.assertEqual(len(calls),1)
            self.assertEqual(len(checks),3)
            restore_retired_scanner(request,get,fid,before,lambda:None)
            self.assertEqual(tag_inventory(rows,fid),original)
            self.assertEqual(len(calls),2)

    def test_direct_retirement_rejects_inventory_changes_other_quota_and_scaling_policy(self):
        for mode in ("other_quota","fewer_tags","different_id","shared","policy","consumer"):
            fid,base,rows,scanner,calls,get,request=self.direct_quota_fixture()
            reason="unclassified"
            if mode=="other_quota":reason="serverless.concurrentFunctionOperations.count"
            if mode=="fewer_tags":rows.pop()
            if mode=="different_id":scanner["id"]="z"*20
            if mode=="shared":
                scanner["tags"].append(rows[-1]["tags"].pop())
            if mode=="policy":
                original=get
                def get(url):
                    if "/scalingPolicies?" in url:return {"scalingPolicies":[{"functionId":fid,"tag":SCANNER_TAG}]}
                    return original(url)
            def guard():
                if mode=="consumer":raise SystemExit("Gateway changed")
            with self.assertRaises(SystemExit):
                free_retired_scanner(request,get,fid,base,reason,guard)
            self.assertEqual(calls,[])

    def test_direct_retirement_does_not_restore_after_candidate_created(self):
        fid,base,rows,scanner,calls,get,request=self.direct_quota_fixture()
        before=free_retired_scanner(request,get,fid,base,"unclassified",lambda:None)
        rows.append({"id":"z"*20,"functionId":fid,"tags":[DIRECT_TAG]})
        restore_retired_scanner(request,get,fid,before,lambda:None)
        self.assertEqual(len(calls),1)
        self.assertEqual(scanner["tags"],[])
