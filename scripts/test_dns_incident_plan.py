import unittest
from dns_incident_plan import BASE_GATES,ENTRY_GATES,ORIGIN,plan

class TestPlan(unittest.TestCase):
    def config(self,**changes):
        now=200000
        d=dict(main_ip="192.0.2.10",reserve_ip="192.0.2.20",root_a=["192.0.2.10"],root_extra=[],
            authorities_agree=True,ttl=300,gates={k:True for k in BASE_GATES+ENTRY_GATES},
            samples=[dict(at=now-70,origin=ORIGIN,main="down",reserve_ready=True),
                     dict(at=now,origin=ORIGIN,main="down",reserve_ready=True)],
            now=now,auto_enabled=True,revision=4,publication_revision=4,
            record_id="exact-apex-a",zone_state="active",routing_absent=True)
        d.update(changes);return d
    def test_enter(self):
        p=plan(**self.config())
        self.assertEqual(p["decision"],"enter_reserve")
        self.assertEqual(p["writes_performed"],0)
        self.assertEqual(p["preview_tool"],"preview_dns_changes")
        self.assertEqual(p["preview_arguments"],{"zone":"xn--80adktilqfjfx.xn--p1ai","revision":4,
            "remove_ids":["exact-apex-a"],"add":[{"name":"@","type":"A","ttl":300,"value":"192.0.2.20"}]})
        self.assertFalse(p["apply_allowed"])
        self.assertTrue(p["requires_operator_approval"])
        self.assertNotIn("steps",p)
    def test_every_gate(self):
        for k in BASE_GATES+ENTRY_GATES:
            d=self.config();d["gates"][k]=False
            self.assertEqual(plan(**d)["decision"],"hold",k)
    def test_ambiguous_dns_or_disabled(self):
        for change in (dict(auto_enabled=False),dict(root_a=[]),dict(root_a=["192.0.2.10","192.0.2.20"]),
                       dict(root_a=["192.0.2.30"]),dict(root_extra=["AAAA"]),dict(authorities_agree=False),
                       dict(ttl=301),dict(reserve_ip="not-an-ip")):
            self.assertEqual(plan(**self.config(**change))["decision"],"hold")
    def test_host67_zone_guard(self):
        for change in (dict(revision=None),dict(publication_revision=3),dict(revision=True),
                       dict(zone_state="syncing"),dict(record_id=None),dict(record_id="*"),
                       dict(record_id=True),dict(routing_absent=False)):
            self.assertEqual(plan(**self.config(**change))["reason"],"host67_revision_or_record_unverified")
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
        result=plan(**d)
        self.assertEqual(result["decision"],"restore_main")
        self.assertEqual(result["preview_arguments"]["add"][0]["value"],d["main_ip"])
        self.assertFalse(result["apply_allowed"])
        d["samples"]=d["samples"][-2:]
        self.assertEqual(plan(**d)["decision"],"hold")
if __name__=="__main__":
    unittest.main()
