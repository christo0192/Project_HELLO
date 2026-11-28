"""Provider plumbing for the M036 simulator: env file, journal, metered HTTP.

Test-only. Every model request of a run (speaker, gate/coverage/Q&A judges,
candidate model, blind judges, scorer) passes through ``metered_transport``,
which enforces the endpoint allowlist, charges the durable per-run and
per-call caps BEFORE sending, measures time to first token / first sentence /
total, records usage tokens and never logs or stores credentials.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
import hashlib
import json
import logging
import re
from pathlib import Path
import sqlite3
import time
import zlib
from urllib.parse import urlsplit

from tools import m036_phone_simulator as sim

SECRET_NAMES = frozenset({"PHONE_LLM_API_KEY", "DEEPSEEK_API_KEY", "PHONE_JUDGE_API_KEY", "SARVAM_API_KEY"})
#: Non-secret simulator-only settings an env file may carry.
SIMULATOR_SETTINGS = frozenset({"M036_CANDIDATE_MODEL", "M036_JUDGE_MODEL", "M036_INPUT_USD_PER_MTOK",
                                "M036_OUTPUT_USD_PER_MTOK"})


class ProviderError(RuntimeError):
    pass


def read_environment(path, *, ignored: list | None = None) -> dict:
    """Parse KEY=VALUE data (never shell-sourced).

    Only approved provider settings, simulator settings and the known keys
    are returned. Any other name (e.g. audio-only or browser settings in a
    shared operator file) is IGNORED: its value never reaches a child process;
    its NAME is appended to ``ignored`` for the projection.
    """
    allowed = sim.PROVIDER_SETTINGS | SECRET_NAMES | SIMULATOR_SETTINGS
    result: dict[str, str] = {}
    seen: set[str] = set()
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if key.startswith("export "):
            key = key[7:].strip()
        if not sep or key in seen or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,80}", key):
            raise sim.CorpusError("invalid or duplicate provider environment entry")
        seen.add(key)
        if key not in allowed:
            if ignored is not None:
                ignored.append(key)
            continue
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        result[key] = value
    if not (result.get("PHONE_LLM_API_KEY") or result.get("DEEPSEEK_API_KEY")):
        raise sim.CorpusError("provider key missing")
    return result


def redact(text: str, secrets) -> str:
    for secret in secrets:
        if secret and len(secret) >= 6:
            text = text.replace(secret, "[REDACTED]")
    return text


def fingerprint(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def allowed_hosts(endpoints) -> tuple[str, ...]:
    return tuple(sorted({urlsplit(e).hostname for e in endpoints if urlsplit(e).hostname}))


@contextmanager
def silence_logs():
    """Provider/SDK exceptions can carry request bodies; keep them out of stderr."""
    previous = logging.root.manager.disable
    logging.disable(logging.CRITICAL)
    try:
        yield
    finally:
        logging.disable(previous)


class Journal:
    """Durable, cross-process request ledger (SQLite) with caps and usage.

    A request is charged BEFORE it is sent; a crash leaves it uncertain
    (status NULL) and it still counts. Resumption is per call: completed call
    results are never re-run; an interrupted call re-runs under a new attempt
    number and its earlier requests stay charged.
    """

    def __init__(self, path, *, run_cap: int, call_cap: int, input_usd_per_million=None,
                 output_usd_per_million=None) -> None:
        if type(run_cap) is not int or type(call_cap) is not int or not 0 < call_cap <= run_cap:
            raise sim.CorpusError("positive call cap no greater than run cap required")
        self.path = str(path)
        self.run_cap, self.call_cap = run_cap, call_cap
        self.prices = (input_usd_per_million, output_usd_per_million)
        if any(p is not None and (not isinstance(p, (int, float)) or not 0 <= p < 1e6) for p in self.prices):
            raise sim.CorpusError("invalid explicit token prices")
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, call_id TEXT, digest TEXT, "
                       "purpose TEXT, started REAL, status INTEGER, usage TEXT, elapsed REAL, retry INTEGER)")
            db.execute("CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, value TEXT)")
            value = fingerprint({"run_cap": run_cap, "call_cap": call_cap, "prices": self.prices})
            db.execute("INSERT OR IGNORE INTO config VALUES (1, ?)", (value,))
            if db.execute("SELECT value FROM config WHERE id=1").fetchone()[0] != value:
                raise sim.CorpusError("resume budget or price configuration changed")

    @contextmanager
    def _db(self):
        """One short transaction; the handle is always CLOSED (Windows locks)."""
        with closing(sqlite3.connect(self.path, timeout=60, isolation_level=None)) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except BaseException:
                db.execute("ROLLBACK")
                raise
            db.execute("COMMIT")

    def reserve(self, request_id: str, call_id: str, digest: str, purpose: str, retry: int) -> None:
        with self._db() as db:
            if db.execute("SELECT 1 FROM requests WHERE id=?", (request_id,)).fetchone():
                raise ProviderError("duplicate_request_id")
            total = db.execute("SELECT COUNT(*) FROM requests").fetchone()[0]
            count = db.execute("SELECT COUNT(*) FROM requests WHERE call_id=?", (call_id,)).fetchone()[0]
            if total >= self.run_cap:
                raise ProviderError("run_request_cap_exhausted")
            # Post-run evaluation units ("eval:...") are bounded by the run cap
            # and by their own explicit per-pair projection, not the call cap.
            if count >= self.call_cap and not call_id.startswith("eval:"):
                raise ProviderError("call_request_cap_exhausted")
            db.execute("INSERT INTO requests (id,call_id,digest,purpose,started,retry) VALUES (?,?,?,?,?,?)",
                       (request_id, call_id, digest, purpose, time.time(), retry))

    def finish(self, request_id: str, status: int, usage, elapsed: float) -> None:
        with self._db() as db:
            db.execute("UPDATE requests SET status=?,usage=?,elapsed=? WHERE id=?",
                       (status, json.dumps(usage) if usage else None, elapsed, request_id))

    def attempts(self, call_prefix: str) -> int:
        with self._db() as db:
            rows = db.execute("SELECT DISTINCT call_id FROM requests WHERE call_id LIKE ?",
                              (call_prefix + "%",)).fetchall()
        return len(rows)

    def total(self) -> int:
        with self._db() as db:
            return db.execute("SELECT COUNT(*) FROM requests").fetchone()[0]

    def summary(self) -> dict:
        with self._db() as db:
            rows = db.execute("SELECT purpose,status,usage,elapsed,retry FROM requests").fetchall()
        prompt = completion = cached = missing = 0
        for _, _, raw, _, _ in rows:
            usage = json.loads(raw) if raw else None
            if not usage or "prompt_tokens" not in usage or "completion_tokens" not in usage:
                missing += 1
                continue
            prompt += int(usage["prompt_tokens"])
            completion += int(usage["completion_tokens"])
            cached += int(usage.get("prompt_cache_hit_tokens")
                          or (usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
        priced = all(p is not None for p in self.prices) and not missing
        return {"requests": len(rows), "uncertain_requests": sum(s is None for _, s, _, _, _ in rows),
                "failed_requests": sum(s is not None and not 200 <= s < 300 for _, s, _, _, _ in rows),
                "retries": sum(bool(r) for *_, r in rows),
                "prompt_tokens": prompt, "completion_tokens": completion, "cached_prompt_tokens": cached,
                "missing_usage_requests": missing,
                "cost_usd": (prompt * self.prices[0] + completion * self.prices[1]) / 1e6 if priced else None,
                "cost_status": "MEASURED" if priced else "INSUFFICIENT",
                "by_purpose": {p: sum(r[0] == p for r in rows) for p in sorted({r[0] for r in rows})}}


def _purpose(request, body: dict) -> str:
    tagged = request.headers.get("x-m036-purpose")
    if tagged:
        return tagged
    return "speaker" if body.get("stream") else "production_judge"


def metered_transport(journal, call_id: str, endpoints, *, transport=None, clock=time.monotonic):
    """httpx transport: allowlist, caps, latency, usage. ``journal`` may be None
    only for the deterministic fake upstream (no billable request exists)."""
    import httpx
    upstream = transport if transport is not None else httpx.AsyncHTTPTransport(retries=0)
    allowed = set(endpoints)

    class Metered(httpx.AsyncBaseTransport):
        def __init__(self):
            self.sequence = 0
            self.observations: list[dict] = []
            #: Requests the journal refused (run/call cap, duplicate id).
            #: Never silent: each is also an observation, and a run with any
            #: refusal is marked cap_exhausted and kept out of qualification.
            self.cap_refused: list[dict] = []

        async def handle_async_request(self, request):
            endpoint = str(request.url)
            if request.method != "POST" or endpoint not in allowed:
                raise ProviderError("unauthorized_provider_endpoint")
            try:
                body = json.loads(request.content or b"{}")
            except ValueError:
                raise ProviderError("non_json_provider_request") from None
            purpose = _purpose(request, body)
            self.sequence += 1
            request_id = f"{call_id}:{self.sequence}"
            digest = fingerprint({"endpoint": endpoint, "body": body})
            retry = sum(o["payload_sha256"] == digest for o in self.observations)
            if journal is not None:
                try:
                    journal.reserve(request_id, call_id, digest, purpose, retry)
                except ProviderError as exc:
                    refused = {"purpose": purpose, "sequence": self.sequence, "reason": str(exc)}
                    self.cap_refused.append(refused)
                    self.observations.append({**refused, "payload_sha256": digest, "status": "cap_refused",
                                              "model": body.get("model"), "stream": bool(body.get("stream")),
                                              "ttft_sec": None, "first_sentence_sec": None, "total_sec": None,
                                              "usage": None, "retry_of_previous_payload": retry,
                                              "timing_status": "CAP_REFUSED"})
                    raise
            started = clock()
            previous = self.observations[-1] if self.observations else None
            observation = {"purpose": purpose, "sequence": self.sequence, "payload_sha256": digest,
                           "retry_of_previous_payload": retry,
                           "gap_since_previous_sec": (round(started - previous["finished_at"], 3)
                                                      if previous and "finished_at" in previous else None),
                           "model": body.get("model"), "temperature": body.get("temperature"),
                           "reasoning_effort": body.get("reasoning_effort"), "stream": bool(body.get("stream")),
                           "ttft_sec": None, "first_sentence_sec": None, "total_sec": None, "status": None,
                           "usage": None, "timing_status": "PENDING"}
            if purpose == "speaker":
                observation["request_body"] = body
            self.observations.append(observation)
            try:
                response = await upstream.handle_async_request(request)
            except Exception:
                elapsed = clock() - started
                if journal is not None:
                    journal.finish(request_id, 599, None, elapsed)
                observation.update(finished_at=clock(), total_sec=round(elapsed, 3), status=599,
                                   timing_status="TRANSPORT_ERROR")
                raise httpx.ConnectError("m036 provider transport error") from None
            observation["status"] = response.status_code
            original = response.stream

            state = {"content": bytearray(), "pending": b"", "text": "", "usage": None, "done": False,
                     "finalized": False}
            # The transport sees the WIRE bytes: the provider gzip-compresses
            # (the client decodes after the transport), so measure on a
            # decoded copy while the original bytes pass through untouched.
            encoding = (response.headers.get("content-encoding") or "identity").strip().lower()
            decoder = (zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == "gzip"
                       else zlib.decompressobj() if encoding == "deflate" else None)
            observation["content_encoding"] = encoding
            if decoder is None and encoding not in {"identity", ""}:
                observation["timing_status_note"] = "undecodable_content_encoding"

            def scan(raw: bytes) -> None:
                try:
                    data = decoder.decompress(raw) if decoder is not None else (
                        raw if encoding in {"identity", ""} else b"")
                except zlib.error:
                    data = b""
                state["content"].extend(data)
                state["pending"] += data
                while b"\n" in state["pending"]:
                    line, state["pending"] = state["pending"].split(b"\n", 1)
                    line = line.strip()
                    if not line.startswith(b"data:"):
                        continue
                    if line[5:].strip() == b"[DONE]":
                        state["done"] = True
                        continue
                    try:
                        event = json.loads(line[5:])
                    except ValueError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    state["usage"] = event.get("usage") or state["usage"]
                    delta = ((event.get("choices") or [{}])[0].get("delta") or {}).get("content") or ""
                    if delta and observation["ttft_sec"] is None:
                        observation["ttft_sec"] = round(clock() - started, 3)
                    state["text"] += delta
                    if observation["first_sentence_sec"] is None and any(c in state["text"] for c in ".?!"):
                        observation["first_sentence_sec"] = round(clock() - started, 3)

            def finalize(complete: bool) -> None:
                # Idempotent. The OpenAI SDK stops reading at [DONE] and closes
                # the response, leaving the byte generator suspended: close()
                # must record timing/usage too, not only the generator finally.
                if state["finalized"]:
                    return
                state["finalized"] = True
                usage = state["usage"]
                if not body.get("stream"):
                    try:
                        usage = json.loads(bytes(state["content"])).get("usage")
                    except (ValueError, AttributeError):
                        usage = None
                complete = complete or bool(body.get("stream") and state["done"])
                elapsed = clock() - started
                observation.update(total_sec=round(elapsed, 3), finished_at=clock(), usage=usage,
                                   timing_status="MEASURED" if complete else "INCOMPLETE",
                                   output_chars=len(state["text"]) if body.get("stream") else None)
                if journal is not None:
                    journal.finish(request_id, response.status_code, usage, elapsed)

            class Stream(httpx.AsyncByteStream):
                async def __aiter__(self):
                    complete = False
                    try:
                        async for data in original:
                            scan(data)
                            yield data
                        complete = True
                    finally:
                        finalize(complete)

                async def aclose(self):
                    finalize(False)
                    await original.aclose()

            return httpx.Response(response.status_code, headers=response.headers, stream=Stream(),
                                  request=request)

        async def aclose(self):
            await upstream.aclose()

    return Metered()


async def self_check(journal, *, transport=None) -> dict:
    """One tiny request per configured endpoint, speaker via the PRODUCTION builder."""
    import httpx
    import agent
    import phone
    from livekit.agents import llm
    speaker_url = phone._phone_interviewer_chat_url()
    endpoints = {speaker_url, phone.phone_judge_url()}
    meter = metered_transport(journal, "self-check", endpoints, transport=transport)
    speaker = agent._build_phone_interviewer_llm()
    original = speaker._client._client
    speaker._client._client = httpx.AsyncClient(transport=meter, timeout=30)
    await original.aclose()
    result = {"status": "INSUFFICIENT", "endpoints": len(endpoints)}
    try:
        context = llm.ChatContext()
        context.add_message(role="user", content="Reply with the single word OK.")
        text = ""
        async with speaker.chat(chat_ctx=context) as stream:
            async for chunk in stream:
                delta = getattr(getattr(chunk, "delta", None), "content", None)
                text += delta or ""
        async with httpx.AsyncClient(transport=meter, timeout=30) as client:
            response = await client.post(phone.phone_judge_url(),
                                         headers={"Authorization": f"Bearer {phone.phone_judge_api_key()}",
                                                  "X-M036-Purpose": "self_check_judge"},
                                         json={"model": phone.phone_judge_model(), "max_tokens": 8,
                                               "reasoning_effort": "none",
                                               "messages": [{"role": "user", "content": "Reply OK."}]})
        result.update(status="MEASURED" if text.strip() and response.status_code == 200 else "FAILED",
                      speaker_reply_chars=len(text), judge_status=response.status_code)
    finally:
        await speaker.aclose()
    result["requests"] = [{k: v for k, v in o.items() if k not in {"request_body", "finished_at"}}
                          for o in meter.observations]
    return result
