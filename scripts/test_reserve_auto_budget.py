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
