import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("trial",Path(__file__).with_name("host67-root-ssl-trial.py"))
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
TOKEN="h67_mcp_test_fixture"
CERT="a"*64
def rows(ip=m.MAIN):
    return [{"id":"r1","name":"@","type":"A","ttl":300,"value":ip},
        {"id":"r2","name":"pay","type":"CNAME","ttl":300,"value":m.d.PROTECTED["pay"]},
        {"id":"r3","name":"qr","type":"CNAME","ttl":300,"value":m.d.PROTECTED["qr"]},
        {"id":"r4","name":"_amvera","type":"TXT","ttl":300,"value":"PRIVATE_FIXTURE"},
        *[{"id":"r"+str(i),"name":n,"type":"CNAME","ttl":300,"value":"fixture.invalid."}
          for i,n in enumerate(("_acme-challenge","_acme-challenge.pay","_acme-challenge.qr"),5)]]
def page(records):
    return {"zone":m.DOMAIN,"state":"active","revision":5,"publication_revision":5,
            "records":records,"routes":[],"next_offset":None}
class Client:
    def __init__(self,records):self.records=records;self.calls=[]
    def initialize(self):pass
    def call(self,name,args):
        self.calls.append(name)
        if name=="list_dns_zones":return {"zones":[{"zone":m.DOMAIN}]}
        assert name=="get_dns_zone"
        return page(self.records)
def lookup_for(ip):
    def lookup(name,kind,ns=None):
        vals=([ip] if name==m.DOMAIN and kind=="A" else
            sorted(m.pub.NS) if name==m.DOMAIN and kind=="NS" else
            [m.d.PROTECTED[name.split(".")[0]]] if kind=="CNAME" and name.split(".")[0] in m.d.PROTECTED else [])
        return {"ok":True,"aa":ns is not None,"rows":[{"type":kind,"ttl":300,"value":v} for v in vals]}
    return lookup
def probe(ip,path):
    return {"tls":True,"hostname_verified":True,"http":200,"redirect":False,"fingerprint":CERT,
            "checkout_ready":ip==m.MAIN,"candidate_page":ip==m.RESERVE,"exact_disarmed_asset":path=="/incident.js"}
