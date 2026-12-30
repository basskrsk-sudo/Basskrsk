import datetime as dt
import json
import unittest
from urllib.parse import parse_qs,urlsplit
from reserve_rollout_preflight import *

FID="a"*20
CALLER="b"*20
V="c"*20


class Tests(unittest.TestCase):
    def test_exact_routes_and_mixed_versions(self):
        def make():
            return {"paths":{p:{m:{"x-yc-apigateway-integration":{"type":"cloud_functions","function_id":FID,"service_account_id":CALLER}}} for p,m in ROUTES.items()}}
        s=make()
        info,tag=route_info(s,FID)
        self.assertEqual(tag,"$latest")
        self.assertTrue(info["singleInvoker"])
        s["paths"]["/pay"]["post"]["x-yc-apigateway-integration"]["tag"]="other"
        self.assertIsNone(route_info(s,FID)[1])
        s=make()
        s["paths"]["/pay"]["post"]["x-yc-apigateway-integration"]["tag"]="$"+"{stage}"
        self.assertEqual(route_info(s,FID)[0]["matched"],5)
        s=make()
        s["paths"]["/pay"]["post"]["x-yc-apigateway-integration"]["function_id"]="d"*20
        self.assertIsNone(route_info(s,FID)[1])

    def test_five_checkout_routes_resolve_without_claiming_callback_ready(self):
        s={"paths":{p:{m:{"x-yc-apigateway-integration":{"type":"cloud_functions","function_id":FID,"service_account_id":CALLER}}} for p,m in ROUTES.items() if p!="/payment-notify"}}
        info,tag=route_info(s,FID)
        self.assertEqual(tag,"$latest")
        self.assertTrue(info["coreVersionVerified"])
        self.assertFalse(info["singleVersion"])
        self.assertFalse(info["singleInvoker"])
        self.assertEqual(info["routes"]["/payment-notify"],"missing_path")
        s["paths"]["/pay"]["post"]["x-yc-apigateway-integration"]["service_account_id"]="c"*20
        self.assertIsNone(route_info(s,FID)[1])

    def test_reviewed_checkout_tag_does_not_log_unrecognized_cloud_data(self):
        from reserve_scanner_release import TAGS
        for tag in TAGS:
            self.assertEqual(reviewed_checkout_tag(tag),tag)
        for tag in ("$latest","unexpected-custom-value",None):
            self.assertEqual(reviewed_checkout_tag(tag),"unrecognized")

    def test_flags_and_rollback(self):
        env={"YOOKASSA_SHOP_ID":SHOP,"YOOKASSA_SECRET_KEY":"live_secret_test",
             "EMERGENCY_SIGNING_KEY":"a"*64,"EMERGENCY_BASE_URL":"https://"+PAY_HOST,
             "EMERGENCY_EXPECT_TEST":"0","EMERGENCY_ENABLED":"1","EMERGENCY_MAX_CHAT_ID":"-701",
             "EMERGENCY_MAX_BOT_TOKEN":"max-token","EMERGENCY_MAX_PRIVATE_USER_ID":"702","EMERGENCY_MAX_PRIVATE_BOT_ID":"703"}
        v={"id":V,"environment":env,"runtime":"nodejs22","entrypoint":"index.handler"}
        settings={"RESERVE_MAX_BOT_TOKEN":"max-token","RESERVE_CLUB_BINDING":json.dumps({"reviewer":{"chatId":"-701","userId":"702","botId":"703"}})}
        r=configuration(v,settings)
        self.assertTrue(r["privateMaxMatchesBinding"])
        self.assertTrue(r["approvedShopConfigured"])
        self.assertNotIn("live_secret_test",json.dumps(r))
        self.assertFalse(r["outboxEnabled"])
        self.assertTrue(rollback_state(v,v)["sameSigningKey"])
        b={**v,"environment":{**env,"EMERGENCY_SIGNING_KEY":"b"*64}}
        self.assertFalse(rollback_state(v,b)["sameSigningKey"])

    def test_pending_filters_and_completeness(self):
        calls=[]
        def get(path,shop,secret):
            status=parse_qs(urlsplit(path).query)["status"][0]
            calls.append(status)
            n=len(calls)
            return 200,{},json.dumps({"type":"list","items":[{"id":"id"+str(n),"status":status,"test":False,"metadata":{"source":SOURCE if n==1 else "other","customer":"private"}}],**({"next_cursor":"cursor"+str(n)} if status=="pending" else {})}).encode()
        r=provider_pending(get,(SHOP,"live_secret"))
        self.assertEqual(r["pending"],{"reserveCount":1,"complete":False})
        self.assertEqual(r["waiting_for_capture"],{"reserveCount":0,"complete":True})
        self.assertNotIn("private",json.dumps(r))
        self.assertEqual(len(calls),3)
        with self.assertRaises(Incomplete):
            provider_pending(lambda *a:(200,{},b'{"items":[]}'),(SHOP,"live_secret"))

    def test_catalog_missing_public_stale_and_fresh(self):
        now=dt.datetime(2026,12,10,tzinfo=dt.timezone.utc)
        bucket={"name":BUCKET,"folderId":FOLDER,"anonymousAccessFlags":{"read":False,"list":False,"configRead":False}}
        def run(age,flags=None):
            def get(url):
                return 200,{},json.dumps(({**bucket,"anonymousAccessFlags":flags} if flags is not None else bucket) if url==META else {"createdAt":(now-dt.timedelta(days=age)).isoformat(),"points":[{}],"variants":[{}]}).encode()
            return catalog_state(get,now)
        self.assertEqual(run(1)["object"],"fresh")
        self.assertEqual(run(15)["object"],"expired")
        self.assertEqual(run(1,{"read":True})["bucket"],"review_required")
        self.assertEqual(catalog_state(lambda url:(404,{},b""),now)["bucket"],"not_found_or_not_visible")

    def test_domain_and_public_smoke(self):
        g={"id":"d"*20,"folderId":FOLDER,"attachedDomains":[{"enabled":True,"domain":PAY_HOST}]}
        self.assertEqual(checkout_gateway([g]),g)
        self.assertIsNone(checkout_gateway([{**g,"attachedDomains":[{"enabled":False,"domain":PAY_HOST}]}]))
        def get(url):
            p=urlsplit(url)
            if p.hostname==PAY_HOST:
                return 200,{},'Резервная оплата <form action="/pay"><input name="point"></form>'.encode()
            dest="/p/test-point/test-product" if p.query else p.path
            return 302,{"Location":"https://"+PAY_HOST+dest,"Cache-Control":"no-store"},b""
        self.assertTrue(public_state(get)["formAvailable"])
        self.assertTrue(all(public_state(get)["qrRedirects"].values()))
        self.assertFalse(public_state(get)["paymentCreationTested"])

    def test_provider_not_called_without_verified_identity(self):
        def fail(*a):
            raise Incomplete()
        def unexpected(*a):
            self.fail("provider must not be accessed")
        result=audit(fail,unexpected,fail,fail,{})
        self.assertFalse(result["complete"])
        self.assertTrue(result["readOnly"])
        self.assertEqual(result["checks"]["liveCheckout"]["status"],"not_found_or_unavailable")

    def test_empty_bindings_and_invalid_results(self):
        self.assertTrue(scope_private({}))
        self.assertTrue(scope_private({"accessBindings":[]}))
        self.assertFalse(scope_private({"accessBindings":[{"roleId":"viewer","subject":{"id":"allUsers","type":"system"}}]}))
        for bad in ({"nextPageToken":"next"},{"error":"forbidden"},{"accessBindings":None},{"accessBindings":[{}]}):
            with self.assertRaises(Incomplete):
                scope_private(bad)

    def test_access_report_keeps_scope_diagnostics(self):
        def get(url):
            if url==RM+"/folders/"+FOLDER:return {"id":FOLDER,"cloudId":"b"*20}
            if url==RM+"/clouds/"+"b"*20:return {"id":"b"*20,"organizationId":"c"*20}
            if url.startswith(FUNCTIONS):return {}
            if url.startswith(ORG):raise SystemExit("Read-only cloud inspection: HTTP 403")
            return {"accessBindings":[]}
        result=access_report(get,FID)
        self.assertFalse(result["private"])
        self.assertEqual(result["scopes"]["function"],"private")
        self.assertEqual(result["scopes"]["organization"],"http_403")

    def test_http_rejects_unapproved_hosts(self):
        for url in ("http://"+PAY_HOST,"https://unapproved.example/","https://api.yookassa.ru/v3/refunds"):
            with self.assertRaises(Incomplete):
                http(url,SHOP,"live_secret")


if __name__=="__main__":
    unittest.main()
