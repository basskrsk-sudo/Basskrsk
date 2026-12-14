"""One bounded public checkout smoke; never creates a purchase or payment.

Five sequential GETs maximum for storefront mode; two for static handoff mode.
No retries, redirects, cookies, credentials,
or raw response content in logs. The HTML markers establish the presence of
the UI fixes, not the backend release SHA. The synthetic health check does
not verify the payment provider. No load or failure-injection test on Amvera.
"""
import argparse
import json
from pathlib import Path
import re
import subprocess
import time
from urllib.request import Request, build_opener, HTTPRedirectHandler
from urllib.error import HTTPError, URLError
from urllib.parse import quote

ORIGIN = "https://xn--80adktilqfjfx.xn--p1ai"
PRIMARY = "https://tajga-basskrsk.msk1.amvera.tech"
PROBE_CODE = "TG-0000000000000-0000000000000000"
NATIVE_PAGE = "/pay.html?order=" + PROBE_CODE
DIRECT_PAGE = "/api/redirect-payment/" + PROBE_CODE + "/direct"
PRIMARY_ROUTES = ("/api/live", "/api/health", "/api/checkout-health")
MARKERS = {
    "validationMessage": 'id="checkout-step-error"',
    "groomerRaceGuard": "catalogGroomerState",
    "confirmedContextGuard": "function requireCatalogConfirmation(",
    "selectedCatalogPointPriority": "currentCatalogPointFilter || window._qrPointId",
}
TARGET = "мой zooland"
EXPECTED = "антонова татьяна александровна"
WRONG = "барсукова юлия"
MAX_BYTES = 2_000_000
HANDOFF_ASSET = re.compile(r'/payment-handoff\.js\?v=[A-Za-z0-9._-]{1,64}')
HANDOFF_REFERENCE = re.compile(r"""<script\b[^>]*\s+src=["\'](/payment-handoff\.js\?v=[A-Za-z0-9._-]{1,64})["\']""", re.I)

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def read(path, content_type, *, origin=ORIGIN):
    if origin == PRIMARY:
        if path not in PRIMARY_ROUTES:
            raise ValueError("unexpected primary path")
    elif origin == ORIGIN:
        if path not in ("/", "/api/live", "/api/checkout-health", "/api/points?view=storefront", "/pay.html", NATIVE_PAGE, DIRECT_PAGE) and not HANDOFF_ASSET.fullmatch(path) and not re.fullmatch(r"/api/points/[-A-Za-z0-9._~%]+/partners", path):
            raise ValueError("unexpected path")
    else:
        raise ValueError("unexpected origin")
    started = time.monotonic()
    report = {"http": None}
    try:
        req = Request(origin + path, headers={"Accept": content_type,
            "Cache-Control": "no-cache", "User-Agent": "HvostMarket-read-only-release-check/1.0"}, method="GET")
        opener = build_opener(NoRedirect())
        try:
            response = opener.open(req, timeout=8)
        except HTTPError as exc:
            if origin != ORIGIN or path != DIRECT_PAGE or exc.code != 409:
                raise
            response = exc
        with response:
            report["http"] = response.status
            if path in (NATIVE_PAGE, DIRECT_PAGE):
                directives = {v.strip().lower() for v in response.headers.get("Cache-Control", "").split(",")}
                report["privateNoStore"] = {"private", "no-store"}.issubset(directives)
                report["noReferrer"] = response.headers.get("Referrer-Policy", "").lower() == "no-referrer"
            accepted = ("application/javascript", "text/javascript") if content_type == "application/javascript" else (content_type,)
            if response.headers.get_content_type() not in accepted:
                return None, {**report, "reason": "content_type"}
            raw = response.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            return None, {**report, "reason": "response_size"}
        return raw.decode("utf-8"), {**report, "elapsedMs": round((time.monotonic() - started)*1000)}
    except HTTPError as exc:
        # A 503 is a real response, not proof of the cause or site-wide outage.
        return None, {"http": exc.code, "reason": "http_error"}
    except (TimeoutError, URLError, OSError, ValueError):
        return None, {**report, "reason": "transport_or_decode"}

def as_object(raw):
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else {}
    except (TypeError, ValueError):
        return {}

def normalize(value):
    return " ".join(str(value or "").casefold().split())

