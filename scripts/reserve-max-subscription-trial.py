"""Bounded MAX test subscription. Never replace the primary on purpose.

Called only from the main-branch cloud session workflow. No logs contain
tokens, webhook secrets, update bodies or private recipient identifiers.
The original webhook must be verifiably recoverable before any mutation.
"""
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://platform-api2.max.ru"
def primary_url(host):
    return "https://" + host + "/api/max/webhook"

PRIMARY = primary_url("хвостмаркет.рф".encode("idna").decode("ascii"))
PRIMARY_URLS = frozenset(primary_url(host) for raw in
    ("хвостмаркет.рф", "тайга-корм.рф", "tajga-basskrsk.msk1.amvera.tech")
    for host in (raw, raw.encode("idna").decode("ascii")))

def known_primary(items):
    urls = set(items) & PRIMARY_URLS
    if len(urls) != 1:
        raise TrialError("expected_single_known_primary")
    return next(iter(urls))
RESERVE = "https://d5du01fdrtiekem612qo.xxg4zr82.apigw.yandexcloud.net/api/reserve-club/max-webhook"
REQUIRED = {"bot_started", "message_created", "message_callback"}
TEST_TYPES = ["message_callback"]

class TrialError(RuntimeError):
    pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def secret_ok(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9_-]{5,256}", value))

def snapshot(result):
    items = result.get("subscriptions") if isinstance(result, dict) else None
    if not isinstance(items, list) or len(items) > 20:
        raise TrialError("invalid_subscription_listing")
    out = {}
    for item in items:
        if not isinstance(item, dict):
            raise TrialError("invalid_subscription")
        url, types = item.get("url"), item.get("update_types")
        if not isinstance(url, str) or url in out:
            raise TrialError("duplicate_or_invalid_subscription")
        if types is not None and (not isinstance(types, list) or
            not all(isinstance(t, str) and re.fullmatch(r"[a-z_]{1,60}", t) for t in types)):
            raise TrialError("invalid_event_types")
        out[url] = tuple(sorted(set(types))) if types else None
    return out

def make_api(token, opener=None):
    if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,512}", token):
        raise TrialError("invalid_bot_token")
    opener = opener or urllib.request.build_opener(NoRedirect)
    def call(method, payload=None):
        if method not in ("GET", "POST", "DELETE"):
            raise TrialError("invalid_method")
        url = API + "/subscriptions"
        if method == "DELETE":
            if payload != {"url": RESERVE}:
                raise TrialError("refusing_non_test_unsubscribe")
            url += "?" + urllib.parse.urlencode(payload)
            payload = None
        if method == "POST" and (not isinstance(payload, dict) or
                                  payload.get("url") not in PRIMARY_URLS | {RESERVE}):
            raise TrialError("refusing_unknown_subscription")
        headers = {"Authorization": token, "Accept": "application/json"}
        data = None
        if payload is not None:
            data = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        try:
            with opener.open(urllib.request.Request(url, data=data, headers=headers, method=method), timeout=12) as response:
                raw = response.read(100001)
            if len(raw) > 100000:
                raise TrialError("oversized_api_response")
            obj = json.loads(raw)
            if not isinstance(obj, dict):
                raise TrialError("invalid_api_response")
            return obj
        except urllib.error.HTTPError as error:
            raise TrialError("max_http_" + str(error.code)) from None
        except TrialError:
            raise
        except Exception:
            raise TrialError("max_request_unconfirmed") from None
    return call

def primary_responds(secret, primary=PRIMARY, opener=None):
    """Authenticated no-op at the exact allowlisted registered origin."""
    if not secret_ok(secret) or primary not in PRIMARY_URLS:
        return False
    opener = opener or urllib.request.build_opener(NoRedirect)
    try:
        host = urllib.parse.urlsplit(primary).hostname
        target = primary_url(host.encode("idna").decode("ascii"))
        req = urllib.request.Request(target,
            data=b'{"update_type":"reserve_subscription_preflight_noop"}',
            headers={"X-Max-Bot-Api-Secret": secret, "Content-Type": "application/json"},
            method="POST")
        with opener.open(req, timeout=12) as response:
            raw = response.read(2049)
            return response.status == 200 and len(raw) <= 2048 and json.loads(raw).get("ok") is True
    except Exception:
        return False

