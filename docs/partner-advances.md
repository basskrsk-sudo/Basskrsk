# Partner advances and mobile settlement center

Staged implementation; no production activation in this change.
Advance is a confirmed external payment, not a wallet or extra commission.
Default off per partner/owner account ID, never by display name or point alone.
Only active super-admin can enable, record a confirmed transfer, or reverse a mistaken entry.
Keep immutable operation IDs, actor, transfer reference, timestamps, role and recipient ID.
Do not erase unused balances on disable. No automatic replenishment.

## Integration gates
- Record allocations once per paid order and role, atomically with settlement state; exclude sales already paid or before activation.
- Preserve historical rate, covered and cash portions. Refunds reverse cumulative allocations without exceeding original amounts.
- Existing unpaidOrderQuery, readUnpaidSummaries, payout brief, payout creation, cancellation, report snapshots and instant payout eligibility must share the same allocation semantics. Never treat a partial allocation as a fully paid order.
- Block ambiguous instant transfer operations pending reconciliation; sandbox journal is not real payment evidence.
- Reserve import and repeated payment notifications must use the same idempotent settlement path.
- Keep bonuses separate; no new background polling.
- Before enabling, verify existing debts, refund offsets, backup/restore and all payment routes.

## MAX mobile center
Reuse verified MAX identity and active super-admin authorization. Read-only paginated registry first, then confirmed mutations. Search by point/name/code; stable role and ID keys. Show cash due, unused advance, paid cash, exception status and history separately. Bulk payout preview must bind exact recipient/order amounts and revalidate before recording actual transfers. Never mark paid on preview. Partner view read-only. No PDF requirement.
