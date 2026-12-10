import datetime as dt
import unittest
from reserve_monitor_trial import finite_cron,same_schedule,evidence,matches,PURPOSE,FOLDER,CALLER_ID

class Tests(unittest.TestCase):
    def test_finite_cron_no_recurring_or_wildcard(self):
        for now in (dt.datetime(2026,12,10,19,53,tzinfo=dt.timezone.utc),dt.datetime(2026,12,31,23,58,tzinfo=dt.timezone.utc),dt.datetime(2026,12,10,19,0,tzinfo=dt.timezone.utc)):
            c=finite_cron(now)
            self.assertTrue(same_schedule(c,c))
            self.assertFalse(same_schedule("* * * * ? *",c))
            self.assertNotIn("*",c)
        self.assertTrue(same_schedule("1-15 19 10 12 ? 2026","1,2,3,4,5,6,7,8,9,10,11,12,13,14,15 19 10 12 ? 2026"))

    def test_exact_timer_target_and_finite_schedule(self):
        rule={"timer":{"cronExpression":"1,2,3 19 10 12 ? 2026","payload":"trial","invokeFunction":{"functionId":"a"*20,"functionTag":"tag","serviceAccountId":CALLER_ID}}}
        t={"name":"trial","folderId":FOLDER,"id":"b"*20,"labels":{"purpose":PURPOSE},"rule":rule,"status":"ACTIVE"}
        self.assertTrue(matches(t,"trial",rule))
        self.assertFalse(matches({**t,"status":"PAUSED"},"trial",rule))
        self.assertTrue(matches({**t,"status":"PAUSED"},"trial",rule,False))
        self.assertFalse(matches({**t,"name":"different"},"trial",rule))

    def test_three_real_fresh_samples_all_dependencies(self):
        now=1800000000000
        r={"observed":True,"triggerId":"a"*20,"consecutive":3,"at":now,"completedAt":now+1000,"slot":now//60000,"telemetryFresh":True,"main":"healthy","catalog":True,"maintenance":True,"form":True,"reserveReady":True}
        self.assertTrue(evidence(r,"a"*20,now+2000))
        for patch in ({"consecutive":2},{"triggerId":"b"*20},{"reserveReady":False},{"catalog":False},{"maintenance":False},{"telemetryFresh":False}):
            self.assertFalse(evidence({**r,**patch},"a"*20,now+2000))
