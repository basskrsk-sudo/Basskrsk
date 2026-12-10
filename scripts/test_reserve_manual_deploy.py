import copy
import unittest
from unittest.mock import patch
from reserve_manual_deploy import extend,NEW,OLD,ANY,EXT,TAG,HOOK,QR_HOST,safe_status,same_spec,await_spec,subscription_summary,PRODUCT_PATH,parameter_shape,PREVIOUS_TAG,safe_cloud_inventory,primary_rollback_preflight,verify_drill,smoke,MAIN,PAY

class Tests(unittest.TestCase):
    def test_only_new_paths_added_original_pinned(self):
        fid="a"*20;caller="b"*20
        old={"openapi":"3.0.0","paths":{p:{ANY:{EXT:{"type":"cloud_functions","function_id":fid,"tag":"qr-redirect","service_account_id":caller,"payload_format_version":"1.0"}}} for p in OLD}}
        result=extend(old,fid)
        self.assertEqual(set(result["paths"]),OLD|NEW)
        self.assertEqual({p:result["paths"][p] for p in OLD},old["paths"])
        self.assertEqual(extend(result,fid),result)
        self.assertEqual(set(result["paths"]["/q"]),{"get","head"})
        self.assertEqual(set(result["paths"]["/api/reserve-control/max-webhook"]),{"post"})
        self.assertTrue(all(op[EXT]["tag"]==TAG for p in NEW for op in result["paths"][p].values()))
        old["paths"]["/"][ANY][EXT]["tag"]="$latest"
        with self.assertRaises(SystemExit):extend(old,fid)

    def test_status_rejects_mismatched_target(self):
        s={"mode":"force_reserve","revision":1,"target":"reserve","main":"healthy","mainHealthy":True,"reserveReady":True,"catalog":True,"maintenance":True,"manualOnly":True,"checks":{k:"ok" for k in ("live","health","checkout","reserve")}}
        self.assertEqual(safe_status({"status":s})["mode"],"force_reserve")
        with self.assertRaises(SystemExit):safe_status({"status":{**s,"target":"main"}})


    def fixture(self):
        fid="a"*20;caller="b"*20
        old={"openapi":"3.0.0","paths":{p:{ANY:{EXT:{"type":"cloud_functions","function_id":fid,"tag":"qr-redirect","service_account_id":caller,"payload_format_version":"1.0"}}} for p in OLD}}
        return old,extend(old,fid)

    def test_readback_normalizes_only_documentation_and_v1(self):
        old,wanted=self.fixture()
        actual=copy.deepcopy(wanted)
        for path in NEW:
            for op in actual["paths"][path].values():
                op.pop("responses")
                op[EXT].pop("payload_format_version")
                op["operationId"]="generated"
                if "parameters" in op:
                    op["parameters"].reverse()
                    for param in op["parameters"]:
                        param["description"]="Generated documentation"
        self.assertTrue(same_spec(actual,wanted))
        self.assertNotEqual(actual,wanted)
        for mutation in (
            lambda v:v["paths"]["/q"]["get"][EXT].update(tag="$latest"),
            lambda v:v["paths"]["/q"]["get"].update(security=[]),
            lambda v:v["paths"]["/q"].pop("head"),
            lambda v:v["paths"].update({"/unexpected":{}}),
            lambda v:v["paths"]["/q/p/{point}/{product}"]["get"]["parameters"][0].update(required=False),
            lambda v:v["paths"]["/q"]["get"].update(responses={"200":{"description":"OK","headers":{"X-Test":{}}}}),
            lambda v:v["paths"]["/q"]["get"][EXT].update(payload_format_version="2.0"),
            lambda v:v["paths"]["/"][ANY][EXT].update(tag="$latest"),
            lambda v:v.update(security=[{"unexpected":[]}]),
        ):
            changed=copy.deepcopy(actual)
            mutation(changed)
            self.assertFalse(same_spec(changed,wanted))

    def test_readback_retries_stale_spec_and_fails_closed(self):
        old,wanted=self.fixture()
        with patch("reserve_manual_deploy.spec",side_effect=[old,old,wanted]) as read:
            self.assertEqual(await_spec(None,None,wanted,attempts=3,sleep=lambda _:None),wanted)
            self.assertEqual(read.call_count,3)
        with patch("reserve_manual_deploy.spec",return_value=old):
            with self.assertRaises(SystemExit):
                await_spec(None,None,wanted,attempts=2,sleep=lambda _:None)

    def test_subscription_inventory_no_urls_or_secrets_in_result(self):
        result=subscription_summary({"subscriptions":[
            {"url":"https://existing.example/private","update_types":None},
            {"url":"https://"+QR_HOST+HOOK,"update_types":["message_created","message_callback"]}]})
        self.assertEqual(result,{"count":2,"manualPresent":True,"messageCreated":True,"messageCallback":True,"changed":False})
        self.assertFalse(subscription_summary({"subscriptions":[]})["manualPresent"])
        with self.assertRaises(SystemExit):
            subscription_summary({"subscriptions":[{"url":"bad","update_types":"bad"}]})


    def test_product_parameter_defaults_only(self):
        old,wanted=self.fixture()
        actual=copy.deepcopy(wanted)
        for op in actual["paths"][PRODUCT_PATH].values():
            for v in op["parameters"]:
                v.update(style="simple",explode=False,deprecated=False,allowReserved=False,allowEmptyValue=False)
                v["schema"].update(format="",nullable=False,readOnly=False,writeOnly=False,deprecated=False,uniqueItems=False,minLength=0)
        self.assertTrue(same_spec(actual,wanted))
        for mutation in (
            lambda v:v.update(required=False),
            lambda v:v.update(style="matrix"),
            lambda v:v.update(explode=True),
            lambda v:v.update(allowReserved=True),
            lambda v:v.update(name="another"),
            lambda v:v.update(**{"$ref":"#/components/parameters/unsafe"}),
            lambda v:v.update(content={"application/json":{}}),
            lambda v:v["schema"].update(type="integer"),
            lambda v:v["schema"].update(nullable=True),
            lambda v:v["schema"].update(pattern="[0-9]+"),
            lambda v:v["schema"].update(minLength=1),
            lambda v:v["schema"].update(maxLength=100),
            lambda v:v["schema"].update(default="a"),
        ):
            changed=copy.deepcopy(actual)
            mutation(changed["paths"][PRODUCT_PATH]["get"]["parameters"][0])
            self.assertFalse(same_spec(changed,wanted))

    def test_parameter_diagnostics_do_not_expose_values(self):
        row=parameter_shape([{"name":"point","in":"path","required":True,
                              "schema":{"type":"string","default":"private-value"},
                              "example":"private-example","x-unknown":"private-extra"}])
        self.assertEqual(row["rows"][0]["unknownFields"],1)
        self.assertIn("default",row["rows"][0]["schemaFields"])
        self.assertNotIn("private-",str(row))


    def test_release_upgrade_only_changes_new_route_tags(self):
        old,current=self.fixture()
        previous=extend(old,"a"*20,PREVIOUS_TAG)
        self.assertEqual(extend(previous,"a"*20),current)
        self.assertFalse(same_spec(previous,current))
        self.assertEqual({p:previous["paths"][p] for p in OLD},{p:current["paths"][p] for p in OLD})
        with self.assertRaises(SystemExit):
            extend(old,"a"*20,"$latest")

    def test_cloud_inventory_and_rollback_secret_fail_closed(self):
        inventory=safe_cloud_inventory({"available":True,"count":1,"primaryKind":"legacy_domain",
                  "primaryEvents":True,"manualPresent":False,"manualEvents":False,"otherCount":0,
                  "changed":False,"secret":"do-not-return"})
        self.assertTrue(inventory["available"])
        self.assertNotIn("secret",inventory)
        self.assertFalse(safe_cloud_inventory({**inventory,"changed":True})["available"])
        self.assertFalse(primary_rollback_preflight(inventory,{},opener_factory=lambda:None)["verified"])
        from unittest.mock import MagicMock
        opener=MagicMock()
        response=opener.open.return_value.__enter__.return_value
        response.status=200
        response.read.return_value=b'{"ok":true}'
        result=primary_rollback_preflight(inventory,{"RESERVE_MAIN_MAX_WEBHOOK_SECRET":"test-strong-secret"},opener_factory=lambda:opener)
        self.assertEqual(result,{"secretConfigured":True,"verified":True,"changed":False})
        req=opener.open.call_args.args[0]
        self.assertEqual(req.full_url,"https://"+ "тайга-корм.рф".encode("idna").decode("ascii")+"/api/max/webhook")
        self.assertEqual(req.get_method(),"POST")
        opener.reset_mock()
        self.assertFalse(primary_rollback_preflight({**inventory,"otherCount":1},{"RESERVE_MAIN_MAX_WEBHOOK_SECRET":"test-strong-secret"},opener_factory=lambda:opener)["verified"])
        opener.open.assert_not_called()

    def test_drill_acceptance_requires_real_reserve_guarded_recovery_and_no_live_mutation(self):
        report={"ok":True,"test":True,"mainReady":True,"mainRecoverySimulated":False,"mainUnavailableRejected":True,"reserveReady":True,"initial":True,
                "reserveRedirect":True,"mainRedirect":True,"trackingRedirect":True,"staleRejected":True,"cleanup":True,
                "liveRoutingChanged":False,"realPayments":0,"realMessages":0,"stage":"done"}
        verify_drill({"report":report})
        verify_drill({"report":{**report,"mainReady":False,"mainRecoverySimulated":True}})
        for key in ("reserveReady","mainUnavailableRejected","reserveRedirect","mainRedirect","trackingRedirect","cleanup"):
            with self.assertRaises(SystemExit):
                verify_drill({"report":{**report,key:False}})
        for changes in ({"mainReady":False},{"mainRecoverySimulated":True},{"mainReady":None},{"mainRecoverySimulated":None},{"mainReady":0,"mainRecoverySimulated":True},{"liveRoutingChanged":True}):
            with self.assertRaises(SystemExit):
                verify_drill({"report":{**report,**changes}})


    def test_public_smoke_covers_tracking_and_strict_unknown_rejection(self):
        for target,origin in (("main",MAIN),("reserve",PAY)):
            def read(url):
                path=url.split(QR_HOST,1)[1]
                if "unexpected=TEST" in path:
                    return 503,{},b"rejected"
                destination="/p/TEST/TEST" if "/q/p/" in path or "ref=TEST" in path else "/"
                return 302,{"Location":origin+destination,"Cache-Control":"no-store"},b""
            legacy={"formAvailable":True,"qrRedirects":dict.fromkeys(("legacy","point","product","root"),True)}
            with patch("reserve_manual_deploy.http",side_effect=read) as http_mock,patch("reserve_manual_deploy.unauthorized",return_value=401),patch("reserve_manual_deploy.public_state",return_value=legacy):
                smoke(target)
                self.assertEqual(http_mock.call_count,7)
                urls=[call.args[0] for call in http_mock.call_args_list]
                self.assertTrue(any(u.endswith("/q?utm_source=chatgpt.com") for u in urls))
                self.assertTrue(any(u.endswith("/q/p/TEST/TEST?utm_source=chatgpt.com") for u in urls))
                self.assertTrue(any(u.endswith("/q?ref=TEST&product=TEST&utm_source=chatgpt.com") for u in urls))
                self.assertTrue(any("unexpected=TEST" in u for u in urls))
                http_mock.reset_mock()
                smoke(target,tracking=False)
                self.assertEqual(http_mock.call_count,3)
