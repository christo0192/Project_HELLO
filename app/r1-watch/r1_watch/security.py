"""Bearer checks and the per-IP limiter for failed websocket upgrades (design 1.6, contracts 3/4)."""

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
