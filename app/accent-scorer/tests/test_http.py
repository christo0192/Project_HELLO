"""The HTTP contract: auth, configuration, body, busy, framing, result keys, codes, disconnect, timeout."""

from __future__ import annotations

import asyncio
import os
import threading

import pytest
from conftest import KEY, TOKEN, LogSink, auth, blocking_score, make_service, ok_score, post_lines, run, serve, signed_url

from accent_scorer.config import MODEL_VERSION
from accent_scorer.download import DownloadError
from accent_scorer.service import CODES, RESULT_KEYS, STATUSES

BODY = {"key": KEY, "urls": [signed_url("phone-a-egress.mp3"), signed_url("phone-b-egress.mp3")]}


def score_once(service, body=BODY, headers=None):
    async def go():
        async with serve(service) as client:
            return await post_lines(client, body, headers)

    return run(go())


def test_ok_job_heartbeat_then_exactly_one_result_with_the_contract_keys(tmp_path):
    def slow_ok(paths, should_stop):
        import time

        time.sleep(0.3)
        return ok_score(paths, should_stop)

    status, headers, lines = score_once(make_service(tmp_path, score_fn=slow_ok))
    assert status == 200
    assert headers["Content-Type"].startswith("application/x-ndjson")
    assert lines[0] == {"type": "hb"}
    assert len(lines) >= 3                       # an hb at once, more while the job runs, then the result
    assert all(line == {"type": "hb"} for line in lines[:-1])
    result = lines[-1]
    assert tuple(result) == RESULT_KEYS
    assert result == {"type": "result", "key": KEY, "model_version": MODEL_VERSION, "status": "ok", "score": 0.51234,
                      "speech_seconds": 142.0, "calls": 2, "code": None}
    assert "f0_median" not in result and "reason" not in result


def test_healthz_is_503_until_the_model_is_loaded_and_jobs_heartbeat_while_it_loads(tmp_path):
    release = threading.Event()
    service = make_service(tmp_path, load_fn=lambda: release.wait(5))

    async def go():
        async with serve(service, wait_loaded=False) as client:
            resp = await client.get("/healthz")
            assert resp.status == 503
            assert (await resp.json())["ok"] is False
            task = asyncio.create_task(post_lines(client, BODY))
            await asyncio.sleep(0.3)
            release.set()
            status, _, lines = await task
            resp = await client.get("/healthz")
            assert resp.status == 200
            assert await resp.json() == {"ok": True, "model_version": MODEL_VERSION, "build": "dev"}
            return status, lines

    status, lines = run(go())
    assert status == 200
    assert sum(1 for x in lines if x == {"type": "hb"}) >= 3
    assert lines[-1]["status"] == "ok"


def test_model_load_failure_gives_failed_internal(tmp_path, monkeypatch):
    monkeypatch.setattr("accent_scorer.service.LOAD_RETRY_S", 0.0)

    def broken():
        raise RuntimeError("cannot load /opt/hf/secret-path")

    log = LogSink()
    service = make_service(tmp_path, load_fn=broken, log=log)

    async def go():
        async with serve(service, wait_loaded=False) as client:
            for _ in range(200):
                if service.load_failed.is_set():
                    break
                await asyncio.sleep(0.01)
            return await post_lines(client, BODY)

    status, _, lines = run(go())
    assert status == 200 and lines[-1]["status"] == "failed" and lines[-1]["code"] == "internal"
    assert "secret-path" not in "\n".join(log.lines)


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer wrong"}, {"Authorization": TOKEN},
                                     {"Authorization": "Basic " + TOKEN}, {"Authorization": "Bearer " + TOKEN + "x"},
                                     {"Authorization": "Bearer " + TOKEN[:-1]}])
def test_missing_or_wrong_token_is_401(tmp_path, headers):
    status, _, _ = score_once(make_service(tmp_path), headers=headers)
    assert status == 401


@pytest.mark.parametrize("token", [None, "", "short-token", "x" * 31])
def test_unset_or_short_server_token_is_503_and_starts_no_job(tmp_path, token):
    calls = []
    service = make_service(tmp_path, token=token, score_fn=lambda p, s: calls.append(p) or ok_score(p, s))
    status, _, _ = score_once(service, headers=auth(token or "some-presented-token"))
    assert status == 503
    assert calls == []


@pytest.mark.parametrize("headers", [{}, {"Authorization": ""}, {"Authorization": "Bearer "}, {"Authorization": "bearer x"},
                                     {"Authorization": "Token x"}])
