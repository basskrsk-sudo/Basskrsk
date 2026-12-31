"""Synthetic acceptance model only. No live integrations, I/O or runtime imports."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import unittest

THRESHOLDS = (10, 25, 50, 75, 90, 100)
CHANNELS = ("MAX", "Telegram")


def dns_retry_model(lookup):
    """Only a classified transport failure permits one additional attempt."""
    first = lookup()
    if first["kind"] != "transport_failure":
        return first, 1
    return lookup(), 2


def quota_model(sample, state, expected, now):
    """Reference model: plan durable outbox entries, do not send anything."""
    if not isinstance(sample, dict) or sample.get("status") != "verified":
        return "unknown", state, ()
    if any(sample.get(k) != expected[k] for k in ("account", "metric", "unit", "period", "limit")):
        return "unknown", state, ()
    if sample.get("scope") != "billing_account":
        return "unknown", state, ()
    used, limit, at = sample.get("used"), sample.get("limit"), sample.get("at")
    if type(used) is not int or used < 0 or type(limit) is not int or limit <= 0:
        return "unknown", state, ()
    if not isinstance(at, datetime) or at.utcoffset() is None or not now - timedelta(hours=24) <= at <= now:
        return "unknown", state, ()
    key = tuple(sample[k] for k in ("account", "metric", "unit", "period"))
    old = state.get(key, {"thresholds": (), "last_at": None, "limit": limit})
    if old["limit"] != limit or (old["last_at"] is not None and at <= old["last_at"]):
        return "unknown", state, ()
    crossed = tuple(p for p in THRESHOLDS if used * 100 >= p * limit and p not in old["thresholds"])
    updated = deepcopy(state)
    updated[key] = {"thresholds": tuple(sorted(set(old["thresholds"]) | set(crossed))), "last_at": at, "limit": limit}
    # Each channel has its own durable entry. Persist state and entries atomically;
    # never mark a channel delivered merely because an entry was planned.
    outbox = tuple((key, crossed, channel) for channel in CHANNELS) if crossed else ()
    return "verified", updated, outbox


def delivery_model(pending, acknowledged):
    """An acknowledgement removes only the exact corresponding channel entry."""
    return tuple(entry for entry in pending if entry not in acknowledged)


class TestDnsRetryContract(unittest.TestCase):
    def test_one_retry_only_for_transport_failure(self):
        replies = iter(({"kind": "transport_failure"}, {"kind": "confirmed"}))
        self.assertEqual(dns_retry_model(lambda: next(replies)), ({"kind": "confirmed"}, 2))

    def test_persistent_failure_remains_failure(self):
        self.assertEqual(dns_retry_model(lambda: {"kind": "transport_failure"}), ({"kind": "transport_failure"}, 2))

    def test_semantic_failures_and_success_not_retried(self):
        for kind in ("confirmed", "wrong_a", "wrong_ttl", "missing_aa", "nxdomain", "servfail", "unexpected_record"):
            with self.subTest(kind=kind):
                self.assertEqual(dns_retry_model(iter(({"kind": kind},)).__next__), ({"kind": kind}, 1))

    def test_retry_cannot_turn_conflict_into_success(self):
        replies = iter(({"kind": "transport_failure"}, {"kind": "wrong_a"}))
        self.assertEqual(dns_retry_model(lambda: next(replies)), ({"kind": "wrong_a"}, 2))


class TestQuotaContract(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 31, 12, tzinfo=timezone.utc)
        self.expected = dict(account="fixture-account", metric="fixture-ru", unit="RU", period="fixture-2026-12", limit=1000)
        self.sample = dict(self.expected, status="verified", scope="billing_account", used=0, at=self.now)

    def step(self, used, state=None, **changes):
        sample = dict(self.sample, used=used, **changes)
        return quota_model(sample, {} if state is None else state, self.expected, self.now)

    def test_exact_thresholds_and_below_threshold(self):
        for p in THRESHOLDS:
            with self.subTest(p=p):
                _, _, before = self.step(p * 10 - 1)
                _, _, exact = self.step(p * 10)
                self.assertNotIn(p, before[0][1] if before else ())
                self.assertIn(p, exact[0][1])
                self.assertEqual(tuple(x[2] for x in exact), CHANNELS)

    def test_jump_is_one_summary_per_channel(self):
        status, _, entries = self.step(920)
        self.assertEqual(status, "verified")
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0][1], (10, 25, 50, 75, 90))
        self.assertEqual(entries[0][1], entries[1][1])

    def test_replay_drop_and_recross_do_not_duplicate(self):
        _, state, first = self.step(750, at=self.now - timedelta(minutes=3))
        self.assertTrue(first)
        _, state, drop = self.step(100, state, at=self.now - timedelta(minutes=2))
        self.assertFalse(drop)
        _, state, recross = self.step(750, state, at=self.now - timedelta(minutes=1))
        self.assertFalse(recross)
        _, new_state, replay = self.step(750, state, at=self.now - timedelta(minutes=1))
        self.assertEqual(state, new_state)
        self.assertFalse(replay)
        _, _, later = self.step(1000, state)
        self.assertEqual(later[0][1], (90, 100))

    def test_period_change_preserves_history_and_resets_thresholds(self):
        _, old_state, _ = self.step(900)
        expected = dict(self.expected, period="fixture-2027-01")
        now = self.now + timedelta(days=1)
        sample = dict(expected, status="verified", scope="billing_account", used=100, at=now)
        _, state, entries = quota_model(sample, old_state, expected, now)
        self.assertEqual(entries[0][1], (10,))
        self.assertEqual(len(state), 2)
        self.assertTrue(all(state[k] == old_state[k] for k in old_state))

    def test_unverified_wrong_scope_unit_period_account_or_limit_are_unknown(self):
        _, state, _ = self.step(250, at=self.now - timedelta(minutes=1))
        for change in (dict(status="error"), dict(status="forecast"), dict(scope="folder"), dict(unit="GB"),
                       dict(period="old"), dict(account="other"), dict(metric="other"), dict(limit=2000),
                       dict(at=self.now - timedelta(days=2)), dict(at=self.now + timedelta(seconds=1)),
                       dict(at=datetime(2026, 12, 31)), dict(at=None)):
            with self.subTest(change=change):
                status, same, entries = self.step(999, state, **change)
                self.assertEqual((status, same, entries), ("unknown", state, ()))

    def test_missing_and_invalid_values_do_not_alert(self):
        for value in (None, -1, True, 99.9, "1000"):
            with self.subTest(value=value):
                self.assertEqual(self.step(value), ("unknown", {}, ()))
        self.assertEqual(quota_model(None, {}, self.expected, self.now), ("unknown", {}, ()))

    def test_partial_delivery_retries_only_unacknowledged_channel(self):
        _, _, entries = self.step(500)
        remaining = delivery_model(entries, {entries[0]})
        self.assertEqual(remaining, (entries[1],))
        self.assertEqual(delivery_model(remaining, {entries[1]}), ())

    def test_no_automatic_action_at_or_above_limit(self):
        _, _, entries = self.step(1100)
        self.assertEqual(entries[0][1], THRESHOLDS)
        self.assertEqual(tuple(e[2] for e in entries), CHANNELS)


if __name__ == "__main__":
    unittest.main()
