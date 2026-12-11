import unittest
from reserve_max_primary_migrate import run, source_snapshot, LEGACY

class MigrationTest(unittest.TestCase):
    def fixture(self,final,fail=False):
        calls=[]
        original={"primary":sorted(LEGACY)[0],"types":["bot_started","message_callback","message_created"]}
        def invoke(p):
            calls.append(p["action"])
            if p["action"]=="preflight":return {"ok":True,"already":False,"original":original}
            if p["action"]=="migrate":
                if fail:raise SystemExit("lost")
                return {"attempted":True}
            return final
        return calls,invoke
    def test_preflight_has_no_subscription_write(self):
        c,fn=self.fixture({})
        run(fn,"secret","preflight")
        self.assertEqual(c,["preflight"])
    def test_success_and_ambiguous_invocation_require_independent_readback(self):
        for fail in (False,True):
            c,fn=self.fixture({"ok":True,"target":True,"restored":False},fail)
            sleeps=[]
            run(fn,"secret","migrate",sleep=sleeps.append)
            self.assertEqual(c,["preflight","migrate","reconcile"])
            self.assertEqual(sleeps,[125] if fail else [])
    def test_restored_or_unconfirmed_never_success(self):
        for result in ({"ok":False,"target":False,"restored":True},{}):
            c,fn=self.fixture(result)
            with self.assertRaises(SystemExit):run(fn,"secret","migrate")
    def test_unknown_source_rejected(self):
        with self.assertRaises(SystemExit):source_snapshot({"ok":True,"already":False,"original":{"primary":"https://unknown.example/","types":None}})
