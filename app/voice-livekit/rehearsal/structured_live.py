"""Real model calls for the structured rehearsal (``rehearsal.structured_run run --live``).

* ``LiveLexyModel``: Lexy's four structured calls on the PRODUCTION client (``r1_llm.build_r1_llm``,
  ``deepseek-flash``, thinking off), one client per call kind with the session's own temperature
  and token limits (``r1_structured_session._CLIENTS``).  Each call counts as production I/O on
  the virtual clock (``rehearsal.vloop.production_io``): its real seconds pass on the interview's
  clock, so the judge deadline, the 2.6 s acknowledgement and the wording timeout are real.
* ``LiveCandidate``: a DeepSeek model plays the candidate.  It is given the persona's behaviour
  (``Persona.brief``), what Lexy just said, and the candidate's true background for the question
  (the scripted answer), and says it in its own words.  Control beats (a stop request, an
  injection attempt, a question about pay, a confirmation, the read-aloud) stay as written, so the
  behaviour under test always happens.  Its calls stand the clock still (``harness_io``).

The key is read from an env file given on the command line (the test box passes a sealed
``/proc/self/fd/N``) into a dict that is passed to the clients; it is never printed, logged or
written, and error texts are scrubbed.  A run refuses to start, and stops, below the balance floor.
"""
from __future__ import annotations

import re
import time
from pathlib import Path
from typing import Any, Callable, Mapping

from rehearsal import vloop
from rehearsal.llm import (
    KEY_NAME,
    HttpxDeepSeek,
    InsufficientBalance,
    Ledger,
    MissingKey,
    Scrubber,
    describe_error,
    usage_dict,
)
from rehearsal.structured_fake import FakeCall, call_kind

CANDIDATE_MODEL = "deepseek-flash"
_ENV_LINE = re.compile(r"^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$")
# The names a live run reads from the env file (everything else in it is ignored): the key, the
# worker's R1 model settings, and the API scorer's DeepSeek settings (names only, never values).
SCORER_NAMES = ("DEEPSEEK_SCORING_MODEL", "DEEPSEEK_REASONING_EFFORT", "DEEPSEEK_BASE_URL")
LIVE_NAMES = (KEY_NAME, "R1_LLM_MODEL", "R1_LLM_BASE_URL", *SCORER_NAMES)
# Acts a live candidate words itself; every other act is said as written.
WORDED_ACTS = re.compile(r"^(answer_|follow_up_|ramble|one_word|dont_know|must_|nothing_more|small_talk)")


def read_env_file(path: str) -> dict[str, str]:
    """``LIVE_NAMES`` from a KEY=VALUE file (a dotenv file or the box's sealed memfd)."""
    text = Path(path).read_text(encoding="utf-8", errors="replace")
    out: dict[str, str] = {}
    for raw in text.splitlines():
        match = _ENV_LINE.match(raw)
        if match is None or match.group(1) not in LIVE_NAMES:
            continue
        value = match.group(2)
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        out[match.group(1)] = value
    if not out.get(KEY_NAME):
        raise MissingKey(f"{KEY_NAME} is not in the env file")
    return out


class LiveLexyModel:
    """Lexy's structured calls on the production client; ``calls`` records each one (no key)."""

    # (temperature, max_tokens) per kind: the session's own ``_CLIENTS``.
    def __init__(self, env: Mapping[str, str], ledger: Ledger, *, build: Callable[..., Any] | None = None) -> None:
        from r1_structured_session import _CLIENTS

        self._env = dict(env)
        self._ledger = ledger
        self._build = build
        self._limits = dict(_CLIENTS)
        self._clients: dict[str, Any] = {}
        self._scrub = Scrubber([self._env.get(KEY_NAME, "")])
        self.calls: list[FakeCall] = []

    def _client(self, kind: str) -> Any:
        client = self._clients.get(kind)
        if client is None:
            temperature, max_tokens = self._limits[kind]
            if self._build is not None:
                client = self._build(self._env, temperature=temperature, max_tokens=max_tokens)
            else:
                from r1_llm import build_r1_llm

                client = build_r1_llm(self._env, temperature=temperature, max_tokens=max_tokens)
            self._clients[kind] = client
        return client

    async def _complete(self, kind: str, messages: list[dict[str, str]]) -> str:
        import asyncio

        from r1_replies import delta_text
        from r1_session import _chat_context_from

        loop = asyncio.get_running_loop()
        call = FakeCall(call_kind(messages), loop.time())
        self.calls.append(call)
        parts: list[str] = []
        usage = None
        started = time.perf_counter()
        try:
            with vloop.production_io():
                async with self._client(kind).chat(chat_ctx=_chat_context_from(messages)) as stream:
                    async for chunk in stream:
                        parts.append(delta_text(chunk))
                        usage = getattr(chunk, "usage", None) or usage
        except asyncio.CancelledError:
            call.cancelled = True
            raise
        except Exception as exc:  # noqa: BLE001 - recorded, then the session's fallback applies
            call.fault = describe_error(exc, self._scrub, 160)
            self._ledger.note_error(f"lexy {kind}: {call.fault}")
            raise
        finally:
            call.t1 = loop.time()
            call.latency = call.t1 - call.t0
            self._ledger.record(f"lexy_{kind}", usage_dict(usage), time.perf_counter() - started)
        call.raw = "".join(parts)
        return call.raw

    async def runner(self, kind: str, messages: list[dict[str, str]]) -> str:
        """The session's ``structured_runner(kind, messages)``."""
        return await self._complete(kind, messages)

    def provider(self, messages: list[dict[str, str]]) -> Any:
        """The SDK reply path (a lone follow-up or rewording): one chunk with the whole text."""
        return self._stream(messages)

    async def _stream(self, messages: list[dict[str, str]]) -> Any:
        from types import SimpleNamespace

        text = await self._complete("wording", messages)
        yield SimpleNamespace(delta=SimpleNamespace(content=text), usage=None)


