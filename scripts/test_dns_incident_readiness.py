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