def test_no_or_malformed_token_is_401_even_when_not_configured(tmp_path, headers):
    # A caller with no token learns nothing about the configuration.
    status, _, _ = score_once(make_service(tmp_path, token=None, allowed_host=None), headers=headers)
    assert status == 401


@pytest.mark.parametrize("header", ["Bearer \udcff" + TOKEN, "Bearer \ud800", "Bearer  " + TOKEN, "Bearer " + TOKEN + " ",
                                    "Bearer " + TOKEN.upper()])
def test_odd_bearer_values_are_refused_without_an_error(tmp_path, header):
    service = make_service(tmp_path)
    assert service._authorized(service._presented(header)) is False


def test_an_unencodable_header_on_the_wire_is_401_not_500(tmp_path):
    async def go():
        async with serve(make_service(tmp_path)) as client:
            resp = await client.post("/v1/score", data=b"{}", headers={"Authorization": "Bearer \xff\xfe" + TOKEN})
            return resp.status

    assert run(go()) == 401


@pytest.mark.parametrize("host", [None, "", "https://example.supabase.co"])
def test_missing_or_malformed_allowed_host_is_503(tmp_path, host):
    status, _, _ = score_once(make_service(tmp_path, allowed_host=host))
    assert status == 503


def test_bad_body_is_400(tmp_path):
    service = make_service(tmp_path)
    for body in ({"key": KEY}, {"key": KEY, "urls": []}, {"key": KEY, "urls": [signed_url()] * 7}, b"nope",
                 b"x" * (70 * 1024)):
        status, _, _ = score_once(service, body=body)
        assert status == 400


def test_busy_is_429_with_retry_after_and_the_slot_frees_afterwards(tmp_path):
    release, started = threading.Event(), threading.Event()
    service = make_service(tmp_path, score_fn=blocking_score(release, started))

    async def go():
        async with serve(service) as client:
            first = asyncio.create_task(post_lines(client, BODY))
            for _ in range(300):
                if started.is_set():
                    break
                await asyncio.sleep(0.01)
            second = await post_lines(client, BODY)
            release.set()
            done = await first
            third = await post_lines(client, BODY)
            return done, second, third

    done, second, third = run(go())
    assert second[0] == 429 and second[1]["Retry-After"] == "30"
    assert done[0] == 200 and done[2][-1]["status"] == "ok"
    assert third[0] == 200 and third[2][-1]["status"] == "ok"


@pytest.mark.parametrize("url", [signed_url(host="other.supabase.co"), signed_url(scheme="http"),
                                 "https://u@example.supabase.co/storage/v1/object/sign/recordings_v2/a.mp3",
                                 "https://example.supabase.co/storage/v1/object/sign/other/a.mp3"])
def test_a_url_off_the_allow_list_downloads_nothing(tmp_path, url):
    fetched = []

    async def fetch(*args):
        fetched.append(args[1])
        return 1

    status, _, lines = score_once(make_service(tmp_path, fetch=fetch), body={"key": KEY, "urls": [signed_url(), url]})
    assert status == 200
    assert lines[-1]["status"] == "failed" and lines[-1]["code"] == "not_allowed_url"
    assert fetched == []


@pytest.mark.parametrize("code", ["too_large", "download_failed"])
def test_download_errors_map_to_their_code(tmp_path, code):
    async def fetch(*args):
        raise DownloadError(code)

    status, _, lines = score_once(make_service(tmp_path, fetch=fetch))
    assert lines[-1]["status"] == "failed" and lines[-1]["code"] == code and lines[-1]["score"] is None


@pytest.mark.parametrize("core, status, code", [
    ({"status": "unusable", "code": "mono_or_empty", "calls": 0}, "unusable", "mono_or_empty"),
    ({"status": "unusable", "code": "decode_failed", "calls": 0}, "unusable", "decode_failed"),
    ({"status": "unusable", "code": "too_long", "calls": 0}, "unusable", "too_long"),
    ({"status": "too_short", "code": None, "speech_seconds": 12.34, "calls": 1}, "too_short", None),
    ({"status": "failed", "code": "timeout", "calls": 0}, "failed", "timeout"),
    ({"status": "failed", "code": "internal", "reason": "ValueError: bad https://x"}, "failed", "internal"),
    ({"status": "failed", "code": None, "reason": "free text"}, "failed", "internal"),
    ({"status": "failed", "code": "not_allowed_url"}, "failed", "internal"),
    ({"status": "weird"}, "failed", "internal"),
    ({"status": "ok", "score": float("nan"), "calls": 1}, "failed", "internal"),
    ({"status": "ok", "score": None, "calls": 1}, "failed", "internal"),
    ({"status": "unusable", "code": "timeout"}, "failed", "internal"),
])
def test_core_outcomes_map_to_the_fixed_statuses_and_codes(tmp_path, core, status, code):
    _, _, lines = score_once(make_service(tmp_path, score_fn=lambda p, s: dict(core)))
    result = lines[-1]
    assert tuple(result) == RESULT_KEYS
    assert (result["status"], result["code"]) == (status, code)
    assert result["status"] in STATUSES and (result["code"] is None or result["code"] in CODES)
    if status != "ok":
        assert result["score"] is None
    if status == "too_short":
        assert result["speech_seconds"] == 12.3


