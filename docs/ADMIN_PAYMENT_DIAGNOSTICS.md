# Read-only investigation of individual online orders

The superadmin's order list has a Diagnostics action next to the existing
actions. It is also available on paid online orders for comparison.
There is no background polling, new database schema, cloud resource,
payment creation, cancellation, refund, reservation change or notification.
The endpoint checks the current active superadmin role, reads only the
selected order and its existing manager alert record and permits one
optional provider GET in flight. No order ID or shop can be supplied to
the provider except the UUID already stored on that order.

The response distinguishes no stored ID, malformed ID, unconfigured
gateway, provider 404, provider 401/403, unavailable response, mismatched
ID/metadata/amount, and a verified response. A provider 401 is not an
administrator session failure. The current configured ShopID is not a
historical snapshot. The returned recipient.account_id and test flag help
investigate a missing payment in the merchant's cabinet. Missing data
remain unknown. Only a fixed-size, five-second GET response is read.
No raw provider response, credentials, bank links or payment tokens,
customer phones or names are displayed or logged by this diagnostic.
Historical cancellation reason is read only if the existing manager
alert recorded a recognized provider cancellation reason. Its timestamp
is the alert record time, not the exact provider cancellation time.

The UI renders text, not untrusted HTML, and clears the view on logout.
No automatic change is made even when local and verified provider status
disagree. A canceled payment cannot be reactivated: this investigation
does not initiate a successor. Do not delete the original records before
reconciliation. If the ID is absent, use authorized provider logs; do
not invent an ID or try to create a diagnostic payment.

API reference: https://yookassa.ru/developers/api (GET /payments/{payment_id}).
The object gives current payment state, not the historical navigation
events on the customer's device. A missing current confirmation URL
does not prove a missing URL at creation.

CI covers authorization, provider GET, privacy, mismatch, missing ID,
errors, concurrent requests and unchanged database state. The existing
checkout stress suite also compares actual synthetic provider request
construction for explicit self-selection versus selected groomer,
then tests confirmed cancellation, successor and successful payment
while preserving zero commission and stock. No real merchant or customer
data are used.
