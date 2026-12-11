"""Bearer checks, the per-IP limiter for failed websocket upgrades and the upgrade replay guard
(design 1.6, contracts 3/4)."""

from __future__ import annotations

import hashlib
import hmac
import time
from collections import OrderedDict
from collections.abc import Callable


def bearer_ok(authorization: str | None, secret: str) -> bool:
    """Constant-time check of ``Authorization: Bearer <secret>``.

    Both sides are hashed first so the compare runs on equal-length digests whatever the input
    length; the scheme word is case-insensitive, the token is not. A missing or empty secret never
    matches.
    """
    if not secret or not isinstance(authorization, str) or len(authorization) > 1024:
        return False
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        return False
    given = hashlib.sha256(token.encode("utf-8", "surrogatepass")).digest()
    expected = hashlib.sha256(secret.encode("utf-8")).digest()
    return hmac.compare_digest(given, expected)


class FailureLimiter:
    """Blocks a source after too many failed upgrades in a window.

    ``max_failures`` failures within ``window_s`` block the key for ``block_s``. At most
    ``max_keys`` keys are remembered (least recently failed are forgotten first), so a flood of
    distinct sources cannot grow memory without bound.
    """

    def __init__(
        self,
        *,
        max_failures: int = 10,
        window_s: float = 60.0,
        block_s: float = 300.0,
        max_keys: int = 4096,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_failures = max_failures
        self._window_s = window_s
        self._block_s = block_s
        self._max_keys = max_keys
        self._clock = clock
        self._failures: OrderedDict[str, list[float]] = OrderedDict()
        self._blocked_until: dict[str, float] = {}

    def blocked(self, key: str) -> bool:
        until = self._blocked_until.get(key)
        if until is None:
            return False
        if self._clock() >= until:
            del self._blocked_until[key]
            self._failures.pop(key, None)
            return False
        return True

    def record_failure(self, key: str) -> bool:
        """Count one failure; True when the key is now blocked."""
        now = self._clock()
        times = self._failures.pop(key, [])
        times = [t for t in times if now - t < self._window_s]
        times.append(now)
        self._failures[key] = times[-self._max_failures :]
        while len(self._failures) > self._max_keys:
            old, _ = self._failures.popitem(last=False)
            self._blocked_until.pop(old, None)
        if len(times) >= self._max_failures:
            self._blocked_until[key] = now + self._block_s
            return True
        return False

    def __len__(self) -> int:
        return len(self._failures)


class ReplayGuard:
    """Refuses a replayed Recall upgrade (task B4, review M2).

    Recall signs ``<webhook-id>.<webhook-timestamp>.`` plus an EMPTY body for the websocket upgrade,
    so the signature names no booking and could be replayed within the +-5 min window, against the
    same booking (a replay would supersede the real socket) or another one. Two checks, both before
    bind:

    - the exact signed pair (``webhook-id``, ``webhook-timestamp``) is accepted once: a replay of a
      captured upgrade is refused (``replayed``). A genuine reconnect is a new signed request with a
      new timestamp, so it passes even if a sender reused the message id for its retries;
    - a ``webhook-id`` is bound to the first booking it was used for: the same id for another booking
      is refused (``id_other_booking``).

    Entries live ``ttl_s`` (10 min, twice the signature window) and at most ``max_entries`` are kept
    (oldest forgotten first), so memory is bounded whatever arrives. One guard per machine: a replay
    sent to the other machine is refused there by its own epoch fence only (the API's bind).
    """

    def __init__(self, *, ttl_s: float = 600.0, max_entries: int = 8192, clock: Callable[[], float] = time.monotonic) -> None:
        self._ttl = ttl_s
        self._max = max_entries
        self._clock = clock
        self._pairs: OrderedDict[tuple[str, int], float] = OrderedDict()
        self._ids: OrderedDict[str, tuple[str, float]] = OrderedDict()

    def _purge(self, now: float) -> None:
        for table in (self._pairs, self._ids):
            while table:
                key, value = next(iter(table.items()))
                expiry = value if isinstance(value, float) else value[1]
                if expiry > now and len(table) <= self._max:
                    break
                table.popitem(last=False)

    def check(self, webhook_id: str, timestamp: int, booking_id: str) -> str | None:
        """None when the upgrade is fresh (and remember it), else the closed word for the refusal."""
        now = self._clock()
        self._purge(now)
        pair = (webhook_id, int(timestamp))
        if pair in self._pairs:
            return "replayed"
        seen = self._ids.get(webhook_id)
        if seen is not None and seen[0] != booking_id:
            return "id_other_booking"
        expiry = now + self._ttl
        self._pairs[pair] = expiry
        self._ids.pop(webhook_id, None)
        self._ids[webhook_id] = (booking_id, expiry)
        self._purge(now)
        return None

    def __len__(self) -> int:
        return len(self._pairs)
