import importlib.util
import pathlib
import unittest

spec=importlib.util.spec_from_file_location("dns_readiness",pathlib.Path(__file__).with_name("dns-incident-readiness.py"))
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class ReadinessTests(unittest.TestCase):
    def lookup(self,name,kind,ns=None,*,referral=False):
        vals=[]
        if name==m.TLD and kind=="NS":
            vals=["a.registry.example.","b.registry.example."]
        elif name==m.DOMAIN:
            if kind=="NS":vals=[v+"." for v in m.NS]
            if kind=="A":vals=[m.MAIN_IP]
        elif name in [s+"."+m.DOMAIN for s in m.PROTECTED_CNAME]:
            if kind in ("A","CNAME"):
                return {"ok":True,"aa":True,"status":"NOERROR","rows":[
                    {"type":"CNAME","ttl":300,"value":m.PROTECTED_CNAME[name.split(".")[0]]}]}
        return {"ok":True,"aa":ns is not None and not referral,"status":"NOERROR",
                "rows":[{"type":kind,"ttl":300,"value":v} for v in vals]}

    def test_direct_origin_requires_checkout_semantics(self):
        path="/api/checkout-health"
        self.assertTrue(m.origin_health(path,200,False,b'{"status":"ok","code":"ok"}')["checkout_ready"])
        for status,redirect,body in ((200,False,b'{"status":"ok"}'),
                (200,False,b'{"status":"ok","code":"database_busy"}'),
                (200,False,b"<html>ok</html>"),(200,False,b"[]"),
                (200,True,b'{"status":"ok","code":"ok"}'),
                (503,False,b'{"status":"ok","code":"ok"}')):
            self.assertFalse(m.origin_health(path,status,redirect,body)["checkout_ready"])
        self.assertTrue(m.origin_health("/api/live",200,False,b'{"status":"ok"}')["live"])

    def test_direct_origin_storage_and_combined_positive_semantics(self):
        storage={"status":"ok","checks":{"database":"ok","storage":"ok"}}
        combined={"status":"ok","version":1,"health":storage,
                  "checkout":{"status":"ok","code":"ok"}}
        import json
        self.assertTrue(m.origin_health("/api/health",200,False,json.dumps(storage).encode())["storage_ready"])
        self.assertTrue(m.origin_health("/api/qr-readiness",200,False,json.dumps(combined).encode())["combined_ready"])
        for bad in ({"status":"ok"},{"status":"ok","checks":None},
                    {"status":"ok","checks":{"database":"ok","storage":"error"}}):
            self.assertFalse(m.origin_health("/api/health",200,False,json.dumps(bad).encode())["storage_ready"])
        for bad in (dict(combined,version=True),dict(combined,version=2),
                    dict(combined,checkout={"status":"ok","code":"no_stock"}),
                    dict(combined,health={"status":"ok","checks":{"database":"error","storage":"ok"}})):
            self.assertFalse(m.origin_health("/api/qr-readiness",200,False,json.dumps(bad).encode())["combined_ready"])
        for status,redirect in ((503,False),(200,True)):
            self.assertFalse(m.origin_health("/api/qr-readiness",status,redirect,json.dumps(combined).encode())["combined_ready"])

    def test_direct_origin_inventory_fixed_host_routes_and_no_activation(self):
        keys={"/api/live":"live","/api/health":"storage_ready",
              "/api/checkout-health":"checkout_ready","/api/qr-readiness":"combined_ready"}
        calls=[]
        def probe(host,path,*,host_header):
            self.assertEqual(host,m.ORIGIN)
            self.assertEqual(host_header,m.DOMAIN)
            calls.append(path)
            return {"http":200,"tls":True,"redirect":False,keys[path]:True}
        report=m.direct_origin_inventory(probe)
        self.assertEqual(calls,list(keys))
        self.assertTrue(report["all_routes_confirmed"])
        self.assertFalse(report["running_monitor_origin_changed"])
        self.assertFalse(report["recovery_sample_verified"])
        self.assertFalse(report["activation_allowed"])
        for path in keys:
            def failed(host,route,*,host_header):
                result=probe(host,route,host_header=host_header)
                if route==path:
                    result["redirect"]=True
                return result
            r=m.direct_origin_inventory(failed)
            self.assertFalse(r["all_routes_confirmed"],path)
            self.assertFalse(r["recovery_sample_verified"])
            self.assertFalse(r["activation_allowed"])

    def test_registry_transport_failure_allows_diagnostic_not_production(self):
        def lookup(name,kind,ns=None,*,referral=False):
            if name==m.TLD and kind=="NS":
                return {"ok":True,"rows":[{"type":"NS","ttl":300,"value":n}
                    for n in ("a.registry.example.","b.registry.example.","c.registry.example.")]}
            if referral and ns=="c.registry.example":
                return {"ok":False,"reason":"dns_probe_failed"}
            return self.lookup(name,kind,ns,referral=referral)
        r=m.dns_inventory(lookup)
        self.assertFalse(r["host67_dns_readiness"])
        self.assertTrue(m.test_diagnostic_baseline(r))
        for mode in ("registry_mismatch","negative_reply","only_one_matching","root_mismatch","gateway_mismatch"):
            r=m.dns_inventory(lookup)
            if mode=="registry_mismatch":
                r["delegation"]["registry_results"]["c.registry.example"]={
                    "ok":True,"rows":[{"type":"NS","ttl":300,"value":"unexpected.example."}]}
            elif mode=="negative_reply":
                r["delegation"]["registry_results"]["c.registry.example"]={"ok":False,"status":"NXDOMAIN"}
            elif mode=="only_one_matching":
                r["delegation"]["registry_results"]["b.registry.example"]={"ok":False,"reason":"dns_probe_failed"}
            elif mode=="root_mismatch":
                r["root_on_known_main"]=False
            else:
                r["protected_gateway_cnames_match"]["pay"]=False
            self.assertFalse(m.test_diagnostic_baseline(r),mode)

    def test_isolated_ssl_checks_only_exact_consistent_public_test_a(self):
        ip=m.TEST_BASELINE_IP
        calls=[]
        def lookup(name,kind,ns=None):
            self.assertEqual(name,m.TEST_HOST)
            return {"ok":True,"aa":ns is not None,"status":"NOERROR","rows":
                [{"type":"A","ttl":300,"value":ip}] if kind=="A" else []}
        def probe(target):
            calls.append(target)
            return {"tls":True,"hostname_verified":True,"candidate_page":True}
        report=m.isolated_test_inventory(lookup,probe,baseline_ok=True)
        self.assertTrue(report["test_https_ready"])
        self.assertTrue(report["diagnostic_only"])
        self.assertFalse(report["production_dns_baseline_confirmed"])
        self.assertEqual(calls,[ip])
        self.assertFalse(report["root_ssl_verified"])
        self.assertFalse(report["panel_ip_verified"])
        self.assertFalse(report["activation_allowed"])
        self.assertEqual(report["dns_writes"],0)
        calls.clear()
        self.assertFalse(m.isolated_test_inventory(lookup,probe)["activation_allowed"])
        self.assertEqual(calls,[])

    def test_isolated_ssl_blocks_ambiguous_dns_or_production_ip(self):
        for mode in ("ns_timeout","other_cname","stale_public","main_ip","private_ip","multicast"):
            def lookup(name,kind,ns=None):
                ip={"main_ip":m.MAIN_IP,"private_ip":"127.0.0.1",
                    "multicast":"224.0.0.1"}.get(mode,m.TEST_BASELINE_IP)
                if mode=="stale_public" and ns is None:
                    ip="93.184.216.35"
                rows=[{"type":"A","ttl":300,"value":ip}] if kind=="A" else []
                if mode=="other_cname" and kind=="CNAME":
                    rows=[{"type":"CNAME","ttl":300,"value":"unexpected.example."}]
                if mode=="ns_timeout" and ns==m.NS[1]:
                    return {"ok":False}
                return {"ok":True,"aa":ns is not None,"status":"NOERROR","rows":rows}
            def unexpected(ip):
                self.fail("Unexpected TLS probe: "+mode)
            self.assertFalse(m.isolated_test_inventory(lookup,unexpected,baseline_ok=True)["dns_ready"],mode)

    def test_dns_away_checks_only_pinned_host67_ip_and_initial_certificate(self):
        def lookup(name,kind,ns=None):
            self.assertEqual(name,m.TEST_HOST)
            return {"ok":True,"aa":ns is not None,"status":"NOERROR","rows":
                [{"type":"A","ttl":300,"value":m.TEST_AWAY_IP}] if kind=="A" else []}
        for same in (True,False):
            calls=[]
            def probe(ip):
                calls.append(ip)
                return {"tls":True,"hostname_verified":True,"candidate_page":True,
                        "fingerprint_sha256":m.TEST_BASELINE_CERT if same else "different"}
            report=m.isolated_test_inventory(lookup,probe,baseline_ok=True)
            self.assertEqual(calls,[m.TEST_BASELINE_IP])
            self.assertTrue(report["dns_points_away"])
            self.assertTrue(report["pinned_host67_https_ready"])
            self.assertEqual(report["certificate_retained_while_dns_away"],same)
            self.assertFalse(report["test_https_ready"])
            self.assertFalse(report["renewal_verified"])
            self.assertFalse(report["activation_allowed"])
        def mismatched(name,kind,ns=None):
            report=lookup(name,kind,ns)
            if kind=="A" and ns is None:
                report["rows"][0]["value"]=m.TEST_BASELINE_IP
            return report
        self.assertFalse(m.isolated_test_inventory(mismatched,
            lambda ip:self.fail("probe during propagation"),baseline_ok=True)["dns_ready"])

    def test_unexpected_public_address_is_not_probed(self):
        def lookup(name,kind,ns=None):
            return {"ok":True,"aa":ns is not None,"status":"NOERROR","rows":
                [{"type":"A","ttl":300,"value":"93.184.216.34"}] if kind=="A" else []}
        self.assertEqual(m.isolated_test_inventory(lookup,
            lambda ip:self.fail("unexpected address"),baseline_ok=True)["reason"],
            "unexpected_test_address")

    def test_isolated_ssl_requires_certificate_and_candidate_page(self):
        def lookup(name,kind,ns=None):
            return {"ok":True,"aa":ns is not None,"status":"NOERROR","rows":
                [{"type":"A","ttl":300,"value":m.TEST_BASELINE_IP}] if kind=="A" else []}
        for report in ({"tls":False},{"tls":True,"hostname_verified":True,"candidate_page":False}):
            self.assertFalse(m.isolated_test_inventory(lookup,lambda _:report,baseline_ok=True)["test_https_ready"])

    def test_exact_host67_delegation_and_gateways(self):
        r=m.dns_inventory(self.lookup)
        self.assertTrue(r["host67_dns_readiness"])
        self.assertEqual(r["ttl_seconds"],[300,300,300])
        self.assertTrue(r["delegation"]["confirmed"])

    def test_stale_registry_blocks_even_if_resolver_matches(self):
        def lookup(name,kind,ns=None,*,referral=False):
            r=self.lookup(name,kind,ns,referral=referral)
            if referral and ns=="a.registry.example":
                r["rows"]=[{"type":"NS","ttl":300,"value":"ns1.reg.ru."}]
            return r
        r=m.dns_inventory(lookup)
        self.assertTrue(r["delegation"]["public_agrees"])
        self.assertFalse(r["delegation"]["confirmed"])
        self.assertFalse(r["host67_dns_readiness"])
        self.assertFalse(m.test_diagnostic_baseline(r))

    def test_missing_authority_mismatched_cname_and_long_ttl(self):
        for mode in ("ns_timeout","wrong_gateway","ttl","cached_root","extra_aaaa"):
            def lookup(name,kind,ns=None,*,referral=False):
                r=self.lookup(name,kind,ns,referral=referral)
                if mode=="ns_timeout" and name==m.DOMAIN and kind=="A" and ns==m.NS[2]:
                    return {"ok":False}
                if mode=="wrong_gateway" and name=="qr."+m.DOMAIN and ns==m.NS[2]:
                    r["rows"][0]["value"]="elsewhere.example."
                if mode=="ttl" and name==m.DOMAIN and kind=="A" and ns==m.NS[2]:
                    r["rows"][0]["ttl"]=3600
                if mode=="cached_root" and name==m.DOMAIN and kind=="A" and ns is None:
                    r["rows"][0]["value"]="192.0.2.20"
                if mode=="extra_aaaa" and name==m.DOMAIN and kind=="AAAA" and ns==m.NS[2]:
                    r["rows"]=[{"type":"AAAA","ttl":300,"value":"2001:db8::1"}]
                return r
            self.assertFalse(m.dns_inventory(lookup)["host67_dns_readiness"],mode)

if __name__=="__main__":
    unittest.main()