def check(get=read):
    report = {"readOnly": True, "paymentsCreated": 0, "maxRequests": 5,
        "backendRevisionVerified": False, "actualPaymentVerified": False}
    html, result = get("/", "text/html")
    report["storefront"] = result
    report["ui"] = {key: bool(html and marker in html) for key, marker in MARKERS.items()}
    raw, result = get("/api/live", "application/json")
    live = as_object(raw)
    report["live"] = {**result, "ok": live.get("status") == "ok" and result.get("http") == 200}
    # If the server cannot answer a trivial liveness request, avoid the
    # database-backed checks. Do not retry or apply pressure to an outage.
    if not report["live"]["ok"]:
        report["complete"] = False
        return report
    raw, result = get("/api/checkout-health", "application/json")
    health = as_object(raw)
    report["checkout"] = {**result, "ok": health.get("status") == "ok" and health.get("code") == "ok" and result.get("http") == 200}
    if not report["checkout"]["ok"]:
        report["complete"] = False
        return report
    raw, result = get("/api/points?view=storefront", "application/json")
    points = as_object(raw).get("points")
    matches = [p for p in points if isinstance(p, dict) and normalize(p.get("name")) == TARGET] if isinstance(points, list) else []
    report["directory"] = {**result, "targetMatches": len(matches)}
    if len(matches) != 1 or not isinstance(matches[0].get("id"), str) or not re.fullmatch(r"[-A-Za-z0-9._~]{1,128}", matches[0]["id"]):
        report["complete"] = False
        return report
    raw, result = get("/api/points/" + quote(matches[0]["id"], safe="") + "/partners", "application/json")
    advisors = as_object(raw)
    rows = advisors.get("partners")
    valid = isinstance(rows, list) and all(isinstance(p, dict) and isinstance(p.get("full_name"), str) and type(p.get("id")) is int for p in rows)
    default = [p for p in rows if p["id"] == advisors.get("default_partner_id")] if valid else []
    correct = len(default) == 1 and normalize(default[0]["full_name"]) == EXPECTED
    wrong = any(normalize(p["full_name"]).startswith(WRONG) for p in rows) if valid else False
    report["advisorSelection"] = {**result, "valid": valid,
        "count": len(rows) if valid else None,
        "expectedDefault": correct, "unexpectedOtherSalonAdvisor": wrong,
        "automaticSingle": advisors.get("default_source") == "auto_single"}
    report["complete"] = (report["storefront"].get("http") == 200 and all(report["ui"].values())
        and result.get("http") == 200 and valid and correct and not wrong)
    return report

def normalized_text(text):
    return text.replace("\r\n", "\n")


def render_expected_handoff(repo_root):
    """Render the expected public page using the actual server cache code.

    Static cache rewrites script versions to content hashes. Comparing served
    HTML to the literal source would incorrectly flag every valid release.
    This subprocess reads only local repository files and never starts HTTP.
    """
    script = """
const path = require('node:path');
const root = path.resolve(process.argv[1]);
const {createStaticCache} = require(path.join(root, 'server/static-cache.js'));
const pub = path.join(root, 'public');
createStaticCache(pub).responseAsync(path.join(pub, 'pay.html'),
  {url:'/pay.html', method:'GET', headers:{}}, 'text/html; charset=utf-8')
  .then(result => {
    if (result.status !== 200 || !Buffer.isBuffer(result.body)) process.exitCode = 1;
    else process.stdout.write(result.body);
  }).catch(() => { process.exitCode = 1; });
"""
    result = subprocess.run(["node", "-e", script, str(repo_root)],
                            capture_output=True, check=True, timeout=10)
    if len(result.stdout) > MAX_BYTES:
        raise ValueError("unexpected rendered page size")
    return result.stdout.decode("utf-8")


def check_handoff(expected_html, expected_js, get=read):
    """At most two static GETs; no order code, database probe, or payment."""
    report = {"readOnly": True, "paymentsCreated": 0, "maxRequests": 2,
              "backendRevisionVerified": False, "actualPaymentVerified": False,
              "complete": False}
    expected = HANDOFF_REFERENCE.findall(expected_html)
    if len(expected) != 1:
        report["reason"] = "invalid_repository_asset_reference"
        return report
    html, result = get("/pay.html", "text/html")
    same_html = isinstance(html, str) and normalized_text(html) == normalized_text(expected_html)
    report["paymentPage"] = {**result, "matchesRepository": same_html}
    if result.get("http") != 200 or not isinstance(html, str):
        return report
    matches = HANDOFF_REFERENCE.findall(html)
    if matches != expected:
        report["reason"] = "asset_reference_differs"
        return report
    js, result = get(expected[0], "application/javascript")
    same_js = isinstance(js, str) and normalized_text(js) == normalized_text(expected_js)
    report["paymentScript"] = {**result, "matchesRepository": same_js}
    report["complete"] = same_html and same_js and result.get("http") == 200
    return report


