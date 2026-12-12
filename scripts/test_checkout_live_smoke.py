import hashlib
import json
from pathlib import Path
import unittest
from checkout_live_smoke import check, check_handoff, render_expected_handoff, MARKERS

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

class TestHandoff(unittest.TestCase):
    html = '<script src="/payment-handoff.js?v=release-1"></script>'
    js = 'const sample = true;'

    def run_fixture(self, html, js, html_status=200, js_status=200):
        calls = []
        def get(path, kind):
            calls.append((path, kind))
            if path == "/pay.html":
                return html, {"http": html_status}
            if path == "/payment-handoff.js?v=release-1":
                return js, {"http": js_status}
            raise AssertionError("Unexpected path")
        return check_handoff(self.html, self.js, get), calls

    def test_exact_static_release_only(self):
        report, calls = self.run_fixture(self.html, self.js)
        self.assertTrue(report["complete"])
        self.assertEqual(len(calls), 2)
        self.assertFalse(report["backendRevisionVerified"])
        self.assertFalse(report["actualPaymentVerified"])
        self.assertEqual(report["paymentsCreated"], 0)

    def test_old_html_and_changed_or_missing_js(self):
        for html, js in [(self.html.replace("release-1", "old"), self.js),
                         (self.html + " extra", self.js),
                         (self.html, "old javascript"), (self.html, None)]:
            report, calls = self.run_fixture(html, js)
            self.assertFalse(report["complete"])
            self.assertLessEqual(len(calls), 2)

    def test_failure_does_not_follow_untrusted_asset_or_retry(self):
        for html, status in [(None, 503), (self.html.replace("/payment", "//evil.example/payment"), 200),
                             (self.html + self.html, 200)]:
            report, calls = self.run_fixture(html, self.js, html_status=status)
            self.assertFalse(report["complete"])
            self.assertEqual(len(calls), 1)

    def test_response_body_not_logged_and_status_required(self):
        report, calls = self.run_fixture(self.html, self.js, js_status=503)
        self.assertFalse(report["complete"])
        self.assertEqual(len(calls), 2)
        self.assertNotIn(self.js, json.dumps(report))
        self.assertNotIn(self.html, json.dumps(report))

    def test_real_cache_rewrites_versions_and_checks_rendered_release(self):
        root = Path(__file__).resolve().parents[1]
        public = root / "public"
        source = (public / "pay.html").read_bytes().decode("utf-8")
        rendered = render_expected_handoff(root)
        js_bytes = (public / "payment-handoff.js").read_bytes()
        js = js_bytes.decode("utf-8")
        asset = "/payment-handoff.js?v=" + hashlib.sha256(js_bytes).hexdigest()[:20]
        self.assertIn(asset, rendered)
        self.assertNotEqual(source, rendered)
        calls = []
        def get(path, kind):
            calls.append(path)
            if path == "/pay.html":
                return rendered, {"http": 200}
            if path == asset:
                return js, {"http": 200}
            raise AssertionError("Unexpected path")
        self.assertTrue(check_handoff(rendered, js, get)["complete"])
        self.assertEqual(calls, ["/pay.html", asset])
        self.assertFalse(check_handoff(rendered, js,
            lambda path, kind: (source, {"http": 200}))["complete"])
