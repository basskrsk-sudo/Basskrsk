import copy
import unittest
from unittest.mock import patch
import host67_dns_rehearsal as m

TOKEN = "h67_mcp_test_fixture"
def original():
    return [{"id": "r1", "name": "@", "type": "A", "ttl": 300, "value": m.d.KNOWN_MAIN},
            {"id": "r2", "name": "pay", "type": "CNAME", "ttl": 300, "value": m.d.PROTECTED["pay"]},
            {"id": "r3", "name": "qr", "type": "CNAME", "ttl": 300, "value": m.d.PROTECTED["qr"]},
            {"id": "r4", "name": "_amvera", "type": "TXT", "ttl": 300, "value": "PRIVATE_FIXTURE"},
            *[{"id": "r" + str(i), "name": name, "type": "CNAME", "ttl": 300, "value": "fixture.invalid."}
              for i, name in enumerate(("_acme-challenge", "_acme-challenge.pay", "_acme-challenge.qr"), 5)]]

def zone(ip=None):
    rows = original()
    if ip is not None:
        rows.append(dict(m.test_record(ip), id="test-only-id"))
    return rows

def lookup_for(ip):
    def lookup(name, kind, ns=None):
        vals = ([m.d.KNOWN_MAIN] if name == m.d.DOMAIN and kind == "A" else
                sorted(m.pub.NS) if name == m.d.DOMAIN and kind == "NS" else
                [m.d.PROTECTED[name.split(".")[0]]] if kind == "CNAME" and name.split(".")[0] in m.d.PROTECTED else
                [ip] if name == m.HOST and kind == "A" and ip is not None else [])
        return {"ok": True, "aa": ns is not None, "status": "NOERROR",
                "rows": [{"type": kind, "ttl": 300, "value": v} for v in vals]}
    return lookup

class Client:
    def __init__(self, rows):
        self.rows = copy.deepcopy(rows)
        self.rev = 11
        self.calls = []
    def initialize(self):
        pass
    def call(self, name, args):
        self.calls.append(name)
        if name == "list_dns_zones":
            return {"zones": [{"zone": m.d.DOMAIN}]}
        assert name == "get_dns_zone"
        return {"zone": m.d.DOMAIN, "state": "active", "revision": self.rev,
                "publication_revision": self.rev, "records": copy.deepcopy(self.rows), "routes": []}
    def preview(self, rows, revision, token, phase):
        self.calls.append("preview_dns_changes")
        args, test = m.plan(rows, revision, token, phase)
        return {"zone": m.d.DOMAIN, "revision": revision, "publication_revision": revision,
                "preview_id": "DO_NOT_LOG", "added": copy.deepcopy(args["add"]),
                "removed": copy.deepcopy(test)}

class TestRehearsal(unittest.TestCase):
    def setUp(self):
        self.patcher = patch.object(m.trial, "BASELINE",
            m.d.experiment_snapshot(original(), 11, TOKEN)["non_test_records_marker_v1"])
        self.patcher.start()
        self.addCleanup(self.patcher.stop)

    def test_full_simulated_lifecycle(self):
        for phase, (before, after) in m.STEPS.items():
            with self.subTest(phase=phase):
                c = Client(zone(before))
                report = m.inspect(c, TOKEN, phase, lookup=lookup_for(before))
                self.assertEqual(report["to"], after)
                self.assertTrue(report["preview_diff_verified"])
                self.assertFalse(report["apply_allowed"])
                self.assertFalse(report["activation_allowed"])
                self.assertEqual(c.rows, zone(before))
                self.assertEqual(c.calls, ["list_dns_zones", "get_dns_zone", "preview_dns_changes",
                                           "list_dns_zones", "get_dns_zone"])
                self.assertNotIn("DO_NOT_LOG", str(report))
                self.assertNotIn("PRIVATE_FIXTURE", str(report))

    def test_production_record_change(self):
        for index in range(7):
            rows = zone()
            rows[index]["value"] = "unexpected"
            with self.assertRaises(m.d.p.Guard):
                m.plan(rows, 11, TOKEN, "prepare")

    def test_reject_foreign_test_record(self):
        for extra in ({"name": "*", "value": m.MAIN},
                      {"name": "sub." + m.LABEL, "value": m.MAIN},
                      {"name": m.LABEL, "value": m.d.KNOWN_MAIN},
                      {"name": m.LABEL, "value": m.RESERVE},
                      {"name": m.LABEL, "type": "AAAA", "value": "::1"}):
            rows = original() + [dict(m.test_record(m.MAIN), id="extra", **{})]
            rows[-1].update(extra)
            with self.assertRaises(m.d.p.Guard):
                m.plan(rows, 11, TOKEN, "enter")

    def test_reject_wrong_phase(self):
        for phase, ip in (("prepare", m.MAIN), ("restore", m.MAIN), ("cleanup", m.RESERVE), ("enter", None)):
            with self.assertRaises(m.d.p.Guard):
                m.plan(zone(ip), 11, TOKEN, phase)

    def test_no_preview_if_public_dns_stale(self):
        c = Client(zone(m.MAIN))
        with self.assertRaises(m.d.p.Guard):
            m.inspect(c, TOKEN, "enter", lookup=lookup_for(m.RESERVE))
        self.assertNotIn("preview_dns_changes", c.calls)

    def test_nxdomain_absence(self):
        normal = lookup_for(None)
        def absent(name, kind, ns=None):
            if name == m.HOST:
                return {"ok": False, "status": "NXDOMAIN", "aa": ns is not None, "rows": []}
            return normal(name, kind, ns)
        self.assertTrue(m.check_public(None, absent))

    def test_diff_rejects_protected_or_extra_record(self):
        args, test = m.plan(zone(m.MAIN), 11, TOKEN, "enter")
        response = Client(zone(m.MAIN)).preview(zone(m.MAIN), 11, TOKEN, "enter")
        for mutation in (lambda r: r["added"][0].update(name="@"),
                         lambda r: r["removed"][0].update(id="r1"),
                         lambda r: r["added"].append(dict(m.test_record(m.MAIN))),
                         lambda r: r.update(revision=12),
                         lambda r: r.update(routes_after=["unexpected"])):
            bad = copy.deepcopy(response)
            mutation(bad)
            with self.assertRaises(m.d.p.Guard):
                m.verify_diff(bad, args, test, "enter")

    def test_concurrent_change_fails_postcheck(self):
        class Concurrent(Client):
            def preview(self, *args):
                result = super().preview(*args)
                self.rev += 1
                return result
        with self.assertRaises(m.d.p.Guard):
            m.inspect(Concurrent(zone()), TOKEN, "prepare", lookup=lookup_for(None))

    def test_preview_transport_failure_still_rereads(self):
        class Lost(Client):
            def preview(self, *args):
                self.calls.append("preview_dns_changes")
                raise OSError("fixture")
        c = Lost(zone())
        with self.assertRaises(OSError):
            m.inspect(c, TOKEN, "prepare", lookup=lookup_for(None))
        self.assertEqual(c.calls.count("preview_dns_changes"), 1)
        self.assertEqual(c.calls.count("get_dns_zone"), 2)

    def test_generic_call_still_read_only(self):
        c = m.RehearsalMCP(TOKEN)
        c.schemas = {}
        with self.assertRaises(m.d.p.Guard):
            c.call("apply_dns_changes", {})
        with self.assertRaises(m.d.p.Guard):
            c.call("preview_dns_changes", {})

if __name__ == "__main__":
    unittest.main()