def render_expected_native(repo_root):
    # Fixed nonexistent timestamp, no DB, HTTP, or provider calls.
    script = """
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(process.argv[1]),code=process.argv[2];
const {renderHandoff,renderDirectPage}=require(path.join(root,'server/hosted-direct-payment.js'));
process.stdout.write(JSON.stringify({
  native:renderHandoff(fs.readFileSync(path.join(root,'public/pay.html'),'utf8'),code,null),
  direct:renderDirectPage(code,null)
}));
"""
    result = subprocess.run(["node", "-e", script, str(repo_root), PROBE_CODE],
                            capture_output=True, check=True, timeout=10)
    if len(result.stdout) > MAX_BYTES:
        raise ValueError("unexpected rendered page size")
    return json.loads(result.stdout)


def read_primary(path, kind):
    return read(path, kind, origin=PRIMARY)


def check_release(expected_html, expected_js, expected_native, get=read, primary=read_primary):
    # Seven GETs maximum; stop on a failed prerequisite. No real purchase.
    report = {"readOnly": True, "paymentsCreated": 0, "maxRequests": 7,
              "backendRevisionVerified": False, "actualPaymentVerified": False,
              "nativeRouteVerified": False, "complete": False}
    for path, key in zip(PRIMARY_ROUTES, ("live", "health", "checkout")):
        raw, response = primary(path, "application/json")
        obj = as_object(raw)
        ok = response.get("http") == 200 and obj.get("status") == "ok"
        if key == "health":
            checks = obj.get("checks")
            ok = ok and isinstance(checks, dict) and checks.get("database") == "ok" and checks.get("storage") == "ok"
        if key == "checkout":
            ok = ok and obj.get("code") == "ok"
        report[key] = {**response, "ok": ok}
        if key == "health":
            report[key]["timings"] = {k: obj[k] for k in ("probe_ms", "probe_sqlite_ms", "probe_storage_ms",
                "sqlite_probe_age_ms", "storage_probe_age_ms") if type(obj.get(k)) in (int,float) and 0 <= obj[k] <= 86_400_000}
        if not ok:
            return report
    report["staticHandoff"] = check_handoff(expected_html, expected_js, get)
    if not report["staticHandoff"]["complete"]:
        return report
    for route, key, status in ((NATIVE_PAGE, "native", 200), (DIRECT_PAGE, "direct", 409)):
        raw, response = get(route, "text/html")
        same = isinstance(raw,str) and normalized_text(raw) == normalized_text(expected_native[key])
        report[key] = {**response, "matchesRepository": same}
        if not (same and response.get("http") == status and response.get("privateNoStore") is True
                and response.get("noReferrer") is True):
            return report
    report["nativeRouteVerified"] = True
    report["complete"] = True
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Bounded read-only checkout checks")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--handoff", action="store_true")
    modes.add_argument("--release", action="store_true")
    args = parser.parse_args()
    if args.release:
        root = Path(__file__).resolve().parents[1]
        report = check_release(render_expected_handoff(root),
            (root / "public" / "payment-handoff.js").read_bytes().decode("utf-8"),
            render_expected_native(root))
        print("Live native checkout release: " + json.dumps(report, sort_keys=True), flush=True)
    elif args.handoff:
        root = Path(__file__).resolve().parents[1]
        public = root / "public"
        report = check_handoff(render_expected_handoff(root),
                               (public / "payment-handoff.js").read_bytes().decode("utf-8"))
        print("Live payment handoff: " + json.dumps(report, sort_keys=True), flush=True)
    else:
        report = check()
        print("Live checkout smoke: " + json.dumps(report, sort_keys=True), flush=True)
    # A missing marker or unavailable response is inconclusive, never an
    # assertion that a live checkout succeeded or money was collected.
    raise SystemExit(0 if report["complete"] else 1)
