# Private MAX delivery pilot

This package only changes the transport for a durably claimed, moderator-
approved text publication to the existing configured MAX partner group.
The default path remains the existing direct MAX API call. No cloud
resource, schedule, queue, DB change, automatic deployment or live
message is created by merging. Telegram, login, order/payment notices,
callbacks, private previews and reserve routing are unchanged.

The purpose of this small pilot is to measure network reliability and
latency, not to promise substantial CPU or RAM savings. It still needs
Amvera to claim and finalize each message; it is not independent delivery
during an Amvera outage.

## Activation prerequisites

Verify real free-tier headroom including the reserve functions, logs and
traffic. Confirm the already bound partner group, consent/processing
requirements, and review the exact data passed to the function. Approved
group text may contain personal or commercial information; do not activate
until this is acceptable for the configured private cloud processor.

Create a dedicated private function, hvostmarket-club-max-delivery-pilot,
only if needed. No execution service account, triggers, public permissions,
storage bindings, reserved instances or other services. Runtime Node.js 22,
entrypoint index.handler, 128 MiB (increase only after checking test and
budget), timeout 10 s, version tag club-max-pilot-v1. Upload only
cloud/club-max-delivery/index.js and protocol.cjs at the archive root.
Verify provider runtime availability and private invocation. Function
secret HM_CLUB_MAX_RELAY_BOT_TOKEN is the appropriate MAX bot token, never
a token in a URL or source code. Verify it has permission to post to the
exact current partner group. Use a short-lived IAM token for a dedicated
invoker restricted to functions.functionInvoker on this function.

Both sides use the same HM_CLUB_MAX_RELAY_GROUP_ID (canonical signed group
ID), HM_CLUB_MAX_RELAY_KEY (32 random bytes, 64 lower-case hex characters;
store only in secret configuration), and HM_CLUB_MAX_RELAY_UNTIL (UTC,
whole seconds, Z; maximum six hours from configuration). The relay verifies
the HMAC, target, request shape and a 30-second clock window. IAM remains
required; the HMAC is defense in depth, not a persistent replay ledger.
Do not log request bodies, headers, bot tokens or text.

In Amvera set HM_CLUB_MAX_RELAY_FUNCTION_ID and
HM_CLUB_MAX_RELAY_IAM_TOKEN, then HM_CLUB_MAX_RELAY_MODE=pilot.
Keep the existing MAX_BOT_TOKEN and other settings unchanged.
Use a separately approved synthetic message in the configured group
during a quiet period. Check actual provider acknowledgement, no duplicate,
network latency and billing. Do not send an unsolicited test on deployment.

## Outcomes and rollback

At most one concurrent relay request and ten attempts per Amvera process
until expiry (restarts reset the counter; not a global billing limit).
Invalid/expired config, different group, oversized text or busy pilot
means the relay is not attempted and existing direct delivery is used.
After any cloud request starts, never fall back locally or retry
automatically: a timeout or gateway error may hide accepted delivery.
Only a confirmed provider refusal is marked failed; the existing
/clubmax retry command may be used for that state after verification.
An uncertain result blocks replay and requires checking the group.
The existing SQLite claim, finalization and moderator permissions remain.
The function itself is not a durable idempotency service: do not invoke
the signed request twice. Neither pilot timeout guarantees cancellation
of an already started MAX request.

Set HM_CLUB_MAX_RELAY_MODE=off and redeploy to return to the original
transport. Expiry also disables new relay attempts. Revoke the dedicated
invoker and remove the temporary IAM/HMAC secrets and only this pilot
function after completion. Do not change the existing reserve MAX token,
payment functions, webhooks, DNS, photos or backups.
