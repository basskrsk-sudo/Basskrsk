import unittest
from unittest.mock import Mock, patch
from reserve_native_max_deploy import original_snapshot, run_attachment, verify_parallel, FID, FUNCTIONS, CREATE_LABEL, tag_inventory, expired_test_tags, retire_one_expired_tag, create_native_version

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

    def test_transient_independent_readback_recovers_without_replaying_attach(self):
        sleep=Mock()
        inv=Mock(side_effect=[preflight(),attached(),SystemExit("temporary primary webhook failure"),
                             SystemExit("temporary MAX API failure"),preflight(True)])
        self.assertTrue(self.run_attach(inv,sleep=sleep)["ok"])
        self.assertEqual([x.args[0]["action"] for x in inv.call_args_list],
                         ["reserve-native-max-preflight","reserve-native-max-attach",
                          "reserve-native-max-preflight","reserve-native-max-preflight","reserve-native-max-preflight"])
        self.assertEqual([x.args[0] for x in sleep.call_args_list],[3,6])

    def test_all_independent_readbacks_unavailable_roll_back_once(self):
        sleep=Mock()
        inv=Mock(side_effect=[preflight(),attached(),*[SystemExit("transient") for _ in range(4)],
                             {"ok":True,"primaryPreserved":True,"manualRegistered":False}])
        with self.assertRaisesRegex(SystemExit,"original configuration restored"):
            self.run_attach(inv,sleep=sleep)
        self.assertEqual(inv.call_count,7)
        self.assertEqual(inv.call_args.args[0]["action"],"reserve-native-max-restore")
        self.assertEqual([x.args[0] for x in sleep.call_args_list],[3,6,9])

    def test_definitive_primary_mismatch_is_not_retried(self):
        inv=Mock(return_value={"ok":True,"original":{**ORIGINAL,"types":None},"alreadyAttached":True})
        sleep=Mock()
        with self.assertRaisesRegex(SystemExit,"readback mismatch"):
            verify_parallel(inv,SECRET,ORIGINAL,sleep=sleep,report=lambda _:None)
        inv.assert_called_once()
        sleep.assert_not_called()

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


