import io
import json
import unittest
from email.message import Message
from urllib.error import HTTPError, URLError
from unittest.mock import Mock
from checkout_health_latency import (run,read_latency,summarize,PRIMARY,ORIGIN,
    ROUNDS,INTERVAL_SECONDS,TIMEOUT_SECONDS,COMBINED,compare)


def response(data,status=200):
    raw=io.BytesIO(json.dumps(data).encode())
    raw.status=status
    raw.headers=Message()
    raw.headers["Content-Type"]="application/json"
    return raw


class Tests(unittest.TestCase):
    def test_six_serial_rounds_and_no_extra_database_calls_when_healthy(self):
        calls=[]
        sleeps=[]
        def get(origin,path):
            calls.append((origin,path))
            return {"ok":True,"http":200}
        report=run(get,sleeps.append,lambda:0)
        self.assertTrue(report["complete"])
        self.assertTrue(report["allFirstPassHealthy"])
        self.assertEqual(report["requests"],18)
        self.assertEqual(sleeps,[INTERVAL_SECONDS]*5)
        self.assertEqual(calls,[(PRIMARY,p) for p in ("/api/live","/api/health","/api/checkout-health")]*ROUNDS)
        self.assertFalse(report["actualPaymentVerified"])
        self.assertFalse(report["automaticActivationVerified"])

    def test_timeout_preserved_and_comparison_only_after_live_confirmation(self):
        calls=[]
        def get(origin,path):
            calls.append((origin,path))
            if origin==PRIMARY and path=="/api/health":
                return {"ok":False,"http":None,"reason":"timeout"}
            return {"ok":True,"http":200}
        report=run(get,lambda n:None,lambda:0)
        self.assertEqual(report["requests"],30)
        self.assertEqual(report["maxRequests"],30)
        self.assertEqual(report["firstPassHealthyCount"],0)
        self.assertFalse(report["allFirstPassHealthy"])
        self.assertTrue(report["complete"])
        self.assertEqual(calls[:5],[(PRIMARY,"/api/live"),(PRIMARY,"/api/health"),
            (PRIMARY,"/api/live"),(ORIGIN,"/api/health"),(PRIMARY,"/api/checkout-health")])
        self.assertTrue(report["rounds"][0]["canonicalHealthAfter"]["ok"])

    def test_liveness_failure_stops_and_explicit_storage_error_is_not_retried(self):
        bad=run(lambda *_:{"ok":False},lambda n:self.fail("must stop"),lambda:0)
        self.assertEqual(bad["requests"],1)
        self.assertFalse(bad["complete"])
        calls=[]
        def get(origin,path):
            calls.append((origin,path))
            return {"ok":path=="/api/live","http":503 if path=="/api/health" else 200,
                    "reason":"http_or_readiness"}
        report=run(get,lambda n:None,lambda:0)
        self.assertEqual(report["requests"],12)
        self.assertEqual(report["firstPassHealthyCount"],0)
        self.assertFalse(any(origin==ORIGIN for origin,path in calls))
        self.assertFalse(any(path=="/api/checkout-health" for origin,path in calls))

    def test_real_transport_keeps_503_diagnostic_and_does_not_log_private_data(self):
        data={"status":"degraded","checks":{"database":"error","storage":"ok"},
              "sqlite_probe_timed_out":True,"sqlite_probe_phase":"db_read","probe_ms":4000,
              "private":"secret response","probe_storage_ms":None}
        opener=Mock()
        raw=response(data,503)
        opener.open.side_effect=HTTPError(PRIMARY+"/api/health",503,"bad",raw.headers,raw)
        row=read_latency(PRIMARY,"/api/health",opener_factory=lambda:opener)
        self.assertEqual(row["http"],503)
        self.assertFalse(row["ok"])
        self.assertEqual(row["database"],"error")
        self.assertEqual(row["sqlite_probe_phase"],"db_read")
        self.assertTrue(row["sqlite_probe_timed_out"])
        self.assertEqual(row["probe_ms"],4000)
        self.assertNotIn("secret",json.dumps(row))
        self.assertIsNotNone(row["headersMs"])
        self.assertEqual(opener.open.call_args.kwargs["timeout"],TIMEOUT_SECONDS)
        self.assertEqual(opener.open.call_args.args[0].get_method(),"GET")

    def test_timeout_stage_and_restricted_fields(self):
        opener=Mock()
        opener.open.side_effect=URLError(TimeoutError("private"))
        row=read_latency(PRIMARY,"/api/health",opener_factory=lambda:opener)
        self.assertEqual(row["reason"],"timeout")
        self.assertEqual(row["failurePhase"],"headers")
        self.assertIsNone(row["headersMs"])
        self.assertIn("elapsedMs",row)
        self.assertNotIn("private",json.dumps(row))
        with self.assertRaises(ValueError):read_latency(PRIMARY,"/api/create-payment")
        with self.assertRaises(ValueError):read_latency("https://example.invalid","/api/health")
        self.assertFalse(summarize("/api/health",{"status":"ok","checks":{}})["ok"])
        self.assertEqual(summarize("/api/health",{"sqlite_probe_phase":"private"})["sqlite_probe_phase"],None)


    def test_compare_alternates_and_requires_fresh_schema(self):
        calls=[]
        sleeps=[]
        def get(origin,path):
            self.assertEqual(origin,PRIMARY)
            calls.append(path)
            h={"ok":True,"sqlite_probe_cached":False,"probe_sqlite_ms":600,"elapsedMs":1200}
            if path==COMBINED:
                return {"ok":True,"versionConfirmed":True,"health":h,"elapsedMs":1500}
            if path=="/api/health":return h
            return {"ok":True,"elapsedMs":900}
        report=compare(get,sleeps.append,lambda:0)
        self.assertTrue(report["complete"])
        self.assertTrue(report["comparable"])
        self.assertEqual(report["medianReadinessMs"],{"combined":1500,"split":2100})
        self.assertEqual(report["requests"],15)
        self.assertEqual(calls,["/api/live",COMBINED,"/api/live","/api/health","/api/checkout-health"]*3)
        self.assertEqual(sleeps,[INTERVAL_SECONDS]*5)
        self.assertFalse(report["actualPaymentVerified"])
        self.assertFalse(report["automaticActivationVerified"])
        def warm(origin,path):
            data=get(origin,path)
            if path=="/api/health":data["sqlite_probe_cached"]=True
            return data
        cached=compare(warm,lambda _:None,lambda:0)
        self.assertTrue(cached["complete"])
        self.assertFalse(cached["comparable"])
        self.assertIsNone(cached["medianReadinessMs"])

    def test_compare_stops_without_retry_if_endpoint_missing_or_liveness_unknown(self):
        calls=[]
        def get(origin,path):
            calls.append(path)
            return {"ok":path=="/api/live","http":404 if path==COMBINED else 200}
        report=compare(get,lambda n:self.fail("must stop"),lambda:0)
        self.assertEqual(calls,["/api/live",COMBINED])
        self.assertFalse(report["combinedRouteVerified"])
        self.assertFalse(report["complete"])
        self.assertIsNone(report["medianReadinessMs"])
        dead=compare(lambda *_:{"ok":False},lambda n:self.fail("must stop"),lambda:0)
        self.assertEqual(dead["requests"],1)

    def test_combined_http_allowlist_and_validated_envelope(self):
        health={"status":"ok","checks":{"database":"ok","storage":"ok"},"sqlite_probe_cached":False,
                "probe_sqlite_ms":1000,"private":"secret response"}
        good={"version":1,"status":"ok","health":health,"checkout":{"status":"ok","code":"ok"}}
        self.assertTrue(summarize(COMBINED,good)["ok"])
        self.assertFalse(summarize(COMBINED,{**good,"version":True})["ok"])
        self.assertFalse(summarize(COMBINED,{**good,"checkout":{"status":"degraded","code":"timeout"}})["ok"])
        self.assertFalse(summarize(COMBINED,{**good,"health":None})["ok"])
        opener=Mock()
        opener.open.return_value=response(good)
        row=read_latency(PRIMARY,COMBINED,opener_factory=lambda:opener)
        self.assertTrue(row["ok"])
        self.assertTrue(row["versionConfirmed"])
        self.assertNotIn("secret",json.dumps(row))
        with self.assertRaises(ValueError):read_latency(ORIGIN,COMBINED)