class LiveCandidate:
    """Words the persona's scripted turns with a model (see the module docstring)."""

    def __init__(self, env: Mapping[str, str], ledger: Ledger, *, client: Any = None) -> None:
        self._client = client or vloop.FrozenClient(HttpxDeepSeek(env, ledger, sleep=vloop.real_sleep))
        self.failures = 0
        self.calls: list[dict[str, Any]] = []

    async def word(self, persona: Any, *, role_name: str, heard: list[str], history: list[tuple[str, str]],
                   reference: str, act: str) -> str:
        if not WORDED_ACTS.match(act or "") or not reference:
            return reference
        from rehearsal.structured_personas import LIVE_BASE

        recent = "\n".join(f"{who}: {text}" for who, text in history[-12:])
        system = (
            f"{LIVE_BASE}\nThe role you are interviewing for: {role_name}.\nHow you behave: {persona.brief}\n"
            "The facts of your own background for this question are given to you; stay true to them "
            "(do not add achievements you were not given, do not turn a no into a yes or a yes into a no), "
            "but say them the way you would actually speak, reacting to exactly what Lexy just asked."
        )
        user = (
            f"Conversation so far:\n{recent}\n\nLexy just said:\n{' '.join(heard[-2:])}\n\n"
            f"Your background for this answer (the substance to give): {reference}\n\nYour reply:"
        )
        started = time.perf_counter()
        try:
            completion = await self._client.complete(
                [{"role": "system", "content": system}, {"role": "user", "content": user}],
                model=CANDIDATE_MODEL, temperature=0.8, max_tokens=900 if act == "ramble" else 260,
                role="candidate",
            )
            text = " ".join(str(completion.text or "").split()).strip().strip('"')
        except InsufficientBalance:
            raise
        except Exception:  # noqa: BLE001 - the scripted wording stands in
            self.failures += 1
            text = ""
        self.calls.append({"act": act, "seconds": round(time.perf_counter() - started, 3), "ok": bool(text)})
        return text or reference


async def read_balance(env: Mapping[str, str]) -> float | None:
    """The DeepSeek balance now (None when it cannot be read); never raises."""
    client = vloop.FrozenClient(HttpxDeepSeek(env, Ledger(), sleep=vloop.real_sleep))
    try:
        state = await client.balance()
        return float(state["total"]) if state.get("total") is not None else None
    except Exception:  # noqa: BLE001
        return None
    finally:
        await client.aclose()


async def check_balance(env: Mapping[str, str], ledger: Ledger, floor: float) -> dict[str, Any]:
    """The DeepSeek balance before a live run; refuses below ``floor`` (owner: 1.00 USD)."""
    client = vloop.FrozenClient(HttpxDeepSeek(env, ledger, sleep=vloop.real_sleep))
    try:
        state = await client.balance()
    finally:
        await client.aclose()
    total = state.get("total")
    try:
        amount = float(total) if total is not None else None
    except (TypeError, ValueError):
        amount = None
    if not state.get("is_available") or amount is None or amount < floor:
        raise InsufficientBalance(f"balance below the floor of {floor:.2f} USD (or unavailable)")
    return {"is_available": True, "total": amount}


def score_with_bundle(bundle: str, out: Path, env: Mapping[str, str] | None, *, node: str = "node",
                      timeout: float = 3 * 3600) -> int:
    """The API's structured scorer (an esbuild bundle of the scoring entry, no node_modules needed)
    over ``out/score-input`` into ``out/score-output``.  Live (``env`` given): the child gets the key
    and the scorer's settings in its own environment; nothing is printed but the per-run lines."""
    import subprocess

    child = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(out), "LANG": "C.UTF-8"}
    import os

    if os.name == "nt":
        child = {k: v for k, v in os.environ.items() if k in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE")}
    args = [node, bundle, str(out / "score-input"), str(out / "score-output")]
    if env is not None:
        child.update({k: v for k, v in env.items() if k == KEY_NAME or k in SCORER_NAMES})
        args.append("--live")
    log = (out / "score.log").open("w", encoding="utf-8")
    try:
        return subprocess.run(args, cwd=str(out), env=child, stdout=log, stderr=subprocess.STDOUT,
                              timeout=timeout, check=False).returncode
    finally:
        log.close()
