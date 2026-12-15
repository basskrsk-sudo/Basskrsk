# VPN: Telegram Mini App independent ingress (design + read-only preview)

## Facts verified in the repository

- `server/miniapp-bot-links.js`: all new launch buttons currently use `https://хвостмаркет.рф/miniapp.html`. Existing /shop and /cabinet aliases use the same entrance; native command menu is unchanged.
- `public/miniapp.html`: remote Telegram SDK is asynchronous, local MIT SDK is already provided, early ready call and same-origin assets/API. `miniapp-telegram-context.js` can recover signed launch data from this origin only.
- `server/routes-miniapp.js`: Telegram HMAC, auth_date and bot token verified by current server. /auth only verifies Telegram identity, /accounts and /session require phone linking and account/role authorization. Staff session tokens stored in origin-local localStorage, not shared across origins.
- `scripts/reserve-health-observer.cjs` uses the real technical Amvera origin `https://tajga-basskrsk.msk1.amvera.tech` and GET /api/live. This is separate from the public canonical origin. Neither is assumed to work with every VPN.
- `server/server.js` handles canonical aliases, relative redirects, CORS, uploads and API routing. Large uploads and backup/restore exceed API Gateway's 2.5 MB request/response limit. Do not blanket-proxy all server endpoints.
- `public/miniapp-reliability.js` bounds GET retries; never retries a write automatically. `public/android-payment.js` builds hosted checkout URLs from location.origin and stores order pointers locally. Do not transfer a pending payment or role token across origins. A future alternative app must keep payment status, return links and writes on a consistent origin; preserve idempotency.

## Stage A: no deployment

With the same VPN, device, Telegram client and network, compare GET:
1. https://хвостмаркет.рф/api/live
2. https://tajga-basskrsk.msk1.amvera.tech/api/live

Then compare in a browser with VPN off only if safe. Record only whether HTTP/TLS/JSON succeeded, platform, network and error category. Do not collect URLs containing Telegram launch parameters, signed data, credentials, identifiers or payment information. These probes are not account or checkout tests.

If the direct technical origin is consistently reachable with VPN but the canonical origin is not, first consider an alternate launch on that origin. It has no additional gateway cost. A fresh Telegram WebApp button, not a browser redirect carrying initData, is required; validate Telegram signature, SDK/phone linking, origin-bound session and payment flow before using any alternative launch. Keep the existing button unchanged during the pilot.

## Field result (2026-12-15) and provider-independent acceptance

The operator reported three failed loads with VPN enabled on iPhone/LTE: canonical HvostMarket, direct Amvera technical hostname, and pay.hvostmarket on Yandex Cloud. ya.ru and google.com loaded. Screenshots show loading, not the underlying DNS/TLS/HTTP error. Earlier reports indicate the Mini App works when VPN is off. This is evidence against an exclusively Telegram-SDK or canonical-domain issue, not proof of an Amvera or Yandex outage, VPN provider blocking, or a particular root cause. Do not generalize this one test to all VPN clients.

**Product requirement:** no user-specific VPN setup, no requirement to turn off VPN. Absolute support for every VPN is not technically achievable: the client, VPN or network may deny arbitrary DNS, IPs, TLS, or all web access. Maximize reachability across independently routed entrances while retaining one authoritative backend.

- Prefer no new resources until a distinct existing technical HTTPS host is independently tested. A different subdomain alone does not establish a different network path. Test the Yandex technical API Gateway hostname (not just the pay custom domain) before assuming a new Yandex gateway helps. Verify status/redirect without making a purchase. If it is also inaccessible, do not create another gateway on the same network merely to change the hostname.
- Select any additional frontend/proxy only after checking independently routed provider reachability, DNS/TLS, free tier/actual quotas, legal and security obligations for customer and staff data, and all app routes. No public credential-bearing requests through an unreviewed proxy, no automatic transfer of auth tokens or a pending checkout. Avoid another duplicate application/database.
- Telegram chat is independent of Mini App page loading. Retain the current primary WebApp launch; only after validation publish a second, clearly labeled WebApp button for the validated alternate origin in private bot chats. Native bot commands/support provide a limited fallback without relying on HTML loading; keep existing role authorization, do not expose customer or staff data in groups, do not grant privileges to unverified users, and do not accept payment details in chat. Native bot fallback cannot substitute for a complete cabinet or payment page. If both WebApp domains are blocked, browser code cannot repair its own initial connection; the fallback must already be reachable in the bot conversation. Do not silently retry payment creation or route a pending order to another origin.
- Acceptance matrix: iOS and Android, Wi-Fi and LTE, VPN off and several independent VPN endpoints/protocols/regions, including the observed failing case; Telegram WebView as well as browser. First probe only /api/live and the independent entry page, then SDK and fresh signed initData, role linking, catalog and each staff dashboard, safe order-status navigation, then separately approved payment acceptance. Record which paths work and failure category, not personal data, VPN credentials or raw signed launch URLs. Acceptance is tested coverage, not a claim of all-VPN support.
- Reserve work remains independent; a client's network failure must not be interpreted by the server-wide monitor as a global outage. No changes to the ongoing finite v6 trial or automatic routing rules.

