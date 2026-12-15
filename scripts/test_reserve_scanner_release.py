import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from reserve_scanner_release import *

class Tests(unittest.TestCase):
    def test_destinations(self):
        self.assertEqual(destination("preview",REPAIR_TAG),PREVIEW_TAG)
        self.assertEqual(destination("enable",PREVIEW_TAG),SCANNER_TAG)
        self.assertEqual(destination("rollback",SCANNER_TAG),REPAIR_TAG)
        for action,tag in [("enable",REPAIR_TAG),("preview",SCANNER_TAG),("preview","$latest"),("other",REPAIR_TAG)]:
            with self.assertRaises(SystemExit):destination(action,tag)

    def test_env_keeps_timer_and_fiscal_settings(self):
        base={"RESERVE_MAINTENANCE_RELEASE":REPAIR_TAG,"EMERGENCY_SIGNING_KEY":"fixture","RESERVE_RUNTIME_DIGEST":"b"*64}
        for tag in (PREVIEW_TAG,SCANNER_TAG):
            env=release_env(base,tag,"a"*64)
            self.assertEqual(env["RESERVE_MAINTENANCE_RELEASE"],REPAIR_TAG)
            self.assertEqual(env["EMERGENCY_SIGNING_KEY"],"fixture")
            self.assertNotIn("RESERVE_RECEIPT_PHONE_ENABLED",env)
            self.assertNotIn("RESERVE_RECEIPT_CLEANUP_ENABLED",env)
            v={"environment":env,"description":"Integrated live reserve "+tag,"runtime":"nodejs22","entrypoint":"index.handler","serviceAccountId":RUNTIME}
            compatible(v,base,tag)
            with self.assertRaises(SystemExit):compatible({**v,"environment":{**env,"RESERVE_RECEIPT_PHONE_ENABLED":"1"}},base,tag)

    def test_preview_has_no_payment_token_or_email(self):
        common='Резервная оплата <form action="/pay"><select name="point"></select>'
        plain=common+'<input name="a" value="signed"><input name="email" type="email" required>'
        preview=common+'<input name="a" value="scanner-preview"><p>Проверка сканера — оплата недоступна</p><button id="reserve-qr-open"></button><button type="button" disabled>Тестирование без оплаты</button>'
        page_check(plain,REPAIR_TAG);page_check(plain,PREVIEW_TAG)
        page_check(preview,PREVIEW_TAG,True)
        page_check(plain+'<button id="reserve-qr-open"></button>',SCANNER_TAG)
        for html,tag,flag in [(preview,SCANNER_TAG,False),(plain,PREVIEW_TAG,True),(preview+'<input name="email">',PREVIEW_TAG,True),(plain+'<button id="reserve-qr-open"></button>',PREVIEW_TAG,False)]:
            with self.assertRaises(SystemExit):page_check(html,tag,flag)

    def test_source_bundle_is_exact_and_digest_independent_of_zip_order(self):
        with tempfile.TemporaryDirectory() as d:
            paths=[Path(d)/"one.zip",Path(d)/"two.zip"]
            for path,files in zip(paths,[sorted(FILES),sorted(FILES,reverse=True)]):
                with zipfile.ZipFile(path,"w") as z:
                    for name in files:z.writestr(name,name)
            self.assertEqual(digest(paths[0]),digest(paths[1]))
            with zipfile.ZipFile(paths[1],"a") as z:z.writestr("unexpected","fixture")
            with self.assertRaises(SystemExit):digest(paths[1])
