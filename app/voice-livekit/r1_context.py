"""Fail-closed client for the R1-only server context endpoint.

The worker receives only a server-verified projection.  A missing secret,
network failure, invalid JSON, or incomplete projection prevents the interview
from starting rather than falling back to room metadata or the phone endpoint.
"""
from __future__ import annotations

import asyncio
import json
import os
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class R1ContextError(RuntimeError):
    """Raised when the R1 context cannot be securely fetched and validated."""


# What this worker can run, declared in every context request (design v3 section 3.4).  The API
# answers a round pinned to a structured bot only to a worker that declares ``structured_v1``; an
# older worker (no capability) gets 409 with its start given back, never the mock call.  The API
# ignores the key for every other round, so the role-play body is unchanged.
STRUCTURED_CAPABILITY = "structured_v1"
WORKER_CAPABILITIES: tuple[str, ...] = (STRUCTURED_CAPABILITY,)


def validate_roleplay_mode(context: dict[str, Any], *, staged: bool) -> str:
    """Validate the authenticated API envelope against the worker's latched mode.

    Absence alone means legacy. A malformed/unknown value must never downgrade a
    staged attempt. This does not mutate the attempt's preassigned content pin.
    """
    mode = context.get("roleplay_mode", "legacy")
    expected = "staged_v1" if staged else "legacy"
    if mode != expected:
        raise R1ContextError("r1_roleplay_mode_mismatch")
    return expected


def _endpoint(path: str) -> str:
    """Build the internal API URL without accepting an endpoint from room metadata."""
    return (os.getenv("API_BASE") or "http://localhost:8787").rstrip("/") + path


def _request_json(path: str, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
    """POST an authenticated internal request and reject every non-success response."""
    secret = os.getenv("WORKER_CONTEXT_SECRET")
    if not secret:
        raise R1ContextError("r1_worker_auth_not_configured")
    request = Request(
        _endpoint(path),
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {secret}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=timeout) as response:  # nosec B310: configured internal API
            if response.status not in (200, 201):
                raise R1ContextError("r1_context_rejected")
            decoded = json.loads(response.read().decode("utf-8"))
    except HTTPError:
        raise
    except (URLError, OSError, ValueError) as exc:
        raise R1ContextError("r1_context_unavailable") from exc
    if not isinstance(decoded, dict):
        raise R1ContextError("r1_context_invalid")
    return decoded


async def fetch_context(
    room: str,
    *,
    timeout: float = 10.0,
    requester: Callable[..., dict[str, Any]] = _request_json,
) -> dict[str, Any]:
    """Fetch the minimum R1 projection; required fields are an explicit start invariant."""
    if not room:
        raise R1ContextError("r1_room_missing")
    try:
        context = await asyncio.to_thread(
            requester,
            "/api/internal/r1/context",
            {"room": room, "capabilities": list(WORKER_CAPABILITIES)},
            timeout,
        )
    except Exception as exc:  # requester is injected by tests and must fail closed too.
        raise R1ContextError("r1_context_unavailable") from exc
    required = ("first_name", "round_id", "attempt_id", "attempt", "settings")
    if any(key not in context for key in required):
        raise R1ContextError("r1_context_incomplete")
    return context
