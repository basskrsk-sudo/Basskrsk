import json
import unittest
from contextlib import ExitStack
from unittest.mock import patch, Mock
from reserve_active_manual import operate,ready,read_max,public_verify
from reserve_auto_release import WARM_PROFILE


def status(mode="auto",rev=11,target="main",**extra):
    return {"mode":mode,"revision":rev,"target":target,"telemetryFresh":True,
            "sampleProfile":WARM_PROFILE,"sampleAt":180000,"sampleMain":"healthy",
            "sampleReserveReady":True,"reserveReady":True,"mainHealthy":True,**extra}


def envelope(mode="force_reserve",rev=12,changed=True,reason="saved"):
    return {"statusCode":200,"body":json.dumps({"ok":True,"oldQrSwitches":False,
        "result":{"changed":changed,"reason":reason,"status":{
        "mode":mode,"revision":rev,"target":"reserve" if mode=="force_reserve" else "main",
        "main":"healthy","mainHealthy":True,"reserveReady":True,"catalog":True,"maintenance":True,
        "manualOnly":True,"checks":{k:"ok" for k in ("live","health","checkout","reserve")}}}})}


class Tests(unittest.TestCase):
    def fixture(self,rows,reply=None):
        self.stack=ExitStack()
        self.addCleanup(self.stack.close)
        self.state=({},{"paths":{}}, "caller",{"id":"timer","rule":{}},None,{"id":"version"})
        self.current=self.stack.enter_context(patch("reserve_active_manual.current",return_value=self.state))
        self.runtime=self.stack.enter_context(patch("reserve_active_manual.consistent_status",side_effect=rows))
        self.stack.enter_context(patch("reserve_active_manual.environment",return_value={}))
        self.stack.enter_context(patch("reserve_active_manual.warm_source",return_value="sha"))
        self.stack.enter_context(patch("reserve_active_manual.exact_manual"))
        self.public=self.stack.enter_context(patch("reserve_active_manual.public_verify"))
        self.max=self.stack.enter_context(patch("reserve_active_manual.read_max",return_value={"available":True}))
        self.stack.enter_context(patch("reserve_active_manual.inspect_public_qr",return_value={}))
        self.request=Mock(return_value=reply or envelope())
        self.settings={"MANUAL_ACTION":"reserve","GITHUB_EVENT_NAME":"workflow_dispatch"}

    def test_manual_switch_only_one_private_cas_and_public_readback(self):
        s=status()
        final=status("force_reserve",12,"reserve")
        self.fixture([s,s,final,final])
        report=operate(self.request,self.settings)
        self.assertTrue(report["modeChanged"])
        self.assertTrue(report["publicRedirectsVerified"])
        self.assertFalse(report["realPurchaseVerified"])
        self.request.assert_called_once()
        self.assertEqual(self.request.call_args.args[1],{"action":"reserve-manual-set","mode":"force_reserve","revision":11})
        self.public.assert_called_once_with("reserve",None)
        self.max.assert_not_called()

    def test_return_main_requires_readiness(self):
        s=status("force_reserve",12,"reserve")
        f=status("force_main",13,"main")
        self.fixture([s,s,f,f],envelope("force_main",13))
        report=operate(self.request,{**self.settings,"MANUAL_ACTION":"main"})
        self.assertTrue(report["modeChanged"])
        self.assertEqual(self.request.call_args.args[1]["mode"],"force_main")

    def test_push_is_read_only_even_for_legacy_deploy_action(self):
        self.fixture([status(),status()])
        for action in ("status","deploy"):
            r=operate(self.request,{"MANUAL_ACTION":action,"GITHUB_EVENT_NAME":"push"})
            self.assertTrue(r["readOnly"])
            self.assertFalse(r["modeChanged"])
        self.request.assert_not_called()
        self.public.assert_not_called()

    def test_no_write_on_stale_sample_or_changed_owner(self):
        self.fixture([status(),status(rev=12)])
        with self.assertRaisesRegex(SystemExit,"Owner mode changed"):
            operate(self.request,self.settings)
        self.request.assert_not_called()
        self.assertFalse(ready({**status(),"telemetryFresh":False},"reserve"))
        self.assertFalse(ready({**status(),"sampleReserveReady":False},"reserve"))
        self.assertFalse(ready({**status(),"sampleMain":"uncertain"},"main"))

    def test_no_write_on_push_or_subscription_attach(self):
        self.fixture([])
        for settings in ({**self.settings,"GITHUB_EVENT_NAME":"push"},
                         {**self.settings,"NATIVE_MAX_ATTACH":"1"}):
            with self.assertRaises(SystemExit):operate(self.request,settings)
        self.current.assert_not_called()
        self.request.assert_not_called()

    def test_refusal_or_transport_failure_never_replayed(self):
        s=status()
        self.fixture([s,s,s,s],envelope(changed=False,reason="unverified"))
        with self.assertRaisesRegex(SystemExit,"Mode not changed"):
            operate(self.request,self.settings)
        self.request.assert_called_once()
        self.public.assert_not_called()
        self.request.reset_mock()
        self.request.side_effect=SystemExit("unknown transport outcome")
        with self.assertRaisesRegex(SystemExit,"unknown transport"):
            operate(self.request,self.settings)
        self.request.assert_called_once()
        self.public.assert_not_called()

    def test_already_selected_no_duplicate_write(self):
        s=status("force_reserve",12,"reserve")
        self.fixture([s,s,s,s])
        r=operate(self.request,self.settings)
        self.assertFalse(r["modeChanged"])
        self.request.assert_not_called()
        self.public.assert_called_once()

    def test_changed_route_after_write_is_not_reported_success(self):
        s=status()
        self.fixture([s,s,status("force_reserve",12,"hold")])
        with self.assertRaisesRegex(SystemExit,"readiness unconfirmed"):
            operate(self.request,self.settings)
        self.request.assert_called_once()
        self.public.assert_not_called()

    def test_max_inventory_only_safe_fields(self):
        with patch("reserve_active_manual.invoke",return_value={"statusCode":200,"body":json.dumps({
            "ok":True,"oldQrSwitches":False,"maxIdentity":True,"maxInventory":{
            "available":True,"count":2,"otherCount":0,"primaryKind":"current_domain","primaryEvents":True,
            "manualPresent":True,"manualEvents":True,"changed":False,"secret":"never_log"}})}):
            r=read_max(Mock())
        self.assertTrue(r["identityVerified"])
        self.assertTrue(r["manualPresent"])
        self.assertNotIn("secret",r)

    def test_public_readback_mismatch_stops(self):
        with patch("reserve_active_manual.status_http",return_value=({"ok":True,"target":"main"},{"cache-control":"no-store"})),patch("reserve_active_manual.http") as http:
            with self.assertRaisesRegex(SystemExit,"Public target not confirmed"):public_verify("reserve",None)
            http.assert_not_called()


if __name__=="__main__":
    unittest.main()
