import unittest
from dns_incident_plan import BASE_GATES,ENTRY_GATES,ORIGIN,plan

class TestPlan(unittest.TestCase):
    def config(self,**changes):
        now=200000
        d=dict(main_ip="192.0.2.10",reserve_ip="192.0.2.20",root_a=["192.0.2.10"],root_extra=[],
            authorities_agree=True,ttl=300,gates={k:True for k in BASE_GATES+ENTRY_GATES},
            samples=[dict(at=now-70,origin=ORIGIN,main="down",reserve_ready=True),
                     dict(at=now,origin=ORIGIN,main="down",reserve_ready=True)],
            now=now,auto_enabled=True)
        d.update(changes);return d
    def test_enter(self):
        p=plan(**self.config())
        self.assertEqual(p["decision"],"enter_reserve")
        self.assertEqual(p["writes_performed"],0)
        self.assertEqual(p["steps"][1]["ipaddr"],"192.0.2.20")
        self.assertEqual(p["steps"][3]["content"],"192.0.2.10")
        self.assertTrue(p["steps"][3]["requires_target_verified"])
    def test_every_gate(self):
        for k in BASE_GATES+ENTRY_GATES:
            d=self.config();d["gates"][k]=False
            self.assertEqual(plan(**d)["decision"],"hold",k)
    def test_ambiguous_dns_or_disabled(self):
        for change in (dict(auto_enabled=False),dict(root_a=[]),dict(root_a=["192.0.2.10","192.0.2.20"]),
                       dict(root_a=["192.0.2.30"]),dict(root_extra=["AAAA"]),dict(authorities_agree=False),
                       dict(ttl=301),dict(reserve_ip="not-an-ip")):
            self.assertEqual(plan(**self.config(**change))["decision"],"hold")
    def test_samples(self):
        for change in (dict(origin="root"),dict(reserve_ready=False),dict(main="uncertain"),dict(at=199999)):
            d=self.config();d["samples"][0].update(change)
            self.assertEqual(plan(**d)["decision"],"hold")
        d=self.config();d["samples"]=d["samples"][-1:]
        self.assertEqual(plan(**d)["decision"],"hold")
    def test_restore_even_when_reserve_unready(self):
        d=self.config(root_a=["192.0.2.20"])
        for k in ENTRY_GATES:d["gates"][k]=False
        d["samples"]=[dict(at=d["now"]-i*60,origin=ORIGIN,main="healthy",reserve_ready=False) for i in [2,1,0]]
        self.assertEqual(plan(**d)["decision"],"restore_main")
        d["samples"]=d["samples"][-2:]
        self.assertEqual(plan(**d)["decision"],"hold")
if __name__=="__main__":
    unittest.main()
