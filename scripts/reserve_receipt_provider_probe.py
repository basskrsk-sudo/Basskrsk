"""Test-only YooKassa validation of the requested contactless receipt payload.

No live keys, cloud resource writes, real customers, payment confirmation,
notifications or journal writes. A successful creation is NOT receipt issuance.
"""
import base64
import hashlib
import json
import re
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from reserve_integrated_deploy import FID, isolated_target, run_identity, require
from reserve_rollout_preflight import version

SHOP = "1555370"
API = "https://api.yookassa.ru/v3/payments"
SOURCE = "hvostmarket_receipt_contact_probe_v1"
TAGS = ("test-purchase", "yookassa-check")
PARAMETERS = {"receipt", "receipt.customer", "receipt.customer.email", "receipt.customer.phone", "receipt.email", "receipt.phone", "customer", "email", "phone", "receipt.items"}
ERRORS = {"invalid_request", "invalid_parameter", "missing_parameter", "invalid_credentials", "forbidden", "too_many_requests", "internal_server_error"}


def test_credentials(get):
    rows = isolated_target(get)
    for tag in TAGS:
        matched = [r for r in rows if tag in r.get("tags", [])]
        require(len(matched) <= 1, "Ambiguous private test credential source")
        if not matched:
            continue
        v = version(get, FID, tag)
        require(v["id"] == matched[0]["id"] and not v.get("secrets"),
                "Private test source version changed")
        env = v["environment"]
        require(env.get("EMERGENCY_ENABLED") == "0" and env.get("EMERGENCY_EXPECT_TEST") == "1"
                and env.get("RESERVE_STAGE_ONLY") == "1"
                and (env.get("RESERVE_TEST_PURCHASE") == "1" or env.get("RESERVE_YOOKASSA_CHECK") == "1"),
                "Test credential source is not an approved disabled version")
        def alias(names):
            vals = {env.get(k) for k in names if isinstance(env.get(k), str) and env.get(k)}
            require(len(vals) == 1, "Missing or conflicting test credential")
            return vals.pop()
        shop = alias(("YOOKASSA_SHOP_ID", "YUKASSA_SHOP_ID", "EMERGENCY_SHOP_ID"))
        secret = alias(("YOOKASSA_SECRET_KEY", "YUKASSA_SECRET_KEY", "EMERGENCY_SECRET_KEY"))
        require(shop == SHOP and re.fullmatch(r"test_[A-Za-z0-9_-]+", secret),
                "Only approved test-shop credentials are allowed")
        return shop, secret
    raise SystemExit("No preserved private test-shop version; no payment requested")


def payload(run, with_email):
    require(re.fullmatch(r"integrated-[a-f0-9]{12}-[1-9]\d{0,19}-[1-9]\d{0,8}", run),
            "Invalid probe run")
    mode = "email_control" if with_email else "no_contact"
    receipt = {"items": [{"description": "TEST HvostMarket receipt", "quantity": "1.000",
        "amount": {"value": "1.00", "currency": "RUB"}, "vat_code": 1,
        "payment_subject": "commodity", "payment_mode": "full_payment"}]}
    if with_email:
        receipt["customer"] = {"email": "reserve-test@example.com"}
    return {"amount": {"value": "1.00", "currency": "RUB"}, "capture": True,
            "description": "TEST receipt contact probe",
            "confirmation": {"type": "redirect", "return_url": "https://pay." + "хвостмаркет.рф".encode("idna").decode("ascii") + "/", "enforce": True},
            "metadata": {"source": SOURCE, "run": run, "mode": mode}, "receipt": receipt}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def create_test_payment(shop, secret, body, key):
    # Revalidate the credential boundary at the only provider-write call.
    require(shop == SHOP and re.fullmatch(r"test_[A-Za-z0-9_-]+", secret)
            and body == payload(body["metadata"]["run"], body["metadata"]["mode"] == "email_control")
            and re.fullmatch(r"[a-f0-9]{64}", key), "Unexpected test request")
    headers = {"Authorization": "Basic " + base64.b64encode((shop + ":" + secret).encode()).decode(),
               "Content-Type": "application/json", "Accept": "application/json", "Idempotence-Key": key}
    request = urllib.request.Request(API, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=15) as response:
                status, raw = response.status, response.read(65537)
        except urllib.error.HTTPError as error:
            status, raw = error.code, error.read(65537)
        require(len(raw) <= 65536, "Oversized provider reply")
        result = json.loads(raw)
        require(isinstance(result, dict), "Unexpected provider reply")
        return status, result
    except (Exception, SystemExit):
        raise SystemExit("Test provider response unavailable or uncertain; no automatic retry") from None


def safe_result(status, obj, body):
    require(type(status) is int and isinstance(obj, dict), "Invalid test response")
    if 200 <= status < 300:
        require(obj.get("test") is True and str(obj.get("recipient", {}).get("account_id")) == SHOP
                and obj.get("amount") == body["amount"] and obj.get("status") == "pending"
                and obj.get("paid") is False
                and all(obj.get("metadata", {}).get(k) == v for k, v in body["metadata"].items()),
                "Unexpected payment result; no payment confirmation attempted")
        return {"result": "created_test_pending", "http": status}
    return {"result": "rejected_or_unavailable", "http": status,
            "code": obj.get("code") if obj.get("code") in ERRORS else "other",
            "parameter": obj.get("parameter") if obj.get("parameter") in PARAMETERS else "other"}


def probe(get, settings, create=create_test_payment):
    require(settings.get("GITHUB_REPOSITORY") == "basskrsk-sudo/Basskrsk"
            and settings.get("GITHUB_REF") == "refs/heads/main", "Unexpected probe caller")
    run = run_identity(settings)
    shop, secret = test_credentials(get)
    results = {}
    for mode, with_email in (("email_control", True), ("no_contact", False)):
        body = payload(run, with_email)
        key = hashlib.sha256((SOURCE + ":" + run + ":" + mode).encode()).hexdigest()
        status, obj = create(shop, secret, body, key)
        results[mode] = safe_result(status, obj, body)
        print("Receipt contact probe " + mode + ": " + json.dumps(results[mode], sort_keys=True), flush=True)
        if mode == "email_control" and results[mode]["result"] != "created_test_pending":
            print("Control failed; contactless result is not established", flush=True)
            return "inconclusive"
    # No confirmation is sent; these test-only pending payments expire normally.
    verdict = ("test_creation_accepted_not_fiscalized" if results["no_contact"]["result"] == "created_test_pending"
               else "contactless_not_accepted" if results["no_contact"]["http"] == 400
               else "inconclusive")
    print("Receipt contact probe verdict: " + verdict + "; no real payments, no fiscal issuance verified", flush=True)
    return verdict
