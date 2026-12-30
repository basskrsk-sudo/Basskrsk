"""Static repository inventory, not production credentials or configuration.
Counts literal declarations only; dynamic routes and externally registered
callbacks require independent verification. Never starts the app or sends HTTP.
"""
import collections
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ROUTE = re.compile(r"""\brouter\.(get|post|put|delete|patch|head|options)\s*\(\s*(['"])(/api/[^'"\r\n]+)\2""")
CRITICAL = (
    ("POST", "/api/create-payment"),
    ("POST", "/api/yookassa-webhook"),
    ("POST", "/api/max/webhook"),
    ("POST", "/api/backup/restore"),
    ("GET", "/api/payment-status/:id"),
    ("GET", "/api/order-payment-status/:orderCode"),
    ("POST", "/api/redirect-payment/:orderCode/resume"),
    ("POST", "/api/redirect-payment/:orderCode/retry"),
    ("POST", "/api/auth/login"),
)
def read_sources(folder, extensions):
    result = {}
    for p in sorted((ROOT / folder).rglob("*")):
        if p.is_file() and p.suffix in extensions and not re.search(r"\.test\.|\.spec\.|(?:^|/)vendor/|(?:^|/)node_modules/", p.as_posix()):
            result[p.relative_to(ROOT).as_posix()] = p.read_text(encoding="utf-8", errors="replace")
    return result
def locations(sources, needles):
    return [name for name, body in sources.items() if any(s in body for s in needles)]
def main():
    server = read_sources("server", {".js", ".cjs", ".mjs"})
    public = read_sources("public", {".js", ".html", ".mjs"})
    scripts = read_sources("scripts", {".js", ".cjs", ".mjs", ".py"})
    registered = collections.defaultdict(list)
    for name, body in server.items():
        for m in ROUTE.finditer(body):
            key = (m.group(1).upper(), m.group(3))
            registered[key].append({"file": name, "line": body.count("\n", 0, m.start())+1})
    by_method = dict(sorted(collections.Counter(method for method, _ in registered).items()))
    critical = [{"method": method, "path": path, "declarations": registered.get((method,path),[])} for method,path in CRITICAL]
    sources = {**server, **public, **scripts}
    groups = {
        "literal_frontend_api_references": locations(public, ("/api/",)),
        "origin_bound_browser_storage": locations(public, ("localStorage", "sessionStorage", "indexedDB")),
        "canonical_host_literals": locations(sources, ("хвостмаркет.рф", "xn--80adktilqfjfx.xn--p1ai")),
        "public_url_configuration": locations(server, ("PUBLIC_URL", "CANONICAL_HOST")),
    }
    special = server["server/server.js"]
    parser = server["server/http-utils.js"]
    health = scripts["scripts/reserve-health-observer.cjs"]
    manual = scripts["scripts/reserve-manual-router.cjs"]
    blockers = {
        "backup_accepts_100_mib": "readBinaryBody(req, 100 * 1024 * 1024)" in special,
        "json_limit_22_mib": "22 * 1024 * 1024" in parser,
        "alias_get_redirects_to_canonical": "ALIAS_HOSTS.includes(hostHeader)" in special and "https://\${CANONICAL_HOST}\${req.url}" in special,
        "gateway_main_target_current_root": "const MAIN=new URL('https://хвостмаркет.рф')" in manual and "Location:MAIN+url.pathname" in manual,
        "health_probes_current_root": "const MAIN=new URL('https://хвостмаркет.рф')" in health and "MAIN+'/api/checkout-health'" in health,
        "payment_returns_use_public_url": "process.env.PUBLIC_URL" in server["server/routes-payment.js"] and "?payment_return=" in server["server/routes-payment.js"],
        "telegram_preflight_special_route": "/api/telegram/webhook-preflight" in special,
    }
    report = {
        "source_only": True, "production_requests": 0, "dns_changed": False,
        "unique_literal_api_method_path_pairs": len(registered),
        "method_counts": by_method, "critical_routes": critical,
        "source_reference_groups": {k: {"file_count":len(v), "examples":v[:12]} for k,v in groups.items()},
        "source_blockers": blockers,
        "cutover_allowed": False,
        "reason": "Static root cannot preserve server API, incoming payment/bot POST, and existing browser origin; separate backend/callback migration and zero-cost evidence required."
    }
    print("ROOT CUTOVER INVENTORY: " + json.dumps(report, ensure_ascii=False), flush=True)
if __name__ == "__main__":
    main()