## Stage B: isolated optional Yandex technical-host preview

Generate a fixed OpenAPI JSON locally:
```sh
node --test scripts/miniapp-vpn-preview.test.cjs
node scripts/miniapp-vpn-preview.cjs > miniapp-vpn-preview.json
```
The script does not create resources, deploy, invoke a cloud API, alter DNS or access accounts. The spec has only four GET paths. Root and /check/gateway are independent dummy responses; /check/amvera and /check/main proxy only fixed HTTPS /api/live endpoints. No wildcard path or method, no forwarded Authorization, Cookie, query parameters, arbitrary host or client supplied upstream. No sessions, payments or writes. Disable optional gateway logging; do not configure log-body capture. No use of the existing QR or reserve payment gateway.

Only if the existing Yandex technical hostname proves reachable in the failing VPN case, and after reserve acceptance and explicit budget/inventory review, a separate limited diagnostic on a technical gateway hostname could compare all four links with VPN on/off. Verify gateway hostname and TLS before testing. Do not attach a custom domain or alter production DNS yet. Remove or stop the isolated test after the comparison. Cloud gateway requests and outbound traffic can incur charges; do not assume creating or operating this is free.

Interpretation:
- Gateway marker works, proxied Amvera works, direct origins fail: independent network path is promising.
- Gateway marker works but both proxied origins fail: upstream/routing/TLS/server issue remains, not an independent shop.
- Both direct origins work but Telegram fails: investigate WebView, SDK and signed initData; proxy alone may not fix it.
- Gateway marker also fails with VPN: alternate ingress not proven.
- Technical Amvera direct works reliably: prefer direct alternate entrance if full Mini App validation passes.

## Stage C: separate reviewed authenticated pilot, not part of this preview

Proposed long-term domain app.хвостмаркет.рф (ASCII app label, existing registered domain). First use technical host if feasible, then check actual domain quota/availability, TLS, DNS and same-origin behavior. Use fixed Amvera upstream rather than a canonical hostname that could create a loop after DNS changes. Inventory exact app asset/API routes and methods from every role, remove unnecessary webhooks, backup, restore, admin infrastructure and other non-app endpoints from ingress. Preserve required authorization headers only for audited endpoints; no generic credential forwarding, no origin spoofing, no raw initData/PII in logs. Auth remains on Amvera with current HMAC checks; no new DB, no separate store, no tokens in query strings or cross-origin storage copying. Require fresh Telegram launch and reauthorization on alternate host. Inspect response headers, redirects, file uploads/reports, maps, all dashboards, hosted payment and status callbacks. Do not retry POST automatically or silently switch active checkout to a different origin. Test iOS and Android with/without VPN; include a genuinely signed test identity and forged/expired data rejection. Reconcile one deliberate test order only in a dedicated separately authorized payment test; no production payment during connectivity trial. Keep existing main launch as fallback. Move bot link only after passing pilot, using reversible explicit config and preserving existing command menu.

## Cost and known constraints

Yandex pricing docs checked 2026-12-15: first 100,000 API Gateway requests per month and first 100 GB internet egress are not charged; account-wide remaining amounts must be verified, not assumed. Illustrative planning only: 40-80 requests per full launch implies roughly 1,250-2,500 launches from an otherwise unused request allowance; ongoing cabinet API calls, asset loads, existing QR/payment gateways and repeated visits also consume allowance. Use real request/byte counts from pilot, then decide whether to use proxy for all launches or only a fallback link. No periodic probes are introduced by this design.
- https://yandex.cloud/ru/docs/api-gateway/pricing
- https://yandex.cloud/ru/docs/api-gateway/concepts/extensions/http
- https://yandex.cloud/ru/docs/api-gateway/concepts/limits (2.5 MB request/response, domain quota/inventory must be verified)
- https://yandex.cloud/ru/docs/api-gateway/operations/api-gw-logs-write
- https://core.telegram.org/bots/webapps

This work is preparation only. No existing gateway, reserve timer, DNS, main app or bot was changed. The proxy has not yet been tested with the user's VPN; it cannot protect against an actual Amvera outage.
