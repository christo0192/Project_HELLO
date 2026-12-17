"""Vision and text model calls over the OpenAI-compatible chat-completions API (aiohttp).

Every call is one HTTP request: a hard timeout and ZERO retries, so latency and error rates are
measured as they are. DeepSeek is called as the interviewer's own client calls it
(``app/voice-livekit/r1_llm.py``): ``reasoning_effort: "none"`` and ``thinking: {"type":
"disabled"}``; any reasoning token in the usage marks the call failed. Gemini runs at its lowest
thinking setting through its OpenAI-compatible endpoint: ``reasoning_effort: "minimal"`` (Google's
documentation says thinking cannot be switched off for Gemini 3 models; ``minimal`` is the lowest),
so a Gemini call's reasoning tokens are recorded and costed as output, never counted as an error.

The key goes only into the Authorization header of the request. It is never printed, logged,
stored or put into an error; a provider's error text is scrubbed with ``redact`` before it is shown.

Prices are USD per 1 million tokens, from ``C:\\tmp\\lexy-vision\\model-options.md`` (checked
2026-12-17 against the providers' pricing pages). DeepSeek is costed at its PEAK price (the
off-peak price is half); Gemini Flash-Lite prices may rise on 2027-01-01.
"""

from __future__ import annotations

import base64
import hashlib
import json
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

from .common import KEY_NAMES, key_for, redact

PRICES_SOURCE = "model-options.md (providers' pricing pages, checked 2026-12-17)"


@dataclass(frozen=True)
class Provider:
    alias: str
    family: str  # key family: deepseek | gemini | fake
    model: str
    base_url: str
    price_in: float  # USD per 1M input tokens (peak / list)
    price_out: float
    price_note: str
    thinking: str  # how thinking is set, for the report
    extra: Mapping[str, Any] = field(default_factory=dict)
    price_in_offpeak: float | None = None
    price_out_offpeak: float | None = None

    def cost(self, tokens_in: float, tokens_out: float, offpeak: bool = False) -> float:
        pin = self.price_in_offpeak if offpeak and self.price_in_offpeak is not None else self.price_in
        pout = self.price_out_offpeak if offpeak and self.price_out_offpeak is not None else self.price_out
        return tokens_in * pin / 1e6 + tokens_out * pout / 1e6


DEEPSEEK_URL = "https://api.deepseek.com/v1"
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai"

PROVIDERS: dict[str, Provider] = {
    "deepseek": Provider(
        "deepseek",
        "deepseek",
        "deepseek-flash",
        DEEPSEEK_URL,
        0.30,
        1.20,
        "peak 0.30 in / 1.20 out; off-peak 0.15 / 0.60 (cache miss)",
        'thinking disabled (reasoning_effort "none", thinking {"type": "disabled"})',
        {"reasoning_effort": "none", "thinking": {"type": "disabled"}},
        0.15,
        0.60,
    ),
    "gemini": Provider(
        "gemini",
        "gemini",
        "gemini-3.1-flash-lite",
        GEMINI_URL,
        0.25,
        1.50,
        "0.25 in / 1.50 out (may rise 2027-01-01)",
        'lowest thinking (reasoning_effort "minimal"; Gemini 3 cannot switch thinking off)',
        {"reasoning_effort": "minimal"},
    ),
    "gemini35": Provider(
        "gemini35",
        "gemini",
        "gemini-3.5-flash-lite",
        GEMINI_URL,
        0.30,
        2.50,
        "0.30 in / 2.50 out (may rise 2027-01-01)",
        'lowest thinking (reasoning_effort "minimal")',
        {"reasoning_effort": "minimal"},
    ),
}

ERROR_WORDS = ("timeout", "rate_limited", "server_error", "refused", "network_error", "bad_response", "reasoning_tokens", "no_key")


@dataclass
class CallResult:
    ok: bool
    text: str = ""
    latency_ms: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    reasoning_tokens: int = 0
    error: str = ""
    error_detail: str = ""


class Caller(Protocol):
    provider: Provider

    async def call(
        self, messages: list[dict[str, Any]], *, max_tokens: int, timeout_s: float, json_mode: bool, temperature: float, hint: Any = None
    ) -> CallResult: ...