def preflight(api, main_secret, verify_primary=primary_responds):
    if not secret_ok(main_secret):
        raise TrialError("rollback_secret_missing")
    before = snapshot(api("GET"))
    primary = known_primary(before)
    if set(before) != {primary}:
        raise TrialError("expected_single_known_primary")
    types = before[primary]
    if types is not None and not REQUIRED.issubset(types):
        raise TrialError("primary_events_missing")
    if not verify_primary(main_secret, primary):
        raise TrialError("primary_rollback_secret_not_verified")
    return before

def restore(api, before, main_secret, verify_primary):
    """Do not delete any URL except the exact reserve trial URL.
    Restore the original if the provider removed it when adding the trial.
    Never touch an unexpected third subscription.
    """
    primary = known_primary(before)
    if set(before) != {primary}:
        raise TrialError("expected_single_known_primary")
    current = snapshot(api("GET"))
    if set(current) - {primary, RESERVE}:
        raise TrialError("unexpected_other_subscriptions")
    if primary not in current:
        payload = {"url": primary, "secret": main_secret}
        if before[primary] is not None:
            payload["update_types"] = list(before[primary])
        if api("POST", payload).get("success") is not True:
            raise TrialError("primary_restore_not_confirmed")
        current = snapshot(api("GET"))
    if primary not in current or current[primary] != before[primary] or not verify_primary(main_secret, primary):
        raise TrialError("primary_restore_not_verified")
    if RESERVE in current:
        if api("DELETE", {"url": RESERVE}).get("success") is not True:
            raise TrialError("test_unsubscribe_not_confirmed")
    if snapshot(api("GET")) != before or not verify_primary(main_secret, primary):
        raise TrialError("original_subscription_state_not_restored")

def run_trial(api, main_secret, reserve_secret, start_preview, status, *,
              verify_primary=primary_responds, clock=time.monotonic,
              sleep=time.sleep, report=print, duration=120):
    if not secret_ok(reserve_secret) or reserve_secret == main_secret:
        raise TrialError("invalid_or_reused_test_secret")
    if not 15 <= duration <= 180:
        raise TrialError("invalid_trial_duration")
    before = preflight(api, main_secret, verify_primary)
    primary = known_primary(before)
    report("Primary subscription and rollback secret verified")
    terminal = None
    try:
        # Even if the POST result is ambiguous, finally checks the list.
        if api("POST", {"url": RESERVE, "update_types": TEST_TYPES, "secret": reserve_secret}).get("success") is not True:
            raise TrialError("test_subscription_not_confirmed")
        after = snapshot(api("GET"))
        expected = {**before, RESERVE: tuple(TEST_TYPES)}
        if after != expected or not verify_primary(main_secret, primary):
            raise TrialError("parallel_subscription_not_verified")
        report("Both subscriptions verified; callback-only trial")
        if start_preview().get("preview") is not True:
            raise TrialError("private_preview_not_confirmed")
        report("Synthetic preview sent to moderator only; press approve or reject in MAX")
        deadline = clock() + duration
        while clock() < deadline:
            value = status()
            if value.get("state") in ("approved", "rejected") and value.get("version") == 1:
                terminal = value["state"]
                break
            if value.get("state") != "pending" or value.get("version") != 0:
                raise TrialError("unexpected_test_draft_state")
            sleep(min(5, max(0, deadline - clock())))
        if terminal is None:
            raise TrialError("no_native_callback_observed")
        report("Native MAX callback persisted: " + terminal)
    finally:
        restore(api, before, main_secret, verify_primary)
        report("Original subscription restored and test subscription removed")
    return terminal

def detach(api, main_secret, verify_primary=primary_responds):
    """Emergency cleanup if a runner was interrupted. Fail closed if main is missing."""
    if not secret_ok(main_secret):
        raise TrialError("rollback_secret_missing")
    before = snapshot(api("GET"))
    primary = known_primary(before)
    if set(before) - {primary, RESERVE}:
        raise TrialError("unexpected_other_subscriptions")
    if not verify_primary(main_secret, primary):
        raise TrialError("primary_not_verified_manual_recovery_required")
    expected = {primary: before[primary]}
    restore(api, expected, main_secret, verify_primary)
    return True
