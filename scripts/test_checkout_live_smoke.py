import json
import unittest
from checkout_live_smoke import check, MARKERS

def fixture(*,live=True,health=True,wrong=False,old=False):
    calls=[]
    def get(path,kind):
        calls.append(path)
        result={"http":200}
        if path=="/":
            return " ".join([] if old else MARKERS.values()),result
        if path=="/api/live":
            return json.dumps({"status":"ok" if live else "unknown"}),result
        if path=="/api/checkout-health":
            return json.dumps({"status":"ok" if health else "degraded","code":"ok" if health else "timeout"}),result
        if path=="/api/points?view=storefront":
            return json.dumps({"points":[{"id":"test-point","name":"Мой ZooLand"}]}),result
        if path=="/api/points/test-point/partners":
            return json.dumps({"partners":[{"id":1,"full_name":"Барсукова Юлия" if wrong else "Антонова Татьяна Александровна","phone":"secret"}],"default_partner_id":1,"default_source":"auto_single"}),result
        raise AssertionError("Unexpected route")
    return get,calls

class TestSmoke(unittest.TestCase):
    def test_exact_five_gets_without_personal_data_or_payment_claim(self):
        get,calls=fixture()
        r=check(get)
        self.assertTrue(r["complete"])
        self.assertEqual(len(calls),5)
        self.assertTrue(r["advisorSelection"]["expectedDefault"])
        self.assertFalse(r["backendRevisionVerified"])
        self.assertFalse(r["actualPaymentVerified"])
        self.assertEqual(r["paymentsCreated"],0)
        self.assertNotIn("secret",json.dumps(r))
        self.assertNotIn("test-point",json.dumps(r))
    def test_stops_on_liveness_or_checkout_failure(self):
        for live,health,n in [(False,True,2),(True,False,3)]:
            get,calls=fixture(live=live,health=health)
            self.assertFalse(check(get)["complete"])
            self.assertEqual(len(calls),n)
    def test_old_html_and_wrong_advisor_are_detected(self):
        for kw in [{"old":True},{"wrong":True}]:
            get,calls=fixture(**kw)
            self.assertFalse(check(get)["complete"])
            self.assertEqual(len(calls),5)