class NativeTagQuotaTests(unittest.TestCase):
    NOW=1800000000000
    SHA="abcdef123456"
    def row(self,tag,vid,kind="control",expires=None):
        desc,flag,expiry={
            "control":("failover control","RESERVE_CONTROL_CANDIDATE","RESERVE_CONTROL_EXPIRES"),
            "integrated":("integrated","RESERVE_INTEGRATED_CANDIDATE","RESERVE_INTEGRATED_EXPIRES"),
            "minute-test":("actual minute monitor","RESERVE_MONITOR_TRIAL","RESERVE_MONITOR_EXPIRES"),
            "native-max-migrate":("native MAX migration","RESERVE_NATIVE_MAX_MIGRATE","RESERVE_NATIVE_MAX_EXPIRES")
        }[kind]
        return {"functionId":FID,"id":vid,"status":"ACTIVE","tags":[tag],
                "description":"Disabled checkout staging "+desc+" "+self.SHA,
                "environment":{"EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1","RESERVE_STAGE_ONLY":"1",
                    flag:"1",expiry:str(self.NOW-1200000 if expires is None else expires)}}

    def fixture(self):
        old=self.row("control-"+self.SHA+"-100-1","a"*20)
        newest=self.row("$latest","b"*20)
        return old,newest

    def test_only_exact_expired_single_use_tags_are_candidates(self):
        old,newest=self.fixture()
        for row in (newest,{**old,"tags":[old["tags"][0],"$latest"]},
                    {**old,"tags":["native-max-"+self.SHA+"-100-1"]},
                    {**old,"tags":["rollback"]},
                    {**old,"description":"Unexpected"},
                    {**old,"secrets":[{"id":"test"}]},
                    {**old,"environment":{**old["environment"],"EMERGENCY_ENABLED":"1"}},
                    {**old,"environment":{**old["environment"],"RESERVE_CONTROL_EXPIRES":str(self.NOW-1000)}}):
            self.assertEqual(expired_test_tags([row],self.NOW),[])
        self.assertEqual(expired_test_tags([old,newest],self.NOW),[(self.NOW-1200000,old["tags"][0],old["id"])])
        self.assertEqual(tag_inventory([old,newest])["$latest"],newest["id"])

    def test_retire_exact_tag_and_verify_readback(self):
        old,newest=self.fixture()
        rows=[old,newest]
        request=Mock(return_value={"done":True,"response":{}})
        with patch("reserve_native_max_deploy.inspect_staging",side_effect=[rows,[newest]]),patch("reserve_native_max_deploy.version",return_value=old):
            self.assertTrue(retire_one_expired_tag(request,None,rows,self.NOW))
        request.assert_called_once_with(FUNCTIONS+"/versions/"+old["id"]+":removeTag",{"tag":old["tags"][0]},label="Retire one expired isolated test tag")
        request.reset_mock()
        with patch("reserve_native_max_deploy.inspect_staging",return_value=[newest]):
            with self.assertRaises(SystemExit):
                retire_one_expired_tag(request,None,rows,self.NOW)
        request.assert_not_called()

    def test_only_explicit_429_retries_and_no_repeated_tag_cleanup(self):
        old,newest=self.fixture()
        newtag="native-max-"+self.SHA+"-200-1"
        request=Mock(side_effect=[SystemExit(CREATE_LABEL+": HTTP 429"),{"done":True,"response":{"id":"c"*20}}])
        with patch("reserve_native_max_deploy.inspect_staging",return_value=[old,newest]),patch("reserve_native_max_deploy.retire_one_expired_tag") as retire:
            self.assertEqual(create_native_version(request,None,{},newtag,sleep=lambda _:None)["id"],"c"*20)
            retire.assert_not_called()
        request=Mock(side_effect=SystemExit(CREATE_LABEL+": TimeoutError"))
        with patch("reserve_native_max_deploy.inspect_staging",return_value=[old,newest]):
            with self.assertRaises(SystemExit):
                create_native_version(request,None,{},newtag,sleep=lambda _:None)
        self.assertEqual(request.call_count,1)

    def test_quota_cleanup_once_then_retries_without_more_cleanup(self):
        old,newest=self.fixture()
        full=[old,newest]+[self.row("preserve-"+str(i),chr(99+i)*20) for i in range(8)]
        newtag="native-max-"+self.SHA+"-200-1"
        request=Mock(side_effect=[SystemExit(CREATE_LABEL+": HTTP 429"),SystemExit(CREATE_LABEL+": HTTP 429"),{"done":True,"response":{"id":"z"*20}}])
        with patch("reserve_native_max_deploy.inspect_staging",side_effect=[full,full[1:],full[1:]]),patch("reserve_native_max_deploy.retire_one_expired_tag",return_value=True) as retire:
            self.assertEqual(create_native_version(request,None,{},newtag,sleep=lambda _:None,clock=lambda:self.NOW/1000)["id"],"z"*20)
            retire.assert_called_once()

    def test_expired_migration_manager_only_exact_own_single_tag(self):
        row=self.row("native-max-migrate-"+self.SHA+"-100-1","c"*20,kind="native-max-migrate")
        self.assertEqual(expired_test_tags([row],self.NOW),[(self.NOW-1200000,row["tags"][0],row["id"])])
        for bad in ({**row,"tags":[row["tags"][0],"$latest"]},
                    {**row,"environment":{**row["environment"],"RESERVE_NATIVE_MAX_EXPIRES":str(self.NOW-599999)}},
                    {**row,"description":"Disabled checkout staging native MAX "+self.SHA},
                    {**row,"environment":{**row["environment"],"RESERVE_NATIVE_MAX_MIGRATE":"0"}}):
            self.assertEqual(expired_test_tags([bad],self.NOW),[])