def test_an_exception_in_the_scorer_is_failed_internal_with_no_free_text(tmp_path):
    log = LogSink()

    def boom(paths, should_stop):
        raise RuntimeError("leaked https://example.supabase.co/storage/v1/object/sign/recordings_v2/x?token=abc")

    _, _, lines = score_once(make_service(tmp_path, score_fn=boom, log=log))
    assert lines[-1]["status"] == "failed" and lines[-1]["code"] == "internal"
    assert "leaked" not in "\n".join(log.lines) and "leaked" not in str(lines)


def test_temp_files_are_removed_after_the_job(tmp_path):
    seen = []

    def check(paths, should_stop):
        seen.extend(paths)
        assert all(os.path.exists(p) for p in paths)
        return ok_score(paths, should_stop)

    score_once(make_service(tmp_path, score_fn=check))
    assert len(seen) == 2
    assert not any(os.path.exists(p) for p in seen)
    assert os.listdir(tmp_path) == []


def test_a_client_that_goes_away_stops_the_job_between_windows(tmp_path):
    release = threading.Event()
    got = []

    def windows(paths, should_stop):
        for _ in range(500):            # one "window" every 10 ms, a stop check before each
            code = should_stop()
            if code:
                got.append(code)
                return {"status": "failed", "code": code, "calls": 0}
            release.wait(0.01)
        return ok_score(paths, should_stop)

    log = LogSink()
    service = make_service(tmp_path, score_fn=windows, log=log)

    async def go():
        async with serve(service) as client:
            resp = await client.post("/v1/score", json=BODY, headers=auth())
            first = await resp.content.readline()
            assert first == b'{"type":"hb"}\n'
            resp.close()                # the client goes away mid-job
            for _ in range(300):
                if got and not service.busy:
                    break
                await asyncio.sleep(0.01)

    run(go())
    assert got == ["cancelled"]
    assert not service.busy
    job = log.events("job")[-1]
    assert job["status"] == "cancelled" and job["client_gone"] is True
    assert os.listdir(tmp_path) == []


def test_the_wall_limit_ends_the_job_as_failed_timeout(tmp_path):
    release = threading.Event()
    service = make_service(tmp_path, score_fn=blocking_score(release), wall_limit_s=0.4)
    _, _, lines = score_once(service)
    assert lines[-1]["status"] == "failed" and lines[-1]["code"] == "timeout"


def test_a_thread_that_misses_the_wall_limit_is_answered_and_keeps_the_slot(tmp_path, monkeypatch):
    monkeypatch.setattr("accent_scorer.service.STOP_GRACE_S", 0.1)
    release = threading.Event()

    def stuck(paths, should_stop):
        release.wait(5)                  # never checks should_stop
        return ok_score(paths, should_stop)

    service = make_service(tmp_path, score_fn=stuck, wall_limit_s=0.3)

    async def go():
        async with serve(service) as client:
            first = await post_lines(client, BODY)
            busy_while_stuck = await post_lines(client, BODY)
            release.set()
            for _ in range(300):
                if not service.busy:
                    break
                await asyncio.sleep(0.01)
            return first, busy_while_stuck, await post_lines(client, BODY)

    first, busy, after = run(go())
    assert first[2][-1]["code"] == "timeout"
    assert busy[0] == 429
    assert after[0] == 200 and after[2][-1]["status"] == "ok"


def test_heartbeats_are_never_more_than_the_interval_apart(tmp_path):
    import time

    stamps = []

    def slow(paths, should_stop):
        time.sleep(0.5)
        return ok_score(paths, should_stop)

    service = make_service(tmp_path, score_fn=slow, heartbeat_s=0.1)

    async def go():
        async with serve(service) as client:
            resp = await client.post("/v1/score", json=BODY, headers=auth())
            while True:
                line = await resp.content.readline()
                if not line:
                    break
                stamps.append(time.monotonic())

    run(go())
    gaps = [b - a for a, b in zip(stamps, stamps[1:], strict=False)]
    assert len(stamps) >= 4 and max(gaps) < 0.35