def image_part(jpeg: bytes, detail: str | None) -> dict[str, Any]:
    url: dict[str, Any] = {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}
    if detail and detail != "none":
        url["detail"] = detail
    return {"type": "image_url", "image_url": url}


def vision_messages(prompt: str, jpeg: bytes, detail: str | None) -> list[dict[str, Any]]:
    return [{"role": "user", "content": [{"type": "text", "text": prompt}, image_part(jpeg, detail)]}]


def request_body(
    provider: Provider, messages: list[dict[str, Any]], *, max_tokens: int, json_mode: bool, temperature: float
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": provider.model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
    }
    body.update(provider.extra)
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    return body


def reasoning_tokens(usage: Mapping[str, Any]) -> int:
    """Reasoning tokens wherever the provider reports them (top level or the OpenAI details)."""
    details = usage.get("completion_tokens_details")
    values = [usage.get("reasoning_tokens"), details.get("reasoning_tokens") if isinstance(details, Mapping) else None]
    return max([int(v) for v in values if isinstance(v, int | float) and not isinstance(v, bool)], default=0)


def parse_response(data: Any) -> CallResult:
    try:
        text = data["choices"][0]["message"]["content"] or ""
        usage = data.get("usage") or {}
        return CallResult(
            True,
            str(text),
            0,
            int(usage.get("prompt_tokens") or 0),
            int(usage.get("completion_tokens") or 0),
            reasoning_tokens(usage),
        )
    except (KeyError, IndexError, TypeError, ValueError):
        return CallResult(False, error="bad_response")


class HttpCaller:
    """One provider over aiohttp. Holds the key privately; ``repr`` never shows it."""

    def __init__(self, provider: Provider, key: str, session: Any) -> None:
        self.provider = provider
        self._key = key
        self._session = session

    def __repr__(self) -> str:
        return f"HttpCaller({self.provider.alias}, model={self.provider.model!r})"

    async def call(
        self, messages: list[dict[str, Any]], *, max_tokens: int, timeout_s: float, json_mode: bool, temperature: float, hint: Any = None
    ) -> CallResult:
        import aiohttp

        body = request_body(self.provider, messages, max_tokens=max_tokens, json_mode=json_mode, temperature=temperature)
        url = self.provider.base_url.rstrip("/") + "/chat/completions"
        start = time.perf_counter()
        try:
            async with self._session.post(
                url,
                json=body,
                headers={"Authorization": f"Bearer {self._key}", "Content-Type": "application/json"},
                timeout=aiohttp.ClientTimeout(total=timeout_s),
                allow_redirects=False,
            ) as resp:
                raw = await resp.read()
                status = resp.status
        except TimeoutError:  # asyncio.TimeoutError is TimeoutError on Python 3.11+
            return CallResult(False, latency_ms=_ms(start), error="timeout")
        except aiohttp.ClientError as exc:
            return CallResult(False, latency_ms=_ms(start), error="network_error", error_detail=redact(type(exc).__name__, [self._key]))
        latency = _ms(start)
        if status != 200:
            word = "rate_limited" if status == 429 else ("server_error" if status >= 500 else "refused")
            # scrub the whole body first, then cut: a cut first could leave part of a key behind
            detail = redact(raw.decode("utf-8", "replace"), [self._key])[:300]
            return CallResult(False, latency_ms=latency, error=word, error_detail=f"http {status}: {detail}")
        try:
            data = json.loads(raw)
        except ValueError:
            return CallResult(False, latency_ms=latency, error="bad_response")
        result = parse_response(data)
        result.latency_ms = latency
        # only where thinking is meant to be OFF: Gemini 3 cannot switch it off, so its reasoning
        # tokens are recorded and costed, not counted as errors
        if result.ok and result.reasoning_tokens > 0 and self.provider.family == "deepseek":
            result.ok = False
            result.error = "reasoning_tokens"
        return result


def _ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


