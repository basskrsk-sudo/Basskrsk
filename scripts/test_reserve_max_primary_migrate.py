import unittest
from reserve_max_primary_migrate import run, source_snapshot, LEGACY, ReadOnlyUnavailable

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

    def test_transient_preflight_retries_only_read_only_action(self):
        calls=[];sleeps=[]
        def invoke(p):
            calls.append(p["action"])
            if len(calls)<3:raise ReadOnlyUnavailable("timeout")
            return {"ok":True,"already":False,"original":{"primary":sorted(LEGACY)[0],"types":None}}
        run(invoke,"secret","preflight",sleep=sleeps.append)
        self.assertEqual(calls,["preflight"]*3)
        self.assertEqual(sleeps,[3,6])
    def test_persistent_preflight_never_calls_migrate(self):
        calls=[];sleeps=[]
        def invoke(p):
            calls.append(p["action"])
            raise ReadOnlyUnavailable("timeout")
        with self.assertRaisesRegex(SystemExit,"no subscription writes"):
            run(invoke,"secret","migrate",sleep=sleeps.append)
        self.assertEqual(calls,["preflight"]*4)
        self.assertEqual(sleeps,[3,6,9])
    def test_definitive_preflight_guard_is_not_retried(self):
        calls=[]
        def invoke(p):
            calls.append(p["action"])
            raise SystemExit("inventory_invalid")
        with self.assertRaises(SystemExit):
            run(invoke,"secret","migrate",sleep=lambda _:self.fail("unexpected retry"))
        self.assertEqual(calls,["preflight"])
    def test_explicit_no_mutation_never_reconciles_old_snapshot(self):
        calls=[]
        def invoke(p):
            calls.append(p["action"])
            if p["action"]=="preflight":return {"ok":True,"already":False,"original":{"primary":sorted(LEGACY)[0],"types":None}}
            return {"ok":False,"attempted":False,"stage":"new_receiver_unconfirmed"}
        with self.assertRaisesRegex(SystemExit,"no subscription writes"):
            run(invoke,"secret","migrate")
        self.assertEqual(calls,["preflight","migrate"])
