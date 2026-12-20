import unittest
from owner_pdf_bind_invoker import (bind,approved_run,FID,DEPLOY_RUN,ACCOUNT_NAME,
    ACCOUNTS,ROLE,NAME,TAG,FOLDER,FUNCTIONS,RM,ORG,TrialError,labels_for)
from owner_pdf_cloud_deploy import ENV
from analytics_pdf_cloud_trial import REPO,WORKFLOW,CloudHTTPError,MEMORY,TIMEOUT
SID="aje"+"s"*17
CID="b1g"+"c"*17
OID="bpf"+"o"*17
VID="d4e"+"v"*17
BIND={"roleId":ROLE,"subject":{"type":"serviceAccount","id":SID}}
DIRECT=FUNCTIONS+"/functions/"+FID
class Cloud:
    def __init__(self):
        self.rows=[];self.calls=[];self.public=False;self.ancestor=False
        self.missing=False;self.wrong=False;self.denied=False
    def __call__(self,url,data=None,method=None,label=None):
        self.calls.append((url,data,method))
        if url==DIRECT:return {"id":FID,"folderId":FOLDER,"name":NAME,
            "labels":labels_for("1" if self.wrong else DEPLOY_RUN)}
        if url.startswith(ACCOUNTS+"?"):return {"serviceAccounts":[] if self.missing else
            [{"id":SID,"folderId":FOLDER,"name":ACCOUNT_NAME}]}
        if url==ACCOUNTS+"/"+SID:return {"id":SID,"folderId":FOLDER,"name":ACCOUNT_NAME}
        if url==RM+"/folders/"+FOLDER:return {"id":FOLDER,"cloudId":CID}
        if url==RM+"/clouds/"+CID:return {"id":CID,"organizationId":OID}
        if ":listAccessBindings?" in url:
            if self.public:return {"accessBindings":[{"roleId":"viewer","subject":{"id":"allUsers","type":"system"}}]}
            return {"accessBindings":self.rows if url.startswith(DIRECT) else ([BIND] if self.ancestor else [])}
        if url.startswith(FUNCTIONS+"/versions:byTag?"):return {"id":VID,"functionId":FID,"status":"ACTIVE",
            "tags":[TAG],"environment":ENV,"runtime":"nodejs22","entrypoint":"index.handler",
            "resources":{"memory":MEMORY},"executionTimeout":TIMEOUT,"concurrency":"1","logOptions":{"disabled":True}}
        if url==DIRECT+":updateAccessBindings":
            if self.denied:raise CloudHTTPError(label,403)
            if data!={"accessBindingDeltas":[{"action":"ADD","accessBinding":BIND}]}:raise AssertionError()
            self.rows=[BIND]
            return {"done":True,"response":{}}
        raise AssertionError("Unexpected call")
    def writes(self):return [x for x in self.calls if x[1] is not None or x[2] is not None]
class Tests(unittest.TestCase):
    def test_exact_binding_one_write_and_idempotent(self):
        c=Cloud()
        self.assertTrue(bind(c)["directBindingVerified"])
        self.assertEqual(len(c.writes()),1)
        self.assertEqual(c.rows,[BIND])
        self.assertEqual(bind(c)["invokerAccountId"],SID)
        self.assertEqual(len(c.writes()),1)
    def test_fail_closed(self):
        for k in ("public","ancestor","missing","wrong"):
            c=Cloud();setattr(c,k,True)
            with self.assertRaises((TrialError,SystemExit)):bind(c)
            self.assertEqual(c.writes(),[])
        c=Cloud();c.rows=[{"roleId":"viewer","subject":BIND["subject"]}]
        with self.assertRaises(TrialError):bind(c)
        self.assertEqual(c.writes(),[])
    def test_denial_never_retried(self):
        c=Cloud();c.denied=True
        with self.assertRaisesRegex(TrialError,"HTTP 403"):bind(c)
        self.assertEqual(len(c.writes()),1)
        self.assertEqual(c.rows,[])
    def test_manual_main_only_and_exclusive_switch(self):
        env={"GITHUB_REPOSITORY":REPO,"GITHUB_REF":"refs/heads/main","GITHUB_WORKFLOW_REF":WORKFLOW,
             "GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_RUN_ATTEMPT":"1","GITHUB_RUN_ID":"123",
             "HM_PDF_TRIAL_CONFIRMED":"false","HM_OWNER_PDF_DEPLOY_CONFIRMED":"false",
             "HM_OWNER_PDF_BIND_CONFIRMED":"true"}
        approved_run(env)
        for k,v in [("GITHUB_RUN_ATTEMPT","2"),("HM_PDF_TRIAL_CONFIRMED","true"),
                    ("HM_OWNER_PDF_DEPLOY_CONFIRMED","true"),("HM_OWNER_PDF_BIND_CONFIRMED","false"),
                    ("GITHUB_REF","refs/heads/other")]:
            with self.assertRaises(TrialError):approved_run({**env,k:v})
if __name__=="__main__":unittest.main()
