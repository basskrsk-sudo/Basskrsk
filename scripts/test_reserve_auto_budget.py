import unittest
from reserve_auto_budget import estimate,economy_projection,metric_summary,read_metrics,FID,TRIAL_VERSION,DURATIONS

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
