import json
import unittest
from reserve_failover_deploy import check_report,FLAGS

class Tests(unittest.TestCase):
    def test_acceptance_requires_all_flags_and_no_side_effects(self):
        r={k:True for k in FLAGS}
        r.update({"liveRoutingChanged":False,"realPayments":0,"realMessages":0})
        check_report({"statusCode":200,"body":json.dumps(r)})
        for patch in ({"cleanup":False},{"realPayments":1},{"realMessages":1},{"liveRoutingChanged":True},{"duplicateRejected":False}):
            with self.assertRaises(SystemExit):
                check_report({"statusCode":200,"body":json.dumps({**r,**patch})})
