import unittest
from unittest.mock import Mock
from reserve_native_max_deploy import original_snapshot, run_attachment

PRIMARY="https://тайга-корм.рф/api/max/webhook"
ORIGINAL={"primary":PRIMARY,"types":["bot_started","message_callback","message_created"]}
SECRET="synthetic-primary-secret"

def preflight(attached=False):
    return {"ok":True,"original":ORIGINAL,"alreadyAttached":attached}

def attached(**overrides):
    return {"ok":True,"primaryPreserved":True,"manualRegistered":True,"alreadyAttached":False,
            "attempted":True,"rolledBack":False,"rollbackRequired":False,"modeChanged":False,
            "realPayments":0,"realMessages":0,"stage":"done",**overrides}

class NativeMaxDeployTests(unittest.TestCase):
    def run_attach(self,invoke,sleep=lambda _:None,report=lambda _:None,attempts=2):
        return run_attachment(invoke,SECRET,sleep=sleep,report=report,attempts=attempts)

    def test_exact_preflight_attach_and_independent_readback(self):
        inv=Mock(side_effect=[preflight(),attached(),preflight(True)])
        result=self.run_attach(inv)
        self.assertTrue(result["ok"])
        self.assertEqual([x.args[0]["action"] for x in inv.call_args_list],
                         ["reserve-native-max-preflight","reserve-native-max-attach","reserve-native-max-preflight"])
        self.assertEqual(inv.call_args_list[1].args[0]["original"],ORIGINAL)

    def test_existing_subscription_no_write(self):
        inv=Mock(return_value=preflight(True))
        self.assertTrue(self.run_attach(inv)["alreadyAttached"])
        inv.assert_called_once_with({"action":"reserve-native-max-preflight","primarySecret":SECRET})

    def test_failed_preflight_no_write(self):
        inv=Mock(side_effect=SystemExit("preflight failed"))
        with self.assertRaisesRegex(SystemExit,"no subscriptions changed"):
            self.run_attach(inv)
        self.assertEqual(inv.call_count,2)
        self.assertTrue(all(c.args[0]["action"]=="reserve-native-max-preflight" for c in inv.call_args_list))

    def test_rejected_before_mutation_does_not_restore_stale_snapshot(self):
        inv=Mock(side_effect=[preflight(),attached(ok=False,attempted=False,manualRegistered=False)])
        with self.assertRaisesRegex(SystemExit,"before mutation"):
            self.run_attach(inv)
        self.assertEqual(inv.call_count,2)

    def test_rejected_after_mutation_restores_exact_original(self):
        inv=Mock(side_effect=[preflight(),attached(ok=False,manualRegistered=False,rollbackRequired=True),
                             {"ok":True,"primaryPreserved":True,"manualRegistered":False}])
        with self.assertRaisesRegex(SystemExit,"original configuration restored"):
            self.run_attach(inv)
        self.assertEqual(inv.call_args.args[0],{"action":"reserve-native-max-restore","primarySecret":SECRET,"original":ORIGINAL})

    def test_ambiguous_invocation_waits_before_exact_recovery(self):
        sleep=Mock()
        inv=Mock(side_effect=[preflight(),SystemExit("transport timeout"),
                              {"ok":True,"primaryPreserved":True,"manualRegistered":False}])
        with self.assertRaisesRegex(SystemExit,"original configuration restored"):
            self.run_attach(inv,sleep=sleep)
        sleep.assert_called_once_with(125)
        self.assertEqual(inv.call_args.args[0]["action"],"reserve-native-max-restore")

    def test_readback_failure_rolls_back(self):
        inv=Mock(side_effect=[preflight(),attached(),preflight(),
                             {"ok":True,"primaryPreserved":True,"manualRegistered":False}])
        with self.assertRaisesRegex(SystemExit,"original configuration restored"):
            self.run_attach(inv)
        self.assertEqual(inv.call_args.args[0]["action"],"reserve-native-max-restore")

    def test_failed_recovery_is_explicit_blocker(self):
        inv=Mock(side_effect=[preflight(),attached(ok=False,manualRegistered=False),
                             {},{},{}])
        with self.assertRaisesRegex(SystemExit,"MAX RECOVERY UNCONFIRMED"):
            self.run_attach(inv)
        self.assertEqual(inv.call_count,5)

    def test_reject_unknown_original_and_incomplete_event_types(self):
        for original in [{"primary":"https://unknown.example/hook","types":None},
                         {"primary":PRIMARY,"types":["message_created"]},
                         {"primary":PRIMARY,"types":["message_created","bot_started","message_callback"]}]:
            with self.assertRaises(SystemExit):
                original_snapshot({"ok":True,"original":original,"alreadyAttached":False})
