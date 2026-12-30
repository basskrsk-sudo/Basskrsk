"""Read the published Host67 router or incident candidate, then exercise it in an isolated Chromium.
Only fixed synthetic GET paths on the existing free static site are retrieved.
No MCP secret, Yandex, Amvera, DNS changes, payment requests, or actual
browser egress to other hosts. A real Chromium enforces the served CSP.
"""
import http.client
import importlib.util
import json
import shutil
import ssl
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

SPEC = importlib.util.spec_from_file_location("host67_probe", Path(__file__).with_name("host67-free-probe.py"))
P = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(P)
ORIGIN = "https://" + P.HOST
CASES = (
    ("home", "/", "Главная страница", "Основной магазин:", True),
    ("legacy", "/?ref=TEST&product=TEST", "Товарный QR", "Независимый QR-шлюз:", True),
    ("path", "/p/TEST/TEST", "Товарный QR", "Независимый QR-шлюз:", True),
    ("tracking", "/p/TEST/TEST?utm_source=qr_test", "Товарный QR", "Независимый QR-шлюз:", True),
    ("return", "/p/TEST/TEST?payment_return=TEST", "Только основной сайт", "Только основной магазин;", True),
    ("duplicate", "/?ref=TEST&ref=OTHER&product=TEST", "Некорректная ссылка", "Переход запрещён", False),
    ("api", "/api/yookassa-webhook", "API / вебхук", "Требуется сервер Amvera;", False),
)

def require(condition, label):
    if not condition:
        raise AssertionError(label)

def record(**values):
    print("HOST67 BROWSER: " + json.dumps(values, ensure_ascii=False), flush=True)

def get_fixture(path, expected, is_html):
    # Fixed hostname, no cookies/auth, no redirects and bounded response.
    c = http.client.HTTPSConnection(P.HOST, timeout=12, context=ssl.create_default_context())
    try:
        c.request("GET", path, headers={"Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": "HM-static-browser-audit/1"})
        r = c.getresponse()
        require(r.status == 200 and not r.getheader("Location"), "public_http")
        require(r.getheader("Content-Encoding", "identity").lower() == "identity", "public_encoding")
        body = r.read(128 * 1024 + 1)
        require(len(body) <= 128 * 1024, "public_size")
        if is_html:
            require(P.html_match_kind(body, expected) == "known_provider_insertion", "expected_pinned_provider_html")
        else:
            require(body == expected, "expected_asset_bytes")
        # Carry the actual security-relevant response headers into Chromium.
        # Drop transfer/content length/encoding headers because route.fulfill
        # serves the already retrieved bytes. Preserve all CSP policies.
        headers = {}
        for k, v in r.getheaders():
            k = k.lower()
            if k in {"content-type", "content-security-policy", "content-security-policy-report-only",
                     "referrer-policy", "x-content-type-options", "x-frame-options", "permissions-policy",
                     "cross-origin-resource-policy", "cross-origin-opener-policy", "cross-origin-embedder-policy"}:
                if k in headers:
                    if k.startswith("content-security-policy"):
                        headers[k] += ", " + v
                    else:
                        require(headers[k] == v, "ambiguous_response_header")
                else:
                    headers[k] = v
        require("content-type" in headers, "missing_content_type")
        return {"status": 200, "headers": headers, "body": body}
    finally:
        c.close()

INCIDENT_CASES = (
    ("home", "/", "Основной магазин временно недоступен. Не повторяйте начатую оплату."),
    ("legacy", "/?ref=TEST&product=TEST", "Товарный QR распознан. Переход на резерв пока не включён."),
    ("path", "/p/TEST/TEST", "Товарный QR распознан. Переход на резерв пока не включён."),
    ("tracking", "/p/TEST/TEST?utm_source=qr_test", "Товарный QR распознан. Переход на резерв пока не включён."),
    ("return", "/p/TEST/TEST?payment_return=TEST", "Возврат по уже начатому заказу. Повторная оплата не предлагается."),
    ("duplicate", "/?ref=TEST&ref=OTHER&product=TEST", "Основной магазин временно недоступен. Не повторяйте начатую оплату."),
    ("api", "/api/yookassa-webhook", "Серверный запрос не поддерживается аварийной страницей."),
)

def build_fixtures(profile):
    files = P.profile_files(profile)
    cases = CASES if profile == "router" else INCIDENT_CASES
    fixtures = {ORIGIN + path: get_fixture(path, files["index.html"], True) for _, path, *_ in cases}
    for name in files:
        if name != "index.html":
            fixtures[ORIGIN + "/" + name] = get_fixture("/" + name, files[name], False)
    return fixtures