class FakeCaller:
    """The dry-run model: answers from the labels it is handed (``hint``), with a fixed, seeded
    share of mistakes so a dry run shows both a PASS and a FAIL. No network, no key, no sleep."""

    def __init__(
        self, provider: Provider, error_every: int = 0, wrong_glasses_every: int = 0, invalid_every: int = 0, base_ms: int = 600
    ) -> None:
        self.provider = provider
        self.error_every = error_every
        self.wrong_glasses_every = wrong_glasses_every
        self.invalid_every = invalid_every
        self.base_ms = base_ms
        self.calls = 0

    async def call(
        self, messages: list[dict[str, Any]], *, max_tokens: int, timeout_s: float, json_mode: bool, temperature: float, hint: Any = None
    ) -> CallResult:
        self.calls += 1
        n = self.calls
        seed = int(hashlib.sha256(f"{self.provider.alias}:{n}".encode()).hexdigest()[:6], 16)
        latency = self.base_ms + seed % 400
        if self.error_every and n % self.error_every == 0:
            return CallResult(False, latency_ms=int(timeout_s * 1000), error="timeout")
        if self.invalid_every and n % self.invalid_every == 0:
            return CallResult(True, "Sure! Here is the scene: a person at a desk.", latency, 1100, 20)
        labels = dict(hint or {})
        note = {
            "faces": labels.get("faces", "1"),
            "main_face_visible": labels.get("main_face_visible", "yes"),
            "glasses": labels.get("glasses", "unsure"),
            "facial_hair": labels.get("facial_hair", "unsure"),
            "top_colour": labels.get("top_colour", "unsure"),
            "top_type": labels.get("top_type", "unsure"),
            "background_kind": labels.get("background_kind", "unsure"),
            "objects": list(labels.get("objects", [])),
            "lighting": labels.get("lighting", "good"),
            "other_people": labels.get("other_people", "no"),
            "smiling": labels.get("smiling", "unsure"),
            "hair": labels.get("hair", "unsure"),
            "accessories": list(labels.get("accessories", ["unsure"])),
            "overall_look": labels.get("overall_look", "unsure"),
            "confidence": "high",
        }
        if self.wrong_glasses_every and n % self.wrong_glasses_every == 0 and note["glasses"] in ("yes", "no"):
            note["glasses"] = "no" if note["glasses"] == "yes" else "yes"
        return CallResult(True, json.dumps(note), latency, 1100, 90)


def fake_callers(aliases: list[str]) -> dict[str, FakeCaller]:
    """The first model answers well; every other one makes mistakes, so the dry run shows both."""
    out: dict[str, FakeCaller] = {}
    for i, alias in enumerate(aliases):
        provider = PROVIDERS.get(alias) or Provider(alias, "fake", alias, "", 0.0, 0.0, "fake", "fake")
        out[alias] = (
            FakeCaller(provider) if i == 0 else FakeCaller(provider, error_every=17, wrong_glasses_every=5, invalid_every=23, base_ms=1100)
        )
    return out


def real_callers(aliases: list[str], session: Any, env: Mapping[str, str] | None = None) -> tuple[dict[str, HttpCaller], list[str]]:
    """Callers for the aliases whose key is set, and a plain message for each one that is not."""
    callers: dict[str, HttpCaller] = {}
    problems: list[str] = []
    for alias in aliases:
        provider = PROVIDERS.get(alias)
        if provider is None:
            problems.append(f"unknown model '{alias}' (known: {', '.join(PROVIDERS)})")
            continue
        key = key_for(provider.family, env)
        if not key:
            names = " or ".join(KEY_NAMES[provider.family])
            problems.append(f"{alias}: no key. Set {names} in your own PowerShell window first.")
            continue
        callers[alias] = HttpCaller(provider, key, session)
    return callers, problems


def provider_notice(aliases: list[str]) -> str:
    parts = []
    for alias in aliases:
        p = PROVIDERS.get(alias)
        company = {"deepseek": "DeepSeek (api.deepseek.com)", "gemini": "Google (generativelanguage.googleapis.com)"}.get(
            p.family if p else "", alias
        )
        parts.append(f"{company}, model {p.model if p else alias}")
    return "Camera frames will be sent to: " + "; ".join(parts) + "."
