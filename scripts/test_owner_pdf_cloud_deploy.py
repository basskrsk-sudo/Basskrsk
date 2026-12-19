import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from owner_pdf_cloud_deploy import (
    deploy, approved_run, NAME, FOLDER, FUNCTIONS,
    TAG, TrialError, labels_for, ENV,
)
from analytics_pdf_cloud_trial import REPO, WORKFLOW, QUOTA, CloudHTTPError, RM

FID="d4e"+"f"*17
VID="d4e"+"v"*17
CID="b1g"+"c"*17
OID="bpf"+"o"*17
PDF=b"%PDF-1.4\n"+b"x"*1300
FIXTURE={"action":"owner-month-v1","requestId":"fixture",
         "report":{"period":{"key":"2026-11"},"current":{"revenue":9000},
                   "points":[{"name":"Тестовая точка "+x} for x in "АБВ"]}}

class Cloud:
    def __init__(self):
        self.f=None;self.v=None;self.bindings=[];self.calls=[]
        self.full=False;self.public=False;self.bad=False;self.existing=False;self.denied=False
    def __call__(self,url,data=None,method=None,label=None):
        self.calls.append((url,data,method))
        if url==RM+"/folders/"+FOLDER:return {"id":FOLDER,"cloudId":CID}
        if url==RM+"/clouds/"+CID:return {"id":CID,"organizationId":OID}
        if ":listAccessBindings?" in url:
            if self.public:return {"accessBindings":[{"roleId":"viewer","subject":{"id":"allUsers","type":"system"}}]}
            return {"accessBindings":self.bindings} if url.startswith(FUNCTIONS) else {}
        if url.startswith(QUOTA+"?"):return {"quotaId":"serverless.functions.count","limit":10,"usage":10 if self.full else 8}
        if url.startswith(FUNCTIONS+"/functions?"):
            return {"functions":([{"id":FID,"name":NAME,"folderId":FOLDER}] if self.existing else [])+
                    ([self.f] if self.f else [])}
        if url==FUNCTIONS+"/functions" and data:
            if self.denied:raise CloudHTTPError(label,403)
            self.f={"id":FID,**data}
            return {"done":True,"response":self.f}
        if url==FUNCTIONS+"/functions/"+FID:
            if method=="DELETE":self.f=None;return {"done":True,"response":{}}
            return self.f
        if url==FUNCTIONS+"/versions" and data:
            self.v={"id":VID,"status":"ACTIVE","tags":[TAG],**data}
            return {"done":True,"response":self.v}
        if url.startswith(FUNCTIONS+"/versions:byTag?"):return self.v
        if url.startswith("https://functions.yandexcloud.net/"):
            return {"statusCode":200,"body":json.dumps({"ok":True,"synthetic":False,"requestId":data["requestId"],
                "period":"2026-11","pages":6,"bytes":len(PDF),
                "sha256":"bad" if self.bad else hashlib.sha256(PDF).hexdigest(),
                "pdfBase64":base64.b64encode(PDF).decode()})}
        raise AssertionError("Unexpected call")
    def writes(self):return [x for x in self.calls if x[1] is not None or x[2]=="DELETE"]

class Tests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.bundle=Path(tmp.name)/"bundle.zip";self.bundle.write_bytes(b"fixture")
        self.output=Path(tmp.name)/"out.pdf"
    def deploy(self,cloud,payload=FIXTURE):
        return deploy(cloud,self.bundle,payload,self.output,"123")
    def test_only_approved_manual_first_main_run(self):
        env={"GITHUB_REPOSITORY":REPO,"GITHUB_REF":"refs/heads/main","GITHUB_WORKFLOW_REF":WORKFLOW,
             "GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_RUN_ATTEMPT":"1","GITHUB_RUN_ID":"123",
             "HM_PDF_TRIAL_CONFIRMED":"false","HM_OWNER_PDF_DEPLOY_CONFIRMED":"true"}
        self.assertEqual(approved_run(env),"123")
        for k,v in [("HM_OWNER_PDF_DEPLOY_CONFIRMED","false"),("HM_PDF_TRIAL_CONFIRMED","true"),
                    ("GITHUB_RUN_ATTEMPT","2"),("GITHUB_REF","refs/heads/other")]:
            with self.assertRaises(TrialError):approved_run({**env,k:v})
    def test_new_private_function_no_iam_writes_one_test(self):
        c=Cloud()
        self.assertEqual(self.deploy(c),FID)
        self.assertEqual(c.f["labels"],labels_for("123"))
        self.assertEqual(c.bindings,[])
        self.assertEqual(c.v["environment"],ENV)
        self.assertNotIn("serviceAccountId",c.v)
        self.assertEqual(len(c.writes()),3)
        self.assertEqual(self.output.read_bytes(),PDF)
        self.assertFalse(any("/serviceAccounts" in x[0] or "keys" in x[0] or ":updateAccessBindings" in x[0] for x in c.calls))
        self.assertEqual(len([x for x in c.calls if x[0].startswith("https://functions.yandexcloud.net/")]),1)
    def test_public_quota_existing_resources_block_all_writes(self):
        for k in ("full","public","existing"):
            c=Cloud();setattr(c,k,True)
            with self.assertRaises(TrialError):self.deploy(c)
            self.assertEqual(c.writes(),[])
    def test_nonfixture_blocks_all_writes(self):
        c=Cloud()
        with self.assertRaises(TrialError):self.deploy(c,{**FIXTURE,"action":"real"})
        self.assertEqual(c.writes(),[])
    def test_failed_acceptance_cleans_only_new_resources(self):
        c=Cloud();c.bad=True
        with self.assertRaises(TrialError):self.deploy(c)
        self.assertIsNone(c.f)
        self.assertEqual([x[0] for x in c.calls if x[2]=="DELETE"],
                         [FUNCTIONS+"/functions/"+FID])
    def test_function_create_permission_denial_does_not_retry(self):
        c=Cloud();c.denied=True
        with self.assertRaises(TrialError):self.deploy(c)
        self.assertEqual(len(c.writes()),1)
        self.assertIsNone(c.f)
    def test_unexpected_direct_access_never_invokes_or_assigns_roles(self):
        c=Cloud();c.bindings=[{"roleId":"functions.functionInvoker","subject":{"id":"a"*20,"type":"serviceAccount"}}]
        with self.assertRaises(TrialError):self.deploy(c)
        self.assertIsNone(c.f)
        self.assertFalse(any(x[0].startswith("https://functions.yandexcloud.net/") or ":updateAccessBindings" in x[0] for x in c.calls))

if __name__=="__main__":unittest.main()