INIT = """(() => {
  window.__hmCspViolations = [];
  document.addEventListener('securitypolicyviolation', e => {
    window.__hmCspViolations.push({
      directive: e.effectiveDirective,
      blocked: e.blockedURI === 'inline' ? 'inline' : 'other',
      disposition: e.disposition
    });
  });
})();"""

def browser_case(browser, fixtures, case, profile="router"):
    label, path, *_ = case
    if profile == "router":
        _, _, kind, target, recognized = case
    else:
        _, _, expected_status = case
    context = browser.new_context(service_workers="block", accept_downloads=False)
    context.add_init_script(INIT)
    blocked = []
    observed = []
    errors = []
    def route_handler(route):
        req = route.request
        if req.method == "GET" and req.url in fixtures:
            route.fulfill(**fixtures[req.url])
        elif req.method == "GET" and req.url == ORIGIN + "/favicon.ico":
            route.fulfill(status=404, body=b"")
        else:
            # Failsafe: no live browser requests even if CSP regresses.
            blocked.append("unexpected")
            route.abort()
    context.route("**/*", route_handler)
    page = context.new_page()
    page.on("request", lambda r: observed.append((r.method, r.url)))
    page.on("pageerror", lambda _: errors.append("page_error"))
    try:
        page.goto(ORIGIN + path, wait_until="load", timeout=12000)
        placeholder = "Проверяем адрес…" if profile == "router" else "Проверяем ссылку…"
        page.wait_for_function("expected => document.getElementById('status')?.textContent !== expected", arg=placeholder, timeout=5000)
        page.wait_for_function(
            "window.__hmCspViolations.some(e => e.blocked === 'inline' && e.directive.startsWith('script-src') && e.disposition === 'enforce')",
            timeout=5000)
        data = page.evaluate("""() => ({
            kind: document.getElementById('kind')?.textContent,
            target: document.getElementById('target')?.textContent,
            status: document.getElementById('status').textContent,
            mode: document.getElementById('mode')?.textContent,
            hidden: (document.getElementById('continue') || document.getElementById('open')).hidden,
            hasHref: (document.getElementById('continue') || document.getElementById('open')).hasAttribute('href'),
            providerScriptPresent: Array.from(document.scripts).some(s => !s.src && s.textContent.includes('app.67hosting.ru/px')),
            meta: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content,
            events: window.__hmCspViolations
        })""")
        require(page.url == ORIGIN + path, "unexpected_navigation")
        if profile == "router":
            require(data["kind"] == kind and data["target"].startswith(target), "unexpected_classification")
            require(data["mode"] == "Проверка без внешних запросов", "unexpected_live_mode")
            require(data["status"] == ("Маршрут распознан. Переход не выполняется." if recognized else "Автоматический переход заблокирован."), "unexpected_status")
        else:
            require(data["status"] == expected_status, "unexpected_status")
        require(data["hidden"] and not data["hasHref"], "live_link_present")
        require(data["providerScriptPresent"], "provider_script_missing")
        require(all(s in data["meta"] for s in ("default-src 'none'", "script-src 'self'", "connect-src 'none'", "form-action 'none'")), "weak_csp")
        require(any(e["blocked"] == "inline" and e["directive"].startswith("script-src") and e["disposition"] == "enforce" for e in data["events"]), "inline_script_not_blocked")
        require(not blocked and not errors, "unexpected_request_or_script_error")
        require(all(method == "GET" and (url in fixtures or url == ORIGIN + "/favicon.ico") for method, url in observed), "foreign_request_observed")
        record(case=label, passed=True, provider_inline_script_blocked=True, unexpected_requests=0,
               payment_requests=0, navigation=False)
    finally:
        context.close()

def main():
    profile = P.detect_profile()
    require(profile in ("router", "incident"), "unexpected_public_profile")
    cases = CASES if profile == "router" else INCIDENT_CASES
    fixtures = build_fixtures(profile)
    record(stage="verified_public_bytes", profile=profile, fixed_https_gets=len(fixtures), real_payments=0, yandex_requests=0)
    executable = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
    require(executable is not None, "chrome_missing")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=executable, headless=True,
            args=["--disable-background-networking", "--disable-sync", "--disable-component-update",
                  "--no-first-run", "--no-default-browser-check",
                  "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"])
        try:
            for case in cases:
                browser_case(browser, fixtures, case, profile)
        finally:
            browser.close()
    record(stage="complete", profile=profile, browser_cases=len(cases), passed=len(cases), live_gateway_enabled=False,
           external_page_requests=0, payments_created=0, dns_changed=False)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Fixed guard identifier only. Avoid emitting raw remote HTML, headers,
        # browser request URLs or provider error messages into public logs.
        record(stage="failed", error_type=type(exc).__name__,
               guard=str(exc) if isinstance(exc, AssertionError) and str(exc).replace("_", "").isalnum() and len(str(exc))<80 else "unconfirmed")
        sys.exit(1)
