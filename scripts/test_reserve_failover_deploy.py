import json
import unittest
from reserve_failover_deploy import check_report,FLAGS,deploy

class Tests(unittest.TestCase):
    def test_acceptance_requires_all_flags_and_no_side_effects(self):
        r={k:True for k in FLAGS}
        r.update({"liveRoutingChanged":False,"realPayments":0,"realMessages":0})
        check_report({"statusCode":200,"body":json.dumps(r)})
        for patch in ({"cleanup":False},{"realPayments":1},{"realMessages":1},{"liveRoutingChanged":True},{"duplicateRejected":False}):
            with self.assertRaises(SystemExit):
                check_report({"statusCode":200,"body":json.dumps({**r,**patch})})


    def test_push_cannot_allocate_an_isolated_cloud_version(self):
        for settings in ({"GITHUB_EVENT_NAME":"push"},{"GITHUB_EVENT_NAME":"workflow_dispatch"},{"GITHUB_EVENT_NAME":"push","RESERVE_CONTROL_CONFIRM":"RUN_ISOLATED_CONTROL_TRIAL"}):
            with self.assertRaises(SystemExit):
                deploy(lambda *a,**k:self.fail("Unexpected cloud request"),None,settings)
