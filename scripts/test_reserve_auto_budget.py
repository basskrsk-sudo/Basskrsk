import unittest
from reserve_auto_budget import estimate,economy_projection,metric_summary,read_metrics,FID,TRIAL_VERSION,DURATIONS,ten_minute_candidate_projection,V5_FAILED_ACCEPTANCE_MS

def row(metric,values):
    return {"type":"DGAUGE","labels":{"name":metric,"service":"serverless-functions","resource_id":FID,"version_id":TRIAL_VERSION},
            "timeseries":{"timestamps":list(range(len(values))),"doubleValues":values}}

class TestReserveBudget(unittest.TestCase):
    def test_handler_projection_uses_rounding_and_is_not_billing(self):
        a=estimate(DURATIONS)
        self.assertEqual(a["calls"],43200)
        self.assertEqual(a["handlerGiBHours"],9.229)
        self.assertGreater(a["roundedHandlerGiBHours"],a["handlerGiBHours"])
        self.assertTrue(a["notAnActualBill"])
        self.assertTrue(a["excludesOtherFunctionsColdStartRetriesAndServices"])
        self.assertGreater(estimate(DURATIONS,days=31)["roundedHandlerGiBHours"],a["roundedHandlerGiBHours"])
        self.assertEqual(estimate([0])["handlerGiBHours"],0)
        with self.assertRaises(SystemExit):estimate([60001])
    def test_missing_data_is_not_zero_and_only_exact_metric_identity(self):
        metric="functions_finished"
        self.assertFalse(metric_summary({"metrics":[]},metric,"sum")["available"])
        self.assertFalse(metric_summary({"metrics":[row(metric,[None,"NaN"])]},metric,"sum")["available"])
        self.assertEqual(metric_summary({"metrics":[row(metric,[0,1,2])]},metric,"sum")["value"],3)
        self.assertFalse(metric_summary({"metrics":[row(metric,[1]),row(metric,[2])]},metric,"sum")["available"])
        wrong=row(metric,[1]);wrong["labels"]["version_id"]="z"*20
        with self.assertRaises(SystemExit):metric_summary({"metrics":[wrong]},metric,"sum")
        self.assertEqual(metric_summary({"metrics":[row(metric,[4,1])]},metric,"max")["value"],4)
    def test_denied_metrics_are_unavailable_and_not_retried(self):
        calls=[]
        def request(url,data,label):
            calls.append(url)
            self.assertIn("monitoring.api.cloud.yandex.net/monitoring/v2/data/read",url)
            self.assertIn(TRIAL_VERSION,data["query"])
            raise SystemExit("Read-only trial metric: HTTP 403")
        r=read_metrics(request)
        self.assertEqual(len(calls),6)
        self.assertTrue(all(x=={"available":False,"reason":"http_403"} for x in r.values()))

    def test_live_metrics_use_recent_window_and_exact_version(self):
        import datetime as dt
        from reserve_auto_budget import read_live_metrics
        live="v"*20
        calls=[]
        def request(url,data,label):
            calls.append(data)
            self.assertIn("monitoring.api.cloud.yandex.net/monitoring/v2/data/read",url)
            self.assertEqual(label,"Read-only live metric")
            self.assertIn(live,data["query"])
            self.assertNotIn(TRIAL_VERSION,data["query"])
            self.assertEqual(data["fromTime"],"2026-12-15T17:30:00Z")
            self.assertEqual(data["toTime"],"2026-12-16T17:30:00Z")
            if 'name="functions_finished"' in data["query"]:
                result=row("functions_finished",[2,3])
                result["labels"]["version_id"]=live
                return {"metrics":[result]}
            if 'name="functions_errors"' in data["query"]:
                raise SystemExit("Read-only live metric: HTTP 403")
            return {"metrics":[]}
        result=read_live_metrics(request,live,dt.datetime(2026,12,16,17,35,42,tzinfo=dt.timezone.utc))
        self.assertEqual(len(calls),6)
        self.assertEqual(result["metrics"]["finished"]["value"],5)
        self.assertEqual(result["metrics"]["errors"],{"available":False,"reason":"http_403"})
        self.assertFalse(result["metrics"]["throttles"]["available"])
        self.assertTrue(result["includesAllVersionInvocations"])
        self.assertFalse(result["timerOnly"])
        self.assertFalse(result["billingVerified"])
        with self.assertRaises(SystemExit):metric_summary({"metrics":[row("functions_finished",[7])]},"functions_finished","sum",live)

    def test_audit_recognizes_active_v6_without_invoking_trial(self):
        from reserve_auto_budget import audit,LIVE_TAG,TRIAL_TAG
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        live="v"*20
        old={"id":TRIAL_VERSION,"functionId":FID,"tags":[TRIAL_TAG],"resources":{"memory":"268435456"}}
        current={"id":live,"functionId":FID,"tags":[LIVE_TAG,"$latest"],"resources":{"memory":"268435456"}}
        request=lambda *args,**kwargs:self.fail("Unexpected direct cloud request")
        with TemporaryDirectory() as tmp:
            for status,include_metrics in (("ACTIVE",False),("ACTIVE",True),("PAUSED",False)):
                with patch("reserve_auto_budget.release_inventory",return_value=({}, {}, {}, "c"*20,"automatic",{"status":status})),patch("reserve_auto_budget.versions",return_value=[old,current]),patch("reserve_auto_budget.version",side_effect=lambda get,fid,tag:old if tag==TRIAL_TAG else current),patch("reserve_auto_budget.timers",return_value=[]),patch("reserve_auto_budget.timer_kind",return_value="live3v6"),patch("reserve_auto_budget.read_metrics",return_value={}) as trial,patch("reserve_auto_budget.read_live_metrics",return_value={"versionId":live,"notAnActualBill":True}) as metrics,patch("builtins.print"):
                    report=audit(request,Path(tmp)/"budget.json",include_metrics=include_metrics)
                    if include_metrics:trial.assert_called_once_with(request)
                    else:trial.assert_not_called()
                    self.assertTrue(report["inventoryVerified"])
                    self.assertEqual(report["permanentMonitorEnabled"],status=="ACTIVE")
                    self.assertFalse(report["billingVerified"])
                    self.assertEqual(report["amveraRequests"],0)
                    if status=="ACTIVE":
                        self.assertEqual(report["liveVersionMetrics"]["allocatedMemoryMiB"],256)
                        self.assertEqual(report["liveVersionMetrics"]["versionId"],live)
                        if include_metrics:metrics.assert_called_once_with(request,live)
                        else:
                            metrics.assert_not_called()
                            self.assertEqual(report["liveVersionMetrics"]["reason"],"manual_audit_only")
                    else:
                        metrics.assert_not_called()
                        self.assertEqual(report["liveVersionMetrics"]["reason"],"v6_monitor_not_active")

    def test_read_only_audit_reuses_exact_gateway_guard_without_rollback_spec(self):
        import copy
        import reserve_auto_release as r
        import reserve_ydb_budget_release as b
        from reserve_auto_budget import audit_inventory
        from reserve_manual_deploy import ANY,extend
        from unittest.mock import patch
        caller="b"*20
        op={"responses":{"302":{"description":"Redirect"}},
            r.EXT:{"type":"cloud_functions","function_id":r.FID,"tag":"qr-redirect",
                   "service_account_id":caller,"payload_format_version":"1.0"}}
        old=extend({"openapi":"3.0.0","info":{"title":"QR","version":"1"},
                    "servers":[{"url":"https://"+r.QR_HOST},{"url":"https://"+r.NEW_HOST}],
                    "paths":{p:{ANY:copy.deepcopy(op)} for p in r.OLD}},r.FID,r.MANUAL_TAG)
        actual=r.proposal(old,r.FID,r.LIVE_TAG)
        actual["paths"][r.STATUS]["x-yc-apigateway-cors"]={"origin":False}
        gateway={"id":r.QR_ID,"folderId":r.FOLDER,"status":"ACTIVE","domain":r.QR_HOST,
                 "attachedDomains":[{"domain":r.NEW_HOST,"enabled":True,"domainId":"d"*20,"certificateId":"e"*20}]}
        def inventory(get,gateway_pair_fn=None):
            self.assertIs(gateway_pair_fn,b.budget_gateway_pair)
            before,after,who,route=gateway_pair_fn(actual)
            return gateway,before,after,who,route,{"status":"ACTIVE"}
        with patch.object(b,"AUDITED_GATEWAY_SHA256",r.digest(actual)),patch("reserve_auto_budget.release_inventory",side_effect=inventory):
            result=audit_inventory(None)
            self.assertIsNone(result[1])
            self.assertEqual(result[2],actual)
            self.assertEqual(result[4],"automatic")
            gateway["attachedDomains"]=[]
            with self.assertRaises(SystemExit):audit_inventory(None)
            gateway["attachedDomains"]=[{"domain":"unapproved.example","enabled":True,"domainId":"d"*20,"certificateId":"e"*20}]
            with self.assertRaises(SystemExit):audit_inventory(None)
            actual["info"]["title"]="changed"
            with self.assertRaises(SystemExit):audit_inventory(None)

    def test_failed_inventory_is_not_reported_as_disabled_monitor(self):
        import json
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        from reserve_auto_budget import audit
        with TemporaryDirectory() as tmp,patch("reserve_auto_budget.audit_inventory",side_effect=SystemExit("unknown")),patch("builtins.print"):
            p=Path(tmp)/"budget.json"
            with self.assertRaises(SystemExit):audit(None,p,include_metrics=False)
            result=json.loads(p.read_text())
            self.assertFalse(result["inventoryVerified"])
            self.assertIsNone(result["permanentMonitorEnabled"])
            self.assertFalse(result["activationAuthorized"])

    def test_economy_forecast_31_days_includes_allowance_and_rejects_slow_cycles(self):
        p=economy_projection(DURATIONS)
        self.assertEqual(p["base"]["calls"],8928)
        self.assertAlmostEqual(p["base"]["roundedHandlerGiBHours"],1.943,places=3)
        self.assertTrue(p["withinTarget"])
        self.assertGreater(p["conservative"]["roundedHandlerGiBHours"],p["base"]["roundedHandlerGiBHours"])
        self.assertLess(p["conservative"]["roundedHandlerGiBHours"],5)
        self.assertFalse(economy_projection([7000]*6)["withinTarget"])
        self.assertFalse(economy_projection([60000])["withinTarget"])

    def test_ten_minute_budget_for_both_real_failed_acceptance_runs(self):
        for durations in ((1855,10359,2361,9992,9145,1555,10082),(9214,11370,9470,9944,1771,2872)):
            self.assertFalse(economy_projection(durations,5)["withinTarget"])
            report=economy_projection(durations,10)
            self.assertEqual(report["base"]["calls"],4464)
            self.assertTrue(report["withinTarget"])
            self.assertLess(report["conservative"]["roundedHandlerGiBHours"],3)
        self.assertFalse(economy_projection([20000]*6,10)["withinTarget"])

    def test_ten_minute_candidate_uses_all_real_slots_and_half_shared_budget(self):
        for interval,expected in [(3,12.384),(4,9.288),(5,7.430),(10,3.715)]:
            p=ten_minute_candidate_projection(V5_FAILED_ACCEPTANCE_MS,interval)
            self.assertEqual(p["withAllowanceGiBHours"],expected)
            self.assertEqual(p["sampleCount"],13)
            self.assertEqual(p["withinComputeTarget"],interval==10)
            self.assertEqual(p["withinTenMinutesIfDelivered"],interval==3)
            self.assertFalse(p["activationAuthorized"])
            self.assertFalse(p["billingVerified"])
        p=ten_minute_candidate_projection([1800]*6)
        self.assertEqual(p["calls"],14880)
        self.assertEqual(p["nominalWorstCaseSeconds"],495)
        self.assertEqual(p["meanHandlerTargetMs"],2800)
        self.assertTrue(p["withinComputeTarget"])
        self.assertTrue(p["enoughSamplesForInitialEstimate"])
        self.assertTrue(ten_minute_candidate_projection([1800]*6,memory_mib=128)["requiresActualMemoryValidation"])
        self.assertFalse(ten_minute_candidate_projection([1800])["enoughSamplesForInitialEstimate"])
        with self.assertRaises(SystemExit):ten_minute_candidate_projection([])
        with self.assertRaises(SystemExit):ten_minute_candidate_projection([1000],2)
