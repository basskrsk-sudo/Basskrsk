# Mobile payment handoff regression checks

The store already uses hosted redirect checkout for modern Android/iOS
browsers. User reports of a retained order without a visible provider page
do not by themselves establish whether a provider payment was created.

This patch leaves a native same-tab continuation link before attempting
programmatic navigation on the QR and catalog paths. On a QR rescan into
a fresh tab, it restores the exact existing request into that tab before
showing the link. It never automatically POSTs on rescan or on the hosted
status page. If the order has not reached the server, explicit recovery
reuses its original opaque code. A rejected Web Locks request may fall
back only if the protected callback never began.

Provider request timeout includes the response body. The eight-second
deadline, existing idempotency key, reservation accounting, amounts,
payment verification and retry policy are not changed. A timeout is
ambiguous, not proof of cancellation.

CI adds Chromium with an Android device profile and WebKit with an iPhone
profile. The browser test exercises actual QR recovery helper code,
actual hosted payment HTML/scripts, a deliberately blocked automatic
navigation, a native anchor to an intercepted synthetic provider, paid
status, and a fresh QR tab with explicit recovery of the original request.
Every request is intercepted. No real bank, live merchant, credentials,
payment, cloud resource or scheduled job is used. Browser dependencies
are only installed on the CI runner and do not enter the Amvera image.
These are browser-engine tests, not actual iOS/Android hardware,
Telegram/MAX WebViews, native bank deep links or proof of a real charge.

Production incident diagnosis still needs the actual time and public
order number (or the operator's internal order lookup), device/browser
and network, plus existing provider/server logs. Never post a customer
phone, technical payment URL or bank credentials to a public issue.
Test a supervised real purchase on a normal Safari and Android browser
and the actual in-app browser used by the customer before declaring
production compatibility; reconcile the same order before another charge.