def baseline():return m.d.experiment_snapshot(rows(),5,TOKEN)["non_test_records_marker_v1"]
class TestTrial(unittest.TestCase):
    def before(self):
        with patch.object(m,"BASELINE",baseline()):
            return m.inspect(Client(rows()),TOKEN,"before",lookup=lookup_for(m.MAIN),probe=probe)
    def test_exact_three_phases(self):
        b=self.before()
        self.assertTrue(b["phase_ready"])
        marker=b["protected_records_marker"]
        self.assertNotIn("PRIVATE_FIXTURE",str(b))
        for phase,ip,cert in (("during",m.RESERVE,""),("after",m.MAIN,CERT)):
            data=rows(ip);data[0]["id"]="new-apex-id"
            c=Client(data)
            r=m.inspect(c,TOKEN,phase,marker,cert,m.RESERVE,True,lookup=lookup_for(ip),probe=probe)
            self.assertTrue(r["phase_ready"])
            self.assertEqual(r["root_ssl_retained_after_restore"],phase=="after")
            self.assertFalse(r["activation_allowed"])
            self.assertFalse(r["renewal_verified"])
            self.assertEqual(r["dns_writes"],0)
            self.assertEqual(c.calls,["list_dns_zones","get_dns_zone","list_dns_zones","get_dns_zone"])
    def test_protected_record_change_or_unexpected_address_blocks_before_tls(self):
        marker=self.before()["protected_records_marker"]
        for change in (lambda a:a[3].update(value="other"),lambda a:a.append(dict(a[3],id="extra",name="www")),
                       lambda a:a[0].update(value="192.0.2.1"),lambda a:a[0].update(ttl=600)):
            data=rows(m.RESERVE);change(data)
            with self.assertRaises(m.d.p.Guard):
                m.inspect(Client(data),TOKEN,"during",marker,"",m.RESERVE,True,
                          lookup=lookup_for(m.RESERVE),probe=lambda *x:self.fail("unexpected TLS"))
    def test_no_tls_until_public_dns_agrees(self):
        marker=self.before()["protected_records_marker"]
        r=m.inspect(Client(rows(m.RESERVE)),TOKEN,"during",marker,"",m.RESERVE,True,
                    lookup=lookup_for(m.MAIN),probe=lambda *x:self.fail("unexpected TLS"))
        self.assertFalse(r["phase_ready"])
    def test_invalid_args_and_certificate_mismatch(self):
        marker=self.before()["protected_records_marker"]
        for ip,confirmed in (("192.0.2.1",True),(m.RESERVE,False)):
            with self.assertRaises(m.d.p.Guard):
                m.phase_args("during",marker,"",ip,confirmed)
        r=m.inspect(Client(rows()),TOKEN,"after",marker,"b"*64,m.RESERVE,True,
                    lookup=lookup_for(m.MAIN),probe=probe)
        self.assertEqual(r["reason"],"reserve_certificate_changed")
        self.assertFalse(r["phase_ready"])
    def test_before_requires_original_marker(self):
        with patch.object(m,"BASELINE","b"*64):
            with self.assertRaises(m.d.p.Guard):m.snapshot(rows(),5,TOKEN,"before")
    def test_missing_authority_blocks_even_if_recursive_is_healthy(self):
        base=lookup_for(m.MAIN)
        def lookup(name,kind,ns=None):
            if ns==m.pub.NS[1] and name==m.DOMAIN and kind=="A":
                return {"ok":False,"reason":"dns_probe_failed"}
            return base(name,kind,ns)
        self.assertEqual(m.public_check(m.MAIN,lookup),
            {"authorities_confirmed":False,"recursive_confirmed":True,"public_confirmed":False})
        c=Client(rows())
        with patch.object(m,"BASELINE",baseline()):
            r=m.inspect(c,TOKEN,"before",lookup=lookup,probe=lambda *x:self.fail("unexpected TLS"))
        self.assertEqual(r["reason"],"public_dns_unconfirmed")
        self.assertFalse(r["phase_ready"])
        self.assertFalse(r["activation_allowed"])
        self.assertEqual(r["dns_writes"],0)
        self.assertEqual(r["yandex_requests"],0)
        self.assertEqual(c.calls,["list_dns_zones","get_dns_zone"])

    def test_conflicting_or_incomplete_authoritative_answer_never_passes(self):
        base=lookup_for(m.MAIN)
        cases=[
            (m.DOMAIN,"A",{"ok":True,"aa":True,"rows":[{"type":"A","ttl":300,"value":"192.0.2.1"}]}),
            (m.DOMAIN,"A",{"ok":True,"aa":True,"rows":[{"type":"A","ttl":600,"value":m.MAIN}]}),
            (m.DOMAIN,"A",{"ok":True,"aa":False,"rows":[{"type":"A","ttl":300,"value":m.MAIN}]}),
            (m.DOMAIN,"SVCB",{"ok":True,"aa":True,"rows":[{"type":"SVCB","ttl":300,"value":"1 fixture.invalid."}]}),
            ("pay."+m.DOMAIN,"CNAME",{"ok":False,"reason":"dns_probe_failed"}),
            ("pay."+m.DOMAIN,"CNAME",{"ok":True,"aa":True,"rows":[{"type":"CNAME","ttl":300,"value":"fixture.invalid."}]}),
        ]
        for wanted_name,wanted_kind,answer in cases:
            with self.subTest(name=wanted_name,kind=wanted_kind,answer=answer):
                def lookup(name,kind,ns=None):
                    if (name,kind,ns)==(wanted_name,wanted_kind,m.pub.NS[1]):
                        return answer
                    return base(name,kind,ns)
                r=m.public_check(m.MAIN,lookup)
                self.assertFalse(r["authorities_confirmed"])
                self.assertTrue(r["recursive_confirmed"])
                self.assertFalse(r["public_confirmed"])
if __name__=="__main__":unittest.main()
