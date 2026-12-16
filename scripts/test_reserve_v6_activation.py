import copy
import datetime as dt
import json
import unittest
from unittest.mock import patch
import reserve_auto_release as r
import reserve_v6_activation as v
from reserve_auto_stage import STAGE_PURPOSE
from reserve_rollout_preflight import FOLDER

CALLER="b"*20
SOURCE="a"*40
BASE=1800000000000

def state(at=BASE,**fields):
    return {"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,"reserveReady":True,"telemetryFresh":True,"healthy":6,"failures":0,"cadenceMinutes":3,"probeProfile":r.WARM_PROFILE,"sourceSha":SOURCE,"sampleAt":at,"observationMs":1400,"sampleProfile":r.WARM_PROFILE,"sampleMain":"healthy","sampleReserveReady":True,"warmFallback":False,"readiness":{"form":True,"catalog":True,"maintenance":True},"probeCodes":{"first":{"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"},"second":None},**fields}

def manual_state(**fields):
    value={"mode":"force_main","revision":8,"target":"main","main":"healthy","mainHealthy":True,
           "reserveReady":True,"catalog":True,"maintenance":True,
           "checks":{"live":"ok","health":"ok","checkout":"ok","reserve":"ok"},
           "probeCodes":{"live":"ok","health":"ok","checkout":"ok","reserve":"form_available"}}
    return {**value,**fields}

def timer(rule,status="PAUSED"):
    return {"id":r.LIVE_TRIGGER,"name":r.STAGE_NAME,"folderId":FOLDER,"labels":{"project":"hvostmarket","purpose":STAGE_PURPOSE},"status":status,"rule":rule}

class TestV6Activation(unittest.TestCase):
    def test_explicit_whole_account_review(self):
        for event,confirmation in (("push",r.WARM_CONFIRM),("workflow_dispatch",r.CONFIRM),("workflow_dispatch","")):
            with self.assertRaises(SystemExit):r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":r.WARM_CONFIRM}),"activate-v6")

    def test_finite_only_authorization_does_not_authorize_recurring(self):
        for event,confirmation in (("push",r.WARM_FINITE_CONFIRM),("workflow_dispatch",r.WARM_CONFIRM),("workflow_dispatch","")):
            with self.assertRaises(SystemExit):r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":"verify-v6-timer","AUTO_QR_CONFIRM":confirmation})
        self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"verify-v6-timer","AUTO_QR_CONFIRM":r.WARM_FINITE_CONFIRM}),"verify-v6-timer")
        with self.assertRaises(SystemExit):r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":r.WARM_FINITE_CONFIRM})

    def test_finite_only_restores_stopped_timer_never_promotes(self):
        from contextlib import ExitStack
        cron,slots=v.finite_schedule(dt.datetime(2026,12,15,12,0,tzinfo=dt.timezone.utc))
        before=r.staged_rule(r.FID,CALLER,"0 0 17 12 ? 2026")
        live={"timer":timer(before),"reports":[],"patches":[]}
        candidate={"id":"e"*20}
        def inventory(_):
            return ({},{},{},CALLER,"manual",live["timer"])
        def patch_timer(request,get,caller,rule,kind):
            self.assertEqual(kind,"finite3v6")
            live["patches"].append(kind)
            live["timer"]=timer(rule,"ACTIVE")
            return live["timer"]
        def request(url,body,label):
            self.assertTrue(url.endswith(":pause"))
            live["timer"]["status"]="PAUSED"
            return {}
        def restore(request,get,caller):
            live["timer"]=timer(before)
        def save(stage,**fields):
            live["reports"].append({"stage":stage,**fields})
        settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"verify-v6-timer","AUTO_QR_CONFIRM":r.WARM_FINITE_CONFIRM,"GITHUB_SHA":SOURCE}
        checked=[state(at) for at in slots]+[state(slots[-1])]
        with ExitStack() as stack:
            for name,value in (("inventory",inventory),("candidate",lambda _:candidate),("gateway_binding",lambda _:None),("warm_source",lambda *a:SOURCE),("patch_timer",patch_timer),("restore_timer",restore),("wait_timer",lambda *a,**k:live["timer"]),("manual_status",lambda _:manual_state()),("consistent_status",lambda *a,**k:state(None)),("verify_attached_activation",lambda *a:None)):
                stack.enter_context(patch.object(r,name,side_effect=value))
            stack.enter_context(patch.object(r,"read_status",side_effect=checked[:-1]))
            stack.enter_context(patch.object(r,"read_status_retry",return_value=checked[-1]))
            promote=stack.enter_context(patch.object(r,"change_gateway"))
            smoke=stack.enter_context(patch.object(r,"public_smoke"))
            stack.enter_context(patch.object(v,"verify_bundle",return_value="a"*64))
            stack.enter_context(patch.object(v,"stage",return_value=candidate))
            stack.enter_context(patch.object(v,"finite_schedule",return_value=(cron,slots)))
            stack.enter_context(patch.object(v,"wait_until"))
            stack.enter_context(patch.object(v.time,"sleep"))
            stack.enter_context(patch.object(v,"wait"))
            stack.enter_context(patch.object(v.time,"time",return_value=slots[0]/1000-40))
            v.activate(request,lambda _:live["timer"],settings,None,{},None,lambda:{"verified":True,"withinAutoCatalogLimit":True,"ageMinutes":1},save,{})
            promote.assert_not_called();smoke.assert_not_called()
        self.assertEqual(live["patches"],["finite3v6"])
        self.assertEqual(r.timer_kind(live["timer"],CALLER),"staged")
        self.assertEqual(live["timer"]["status"],"PAUSED")
        self.assertEqual(live["reports"][-1]["stage"],"v6_finite_verified_stopped")
        self.assertFalse(live["reports"][-1]["permanentMonitorEnabled"])

    def test_finite_exact_six_and_three_minute_schedule(self):
        for now in (dt.datetime(2026,12,15,12,0,tzinfo=dt.timezone.utc),dt.datetime(2026,12,15,23,48,tzinfo=dt.timezone.utc)):
            cron,slots=v.finite_schedule(now)
            self.assertEqual(len(slots),6)
            self.assertGreaterEqual(slots[0]-now.timestamp()*1000,360000)
            self.assertEqual([b-a for a,b in zip(slots,slots[1:])],[180000]*5)
            self.assertEqual(r.timer_kind(timer(v.finite_rule(CALLER,cron)),CALLER),"finite3v6")
            self.assertEqual(r.timer_kind(timer(r.live_rule(CALLER,3,r.WARM_PROFILE),"ACTIVE"),CALLER),"live3v6")
        for cron in ("*/3 * * * ? *","0,3,6,9,12,15 1 1 1 ? *","1,4,7,10,13,16 1 1 1 ? 2027","0,3,6,9,12,18 1 1 1 ? 2027"):
            self.assertIsNone(r.finite_warm_slots(cron))
        wrong=v.finite_rule(CALLER,v.finite_schedule(dt.datetime(2026,12,15,tzinfo=dt.timezone.utc))[0])
        wrong["timer"]["invokeFunction"]["functionTag"]="$latest"
        self.assertEqual(r.timer_kind(timer(wrong),CALLER),"unknown")
        self.assertFalse(r.every_three_minutes("1/3 * * * ? *"))

    def test_recurring_acceptance_after_full_propagation_window(self):
        # Run 71 acknowledged ACTIVE at 03:59:44 UTC, just 16 s
        # before the missed 04:00 slot. Neither 04:00 nor 04:03
        # qualifies after the provider's five-minute update window.
        active=int(dt.datetime(2026,12,16,3,59,44,tzinfo=dt.timezone.utc).timestamp()*1000)
        first,second=v.recurring_acceptance_slots(active)
        self.assertEqual(first,int(dt.datetime(2026,12,16,4,6,tzinfo=dt.timezone.utc).timestamp()*1000))
        self.assertEqual(second-first,v.STEP)
        for offset in (0,1,44000,60000,179999):
            at=BASE+offset
            first,second=v.recurring_acceptance_slots(at)
            self.assertGreaterEqual(first-at,300000)
            self.assertLess(first-at,300000+v.STEP)
            self.assertEqual(first%v.STEP,0)
            self.assertEqual(second-first,v.STEP)
        for bad in (None,0,-1,True,1.5):
            with self.assertRaises(SystemExit):v.recurring_acceptance_slots(bad)

    def test_recurring_activation_requires_two_exact_post_propagation_samples(self):
        from contextlib import ExitStack
        cron,slots=v.finite_schedule(dt.datetime(2026,12,16,3,34,tzinfo=dt.timezone.utc))
        active=slots[-1]+164000
        expected=v.recurring_acceptance_slots(active)
        for failed in (None,expected[0],expected[1]):
            with self.subTest(failed=failed):
                before=r.staged_rule(r.FID,CALLER,"0 0 17 12 ? 2026")
                live={"timer":timer(before),"route":"manual","reads":[],"reports":[]}
                candidate={"id":"e"*20}
                def inventory(_):
                    return ({},{},{},CALLER,live["route"],live["timer"])
                def patch_timer(request,get,caller,rule,kind):
                    live["timer"]=timer(rule,"ACTIVE")
                    return live["timer"]
                def request(url,body,label):
                    self.assertTrue(url.endswith(":pause"))
                    live["timer"]["status"]="PAUSED"
                    return {}
                def read_slot(request,guard,revision,source,slot,save):
                    guard()
                    live["reads"].append(slot)
                    if slot==failed:raise SystemExit("Expected real timer slot missing")
                    s=state(slot)
                    return s,v.sample_status(s,revision,source,slot)
                def save(stage,**fields):
                    live["reports"].append({"stage":stage,**fields})
                def promote(*args):
                    live["route"]="automatic"
                    return {}
                def rollback(*args):
                    live["timer"]=timer(before)
                    live["route"]="manual"
                settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":"activate-v6","AUTO_QR_CONFIRM":r.WARM_CONFIRM,"GITHUB_SHA":SOURCE}
                with ExitStack() as stack:
                    for name,value in (("inventory",inventory),("candidate",lambda _:candidate),("gateway_binding",lambda _:None),("warm_source",lambda *a:SOURCE),("patch_timer",patch_timer),("wait_timer",lambda *a,**k:live["timer"]),("manual_status",lambda _:manual_state()),("consistent_status",lambda *a,**k:state(expected[1]) if live["route"]=="automatic" else state(None)),("verify_attached_activation",lambda *a:None),("read_status_retry",lambda _:state(slots[-1])),("gateway_pair",lambda _:({},{},{},"automatic")),("change_gateway",promote),("restore_failed_activation",rollback),("public_smoke",lambda _:None)):
                        stack.enter_context(patch.object(r,name,side_effect=value))
                    stack.enter_context(patch.object(v,"verify_bundle",return_value="a"*64))
                    stack.enter_context(patch.object(v,"stage",return_value=candidate))
                    stack.enter_context(patch.object(v,"finite_schedule",return_value=(cron,slots)))
                    stack.enter_context(patch.object(v,"read_expected_slot",side_effect=read_slot))
                    stack.enter_context(patch.object(v.time,"sleep"))
                    stack.enter_context(patch.object(v,"wait"))
                    stack.enter_context(patch.object(v.time,"time",side_effect=[slots[0]/1000-40,active/1000]))
                    args=(request,lambda _:live["timer"],settings,None,{},None,lambda:{"verified":True,"withinAutoCatalogLimit":True,"ageMinutes":1},save,{})
                    if failed is None:v.activate(*args)
                    else:
                        with self.assertRaisesRegex(SystemExit,"Expected real timer slot missing"):v.activate(*args)
                stages=[x["stage"] for x in live["reports"]]
                self.assertEqual(live["reads"][:6],list(slots))
                self.assertEqual(live["reads"][6:],list(expected) if failed!=expected[0] else [expected[0]])
                transition=next(x for x in live["reports"] if x["stage"]=="v6_recurring_forced_main")
                self.assertEqual(transition["recurringAcceptanceSlots"],list(expected))
                self.assertFalse(transition["recurringDeliveryVerified"])
                self.assertTrue(all(x<expected[0] for x in transition["recurringWarmupSlots"]))
                if failed is None:
                    self.assertLess(stages.index("v6_recurring_delivery_verified"),stages.index("v6_promoting_independent_routes"))
                    self.assertEqual(live["route"],"automatic")
                else:
                    self.assertNotIn("v6_promoting_independent_routes",stages)
                    self.assertEqual(stages[-1],"v6_activation_failed_rolled_back")
                    self.assertEqual(live["timer"]["status"],"PAUSED")

    def test_staged_operation_review_required_and_historical_evidence_exact(self):
        for action in r.STAGED_V6_ACTIONS:
            for event,confirmation in (("push",r.WARM_CONFIRM),("workflow_dispatch",""),("workflow_dispatch",r.WARM_FINITE_CONFIRM)):
                with self.assertRaises(SystemExit):
                    r.authorize({"GITHUB_EVENT_NAME":event,"AUTO_QR_ACTION":action,"AUTO_QR_CONFIRM":confirmation})
            self.assertEqual(r.authorize({"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":action,"AUTO_QR_CONFIRM":r.WARM_CONFIRM}),action)
        rows=v.historical_finite_rows()
        self.assertEqual(v.RUN71_ID,49710738158)
        self.assertEqual(len(rows),6)
        self.assertEqual([x["slot"] for x in rows],list(range(29956542,29956558,3)))
        self.assertAlmostEqual(v.budget(rows)["projectedMonitorGiBHours"],4.323,places=3)

    def test_run77_accepted_only_under_reviewed_staged_limit(self):
        rows=[{"durationBeforeStateWriteMs":ms} for ms in (1821,3353)]
        old=v.budget(rows)
        reviewed=v.budget(rows,v.STAGED_MONITOR_COMPUTE_TARGET_GIB_HOURS)
        self.assertAlmostEqual(old["projectedMonitorGiBHours"],5.322,places=3)
        self.assertFalse(old["withinTarget"])
        self.assertEqual(reviewed["computeTargetGiBHours"],7)
        self.assertEqual(reviewed["timerObservationProjection"]["computeTargetGiBHours"],7)
        self.assertEqual(reviewed["projectedMonitorGiBHours"],old["projectedMonitorGiBHours"])
        self.assertTrue(reviewed["withinTarget"])
        self.assertFalse(v.budget([{"durationBeforeStateWriteMs":12000}],7)["withinTarget"])
        with self.assertRaises(SystemExit):v.budget(rows,8)

    def test_read_only_control_plane_transient_retry(self):
        label="Read-only QR release inspection"
        for code in (502,503,504):
            with patch.object(r.time,"sleep") as sleep:
                from unittest.mock import Mock
                request=Mock(side_effect=[SystemExit(f"{label}: HTTP {code}"),{"ok":True}])
                self.assertEqual(r.read_only_inspection(request,"fixed"),{"ok":True})
                self.assertEqual(request.call_count,2)
                self.assertEqual(request.call_args.kwargs,{"label":label})
                sleep.assert_called_once_with(2)
        from unittest.mock import Mock
        for code,expected in ((403,1),(404,1),(503,3)):
            request=Mock(side_effect=SystemExit(f"{label}: HTTP {code}"))
            with patch.object(r.time,"sleep"),self.assertRaises(SystemExit):
                r.read_only_inspection(request,"fixed")
            self.assertEqual(request.call_count,expected)

    def test_staged_operation_keeps_customer_routes_until_verified_promotion(self):
        from contextlib import ExitStack
        active=BASE+44000
        expected=v.recurring_acceptance_slots(active)
        for action,failed,wrong_version,over_budget in (
            ("start-v6-monitor",None,False,False),
            ("start-v6-monitor",expected[0],False,False),
            ("start-v6-monitor",None,True,False),
            ("start-v6-monitor",None,False,True),
            ("promote-v6-monitor",None,False,False),
            ("promote-v6-monitor",expected[1],False,False),
            ("promote-v6-monitor",None,False,True)):
            with self.subTest(action=action,failed=failed,wrong_version=wrong_version,over_budget=over_budget):
                start=action=="start-v6-monitor"
                before=r.staged_rule(r.FID,CALLER,"0 0 17 12 ? 2026")
                recurring=r.live_rule(CALLER,3,r.WARM_PROFILE)
                live={"timer":timer(before) if start else timer(recurring,"ACTIVE"),"route":"manual","reads":[],"reports":[]}
                candidate={"id":"e"*20 if wrong_version else v.RUN63_ID}
                def inventory(_):
                    return ({},{},{},CALLER,live["route"],live["timer"])
                def patch_timer(request,get,caller,rule,kind):
                    self.assertEqual(kind,"live3v6")
                    self.assertEqual(rule,recurring)
                    live["timer"]=timer(rule,"ACTIVE")
                    return live["timer"]
                def read_slot(request,guard,revision,source,slot,save):
                    guard()
                    live["reads"].append(slot)
                    if slot==failed:raise SystemExit("Expected real timer slot missing")
                    s=state(slot,sourceSha=v.RUN63_SOURCE,observationMs=15000 if over_budget else (1821 if slot==expected[0] else 3353))
                    return s,v.sample_status(s,revision,source,slot)
                def save(stage,**fields):
                    live["reports"].append({"stage":stage,**fields})
                def promote(*args):
                    self.assertEqual(live["reads"],list(expected))
                    live["route"]="automatic"
                    return {}
                def rollback(*args):
                    live["timer"]=timer(before)
                    live["route"]="manual"
                def consistent(*args,**kwargs):
                    return state(expected[1] if live["route"]=="automatic" else None,
                                 sourceSha=v.RUN63_SOURCE,observationMs=3353 if live["route"]=="automatic" else 1400)
                settings={"GITHUB_EVENT_NAME":"workflow_dispatch","AUTO_QR_ACTION":action,
                          "AUTO_QR_CONFIRM":r.WARM_CONFIRM,"GITHUB_SHA":SOURCE}
                with ExitStack() as stack:
                    for name,value in (("inventory",inventory),("candidate",lambda _:candidate),
                        ("gateway_binding",lambda _:None),("warm_source",lambda *a:v.RUN63_SOURCE),
                        ("manual_status",lambda _:manual_state()),("consistent_status",consistent),
                        ("verify_attached_activation",lambda *a:None),
                        ("read_status_retry",lambda _:state(expected[1],sourceSha=v.RUN63_SOURCE)),
                        ("gateway_pair",lambda _:({},{},{},"automatic")),("public_smoke",lambda _:None)):
                        stack.enter_context(patch.object(r,name,side_effect=value))
                    change=stack.enter_context(patch.object(r,"change_gateway",side_effect=promote))
                    stop=stack.enter_context(patch.object(r,"restore_failed_activation",side_effect=rollback))
                    patch_rule=stack.enter_context(patch.object(r,"patch_timer",side_effect=patch_timer))
                    publish=stack.enter_context(patch.object(v,"stage"))
                    stack.enter_context(patch.object(v,"read_expected_slot",side_effect=read_slot))
                    stack.enter_context(patch.object(v.time,"sleep"))
                    stack.enter_context(patch.object(v.time,"time",return_value=active/1000))
                    args=(None,lambda _:live["timer"],settings,{},None,
                        lambda:{"verified":True,"withinAutoCatalogLimit":True,"ageMinutes":1},save,{})
                    if failed is not None or wrong_version or over_budget:
                        with self.assertRaises(SystemExit):v.operate_verified_monitor(*args)
                    else:v.operate_verified_monitor(*args)
                    publish.assert_not_called()
                    if not start or wrong_version:patch_rule.assert_not_called()
                    else:patch_rule.assert_called_once()
                    if start or failed is not None or wrong_version or over_budget:change.assert_not_called()
                    else:change.assert_called_once()
                    if (start and failed is not None) or over_budget:stop.assert_called_once()
                    else:stop.assert_not_called()
                if wrong_version:self.assertEqual(live["reads"],[])
                elif failed==expected[0]:self.assertEqual(live["reads"],[expected[0]])
                else:self.assertEqual(live["reads"],list(expected))
                if failed is None and not wrong_version and not over_budget:
                    self.assertEqual(live["reports"][-1]["stage"],"v6_monitor_running_manual_gateway" if start else "v6_promoted_force_main")
                    self.assertFalse(live["reports"][-1]["automaticModeEnabled"])
                    self.assertEqual(live["timer"]["status"],"ACTIVE")
                elif (start and not wrong_version) or over_budget:
                    self.assertEqual(live["timer"]["status"],"PAUSED")

    def test_runtime_evidence_and_budget_fail_closed(self):
        good=state()
        with patch.object(r,"invoke",return_value={"statusCode":200,"body":json.dumps({"ok":True,"status":good})}):
            checked=r.read_status(None)
        row=v.sample_status(checked,8,SOURCE,BASE)
        self.assertEqual(row["durationBeforeStateWriteMs"],1400)
        for changes in ({"sampleAt":BASE-180000},{"revision":9},{"sourceSha":"c"*40},{"sampleReserveReady":False},{"warmFallback":True},{"telemetryFresh":False},{"sampleMain":"uncertain"}):
            with self.assertRaises(SystemExit):v.sample_status({**checked,**changes},8,SOURCE,BASE)
        rows={}
        v.remember(rows,row);v.remember(rows,row)
        self.assertEqual(len(rows),1)
        with self.assertRaises(SystemExit):v.remember(rows,{**row,"durationBeforeStateWriteMs":2000})
        self.assertTrue(v.budget([row]*6)["withinTarget"])
        self.assertFalse(v.budget([{**row,"durationBeforeStateWriteMs":12000}]*6)["withinTarget"])

    def test_incomplete_or_wrong_v6_diagnostics_rejected(self):
        for patch_fields in ({"sourceSha":"bad"},{"sampleProfile":"combined-v5"},{"probeCodes":{"first":{},"second":None}},{"sampleReserveReady":False},{"warmFallback":True},{"failures":3}):
            with patch.object(r,"invoke",return_value={"statusCode":200,"body":json.dumps({"ok":True,"status":state(**patch_fields)})}):
                with self.assertRaises(SystemExit):r.read_status(None)

    def test_readiness_preflight_recovers_only_after_two_clean_checks(self):
        bad=manual_state(main="down",mainHealthy=False,checks={"live":"ok","health":"down","checkout":"down","reserve":"ok"})
        good=manual_state()
        reports=[]
        with patch.object(r,"manual_status",side_effect=[bad,good,good]) as read,patch.object(v.time,"sleep") as sleep:
            result=v.confirm_manual_readiness(None,lambda:None,lambda stage,**fields:reports.append((stage,fields)))
            self.assertEqual(read.call_count,3)
            self.assertEqual(sleep.call_count,2)
        self.assertEqual(result,good)
        self.assertEqual(reports[-1][0],"v6_manual_readiness_confirmed")
        self.assertEqual(reports[-1][1]["manualReadinessAttempts"][0]["status"],bad)

    def test_readiness_preflight_fails_closed_for_persistent_or_inconsistent_results(self):
        bad=manual_state(reserveReady=False,maintenance=False)
        good=manual_state()
        # Once two consecutive clean checks are impossible within three
        # attempts, fail immediately instead of consuming another invocation.
        for sequence,expected_reads in (([bad,bad],2),([good,bad,bad],2),
            ([bad,good,bad],3),([good,manual_state(revision=9)],2),
            ([manual_state(mode="force_reserve",target="reserve")],1)):
            reports=[]
            with patch.object(r,"manual_status",side_effect=sequence) as read,patch.object(v.time,"sleep"):
                with self.assertRaises(SystemExit):
                    v.confirm_manual_readiness(None,lambda:None,lambda stage,**fields:reports.append((stage,fields)))
            self.assertEqual(read.call_count,expected_reads)
            self.assertNotIn("v6_manual_readiness_confirmed",[stage for stage,_ in reports])
        with patch.object(r,"manual_status",side_effect=SystemExit("Invalid manual status")) as read,patch.object(v.time,"sleep") as sleep:
            with self.assertRaises(SystemExit):v.confirm_manual_readiness(None,lambda:None,lambda *a,**k:None)
            self.assertEqual(read.call_count,1)
            sleep.assert_not_called()

    def test_exact_run63_runtime_reuse_only(self):
        with patch.object(r,"warm_source",return_value=v.RUN63_SOURCE):
            self.assertEqual(v.verified_source({"id":v.RUN63_ID},{},SOURCE),v.RUN63_SOURCE)
            with self.assertRaises(SystemExit):v.verified_source({"id":"f"*20},{},SOURCE)
        with patch.object(r,"warm_source",return_value=None):
            with self.assertRaises(SystemExit):v.verified_source({"id":v.RUN63_ID},{},SOURCE)

    def test_missing_and_previous_slot_retry_without_fabricating_evidence(self):
        reports=[]
        def save(stage,**fields):reports.append({"stage":stage,**fields})
        def guard():pass
        stale=state(None,telemetryFresh=False)
        old=state(BASE-180000)
        with patch.object(v,"wait_until"),patch.object(v.time,"time",return_value=(BASE+150000)/1000),patch.object(r,"read_status",side_effect=[stale,old,state(BASE+15000)]) as read:
            found,row=v.read_expected_slot(None,guard,8,SOURCE,BASE,save)
        self.assertEqual(read.call_count,3)
        self.assertEqual([x["slotRead"]["result"] for x in reports],["not_observed","previous_slot","expected_slot"])
        self.assertEqual(row["sampleAt"],BASE+15000)
        self.assertEqual(found["sourceSha"],SOURCE)

    def test_transient_read_retry_but_not_unready_wrong_source_or_future_slot(self):
        reports=[]
        def save(stage,**fields):reports.append({"stage":stage,**fields})
        with patch.object(v,"wait_until"),patch.object(v.time,"time",return_value=(BASE+150000)/1000),patch.object(r,"read_status",side_effect=[r.TransientPrivateStatus("http_503"),state(BASE)]) as read:
            v.read_expected_slot(None,lambda:None,8,SOURCE,BASE,save)
            self.assertEqual(read.call_count,2)
        for bad in (state(BASE,sampleReserveReady=False),state(BASE,sourceSha="c"*40),state(BASE+180000),state(BASE,revision=9)):
            with patch.object(v,"wait_until"),patch.object(v.time,"time",return_value=(BASE+150000)/1000),patch.object(r,"read_status",return_value=bad) as read:
                with self.assertRaises(SystemExit):v.read_expected_slot(None,lambda:None,8,SOURCE,BASE,save)
                self.assertEqual(read.call_count,1)

    def test_missing_slot_fails_and_reports_expected_timestamp(self):
        reports=[]
        with patch.object(v,"wait_until"),patch.object(v.time,"time",return_value=(BASE+150000)/1000),patch.object(r,"read_status",return_value=state(None,telemetryFresh=False)) as read:
            with self.assertRaisesRegex(SystemExit,"Expected real timer slot missing"):
                v.read_expected_slot(None,lambda:None,8,SOURCE,BASE,lambda stage,**fields:reports.append((stage,fields)))
            self.assertEqual(read.call_count,3)
        self.assertEqual(reports[-1],("v6_slot_unconfirmed",{"unconfirmedSlotAt":BASE,"realTimerDeliveryVerified":False}))
        with patch.object(v,"wait_until"),patch.object(v.time,"time",return_value=(BASE+176000)/1000),patch.object(r,"read_status") as read:
            with self.assertRaises(SystemExit):v.read_expected_slot(None,lambda:None,8,SOURCE,BASE,lambda *a,**k:None)
            read.assert_not_called()

    def test_bundle_missing_stops_before_publish(self):
        with self.assertRaises(SystemExit):v.verify_bundle(None)

    def test_runtime_shape_exact_and_legacy_compatible(self):
        from reserve_auto_stage import DESC_PREFIX
        from reserve_integrated_deploy import RUNTIME
        base={"RESERVE_MANUAL_ROUTER":"1","EMERGENCY_ENABLED":"0","EMERGENCY_EXPECT_TEST":"1"}
        env=r.warm_env(base,SOURCE)
        row={"functionId":r.FID,"id":"e"*20,"status":"ACTIVE","description":r.WARM_DESC+SOURCE,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME,"resources":{"memory":"268435456"},"executionTimeout":"60s","environment":env}
        self.assertEqual(r.warm_source(row,base),SOURCE)
        self.assertIsNone(r.warm_source({**row,"environment":{**env,"RESERVE_AUTO_CADENCE_MINUTES":"5"}},base))
        self.assertIsNone(r.warm_source({**row,"environment":{**env,"RESERVE_AUTO_REQUEST_PROBE":"1"}},base))

if __name__=="__main__":unittest.main()
