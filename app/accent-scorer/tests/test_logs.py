"""No log line ever carries a URL, the token, the key in clear, a pitch value or an exception message."""

from __future__ import annotations

import io
import json
import threading

from conftest import KEY, TOKEN, LogSink, auth, blocking_score, make_service, post_lines, run, serve, signed_url

from accent_scorer import log as log_module
from accent_scorer.download import DownloadError
from accent_scorer.service import key_hash

URLS = [signed_url("phone-a-egress.mp3"), signed_url("phone-b-egress.mp3")]
FORBIDDEN = [KEY, TOKEN, "supabase", "storage/v1", "recordings_v2", "token=", "phone-a-egress", "f0_median", "123.4",
             "pitch", "leaked-message"]


def scenario_logs(tmp_path) -> list[str]:
    log = LogSink()

    async def raising_fetch(*args):
        raise DownloadError("download_failed")

    def boom(paths, should_stop):
        raise RuntimeError("leaked-message " + URLS[0])

    async def go():
        for kwargs in ({}, {"fetch": raising_fetch}, {"score_fn": boom}, {"token": "short"}):
            service = make_service(tmp_path, log=log, **kwargs)
            async with serve(service) as client:
                await post_lines(client, {"key": KEY, "urls": URLS})
                await post_lines(client, {"key": KEY, "urls": URLS + [signed_url(host="other.test")]})
                await post_lines(client, {"key": KEY, "urls": URLS}, headers={"Authorization": "Bearer " + TOKEN + "nope"})
                await post_lines(client, {"key": KEY, "urls": "not-a-list " + URLS[0]})
        release = threading.Event()
        service = make_service(tmp_path, log=log, score_fn=blocking_score(release))
        async with serve(service) as client:
            import asyncio

            first = asyncio.create_task(post_lines(client, {"key": KEY, "urls": URLS}))
            await asyncio.sleep(0.2)
            await post_lines(client, {"key": KEY, "urls": URLS})       # busy
            release.set()
            await first

    run(go())
    return log.lines


def test_no_log_line_contains_a_url_the_token_the_key_or_pitch(tmp_path):
    lines = scenario_logs(tmp_path)
    assert len(lines) > 10
    for line in lines:
        for bad in FORBIDDEN:
            assert bad not in line, (bad, line)
        assert "http" not in line, line
        assert "Bearer" not in line, line


def test_every_job_logs_one_line_with_the_key_hash_and_counts(tmp_path):
    lines = [json.loads(x) for x in scenario_logs(tmp_path)]
    jobs = [x for x in lines if x["event"] == "job"]
    assert jobs and all(j["key_hash"] == key_hash(KEY, TOKEN) and len(j["key_hash"]) == 12 for j in jobs)
    assert set(jobs[0]) >= {"rid", "key_hash", "status", "code", "speech_s", "calls", "urls", "download_s", "score_s",
                            "total_s", "speech_capped", "client_gone"}
    refused = {x["reason"] for x in lines if x["event"] == "refused"}
    assert refused == {"unauthorized", "bad_body", "busy", "not_configured"}


def test_the_log_writer_emits_one_json_line(monkeypatch):
    buf = io.StringIO()
    monkeypatch.setattr(log_module.sys, "stdout", buf)
    log_module.log("job", rid="abc", status="ok")
    out = buf.getvalue()
    assert out.count("\n") == 1
    assert json.loads(out)["event"] == "job"


def test_auth_header_never_matters_for_healthz(tmp_path):
    async def go():
        async with serve(make_service(tmp_path)) as client:
            a = await client.get("/healthz")
            b = await client.get("/healthz", headers=auth("wrong"))
            return a.status, b.status

    assert run(go()) == (200, 200)
