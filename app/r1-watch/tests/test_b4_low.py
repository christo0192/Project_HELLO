"""Task B4: the LOW items of the independent review, each proven."""

from __future__ import annotations

import asyncio
import gzip
from pathlib import Path
from typing import Any

import aiohttp
import numpy as np
import pytest
from aiohttp import web
from fake_api import start

from r1_watch.transfer import JobBudget, TransferError, download, part_chunks, upload_parts

HOSTS = frozenset({"127.0.0.1"})


def run(coro: Any) -> Any:
    return asyncio.run(coro)


# ── downloads ask for identity encoding and refuse an encoded body ────────────


def test_low_downloads_ask_for_identity_and_refuse_an_encoded_body(tmp_path: Path) -> None:
    seen: list[str | None] = []
    body = b"x" * 50_000

    async def plain(request: web.Request) -> web.Response:
        seen.append(request.headers.get("Accept-Encoding"))
        return web.Response(body=body)

    async def gz(request: web.Request) -> web.Response:
        packed = gzip.compress(body)
        return web.Response(body=packed, headers={"Content-Encoding": "gzip", "Content-Length": str(len(packed))})

    async def main() -> None:
        app = web.Application()
        app.router.add_get("/plain", plain)
        app.router.add_get("/gz", gz)
        runner, url = await start(app)
        try:
            async with aiohttp.ClientSession(auto_decompress=True) as http:
                n = await download(http, url + "/plain", str(tmp_path / "a.bin"), HOSTS, JobBudget())
                assert n == len(body) and (tmp_path / "a.bin").read_bytes() == body
                assert seen == ["identity"]
                with pytest.raises(TransferError) as err:
                    await download(http, url + "/gz", str(tmp_path / "b.bin"), HOSTS, JobBudget())
                assert err.value.word == "download_failed" and not (tmp_path / "b.bin").exists()
        finally:
            await runner.cleanup()

    run(main())


# ── uploads stream each part from the file, off the event loop ────────────────


def test_low_upload_parts_are_streamed_in_bounded_pieces(tmp_path: Path) -> None:
    data = np.random.default_rng(7).integers(0, 256, 12 * 1024 * 1024 + 123, dtype=np.uint8).tobytes()
    path = tmp_path / "out.mp4"
    path.write_bytes(data)
    got: dict[int, bytes] = {}

    async def put(request: web.Request) -> web.Response:
        n = int(request.match_info["n"])
        assert request.headers["Content-Length"] == str(request.content_length)
        got[n] = await request.read()
        return web.Response(status=200, headers={"ETag": f'"e{n}"'})

    async def main() -> None:
        pieces = [len(b) async for b in part_chunks(str(path), 5, 3 * 1024 * 1024 + 10, chunk=1024 * 1024)]
        assert pieces == [1024 * 1024] * 3 + [10]
        app = web.Application(client_max_size=64 * 1024 * 1024)
        app.router.add_put("/p/{n}", put)
        runner, url = await start(app)
        ticks = 0
        stop = asyncio.Event()

        async def ticker() -> None:  # the loop keeps running while parts are read and sent
            nonlocal ticks
            while not stop.is_set():
                ticks += 1
                await asyncio.sleep(0.001)

        t = asyncio.create_task(ticker())
        try:
            async with aiohttp.ClientSession() as http:
                urls = [f"{url}/p/{i}" for i in (1, 2, 3)]
                out = await upload_parts(http, str(path), urls, 5 * 1024 * 1024, HOSTS, JobBudget())
        finally:
            stop.set()
            await t
            await runner.cleanup()
        assert [o["n"] for o in out] == [1, 2, 3] and b"".join(got[i] for i in (1, 2, 3)) == data
        assert ticks > 3

    run(main())


# ── media files are opened with an explicit demuxer and the file protocol only ─


@pytest.mark.media
def test_low_a_playlist_that_claims_to_be_an_mp4_is_never_followed(tmp_path: Path) -> None:
    from media_helpers import make_mp4, make_ogg, picture, tone

    from r1_watch.mediafile import MediaError, container_format, probe

    real = tmp_path / "real.mp4"
    make_mp4(str(real), 1.0, lambda t: picture(320, 180), fps=5)
    assert container_format(str(real)) == "mov" and probe(str(real)).has_video
    ogg = tmp_path / "a.ogg"
    make_ogg(str(ogg), tone(1.0))
    assert container_format(str(ogg)) == "ogg" and probe(str(ogg)).has_audio
    fake = tmp_path / "video.mp4"  # a downloaded "MP4" that is really a playlist of a local file
    fake.write_text(f"#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n{real.as_posix()}\n#EXT-X-ENDLIST\n", encoding="utf-8")
    with pytest.raises(MediaError):
        probe(str(fake))
    concat = tmp_path / "c.mp4"
    concat.write_text(f"ffconcat version 1.0\nfile '{real.as_posix()}'\n", encoding="utf-8")
    with pytest.raises(MediaError):
        probe(str(concat))
    # the bundled FFmpeg already refuses these two through its own guess; the explicit demuxer makes
    # that independent of FFmpeg's build and defaults: anything that is not MP4 or OGG by its first
    # bytes never reaches FFmpeg at all
    for path in (fake, concat):
        with pytest.raises(MediaError):
            container_format(str(path))


# ── nothing reaches the temporary capture before a candidate is established ───


def test_low_no_capture_while_the_candidate_is_unclear() -> None:
    from fake_recall import participant_event, video_message
    from identity_helpers import T0, build

    from r1_watch.testing import face_spec, fake_video_payload

    class Rec:
        def __init__(self) -> None:
            self.writes: list[int] = []

        def write(self, pid: int, kind: str, t_ms: int, data: bytes) -> None:
            self.writes.append(pid)

        def gap(self, pid: int, kind: str) -> None:
            pass

        def energy(self, *_a: Any, **_k: Any) -> None:
            pass

        def mark(self, *_a: Any, **_k: Any) -> None:
            pass

        def role(self, *_a: Any, **_k: Any) -> None:
            pass

        def close(self) -> None:
            pass

    rec = Rec()
    pipe, _outs, bind = build(capture=rec)
    bot = bind.recall_bot_id
    for pid in (101, 102):
        pipe.handle(participant_event(bot, "join", pid, T0), T0)
    for i in range(300):  # 30 s: two guests, nobody can be told to be the candidate
        t = T0 + i * 100
        if i == 150:
            pipe.handle(participant_event(bot, "leave", 102, t), t + 300)
        for pid in (101, 102) if i < 150 else (101,):
            pipe.handle(video_message(bot, pid, t, fake_video_payload(faces=[face_spec(who=pid - 100)], key=(i % 20 == 0))), t + 300)
        if i % 2 == 0:
            pipe.tick(t + 300)
        if i == 149:
            assert pipe.tracker.candidate_id is None and rec.writes == []  # unclear: nothing on disk
    assert pipe.tracker.candidate_id == 101
    assert rec.writes and set(rec.writes) == {101}
    pipe.finish()


# ── step 3: the evaluation store never holds its lock across a disk walk ──────


def test_s3_eval_sweep_does_not_block_the_calls_writing_frames(tmp_path: Path) -> None:
    import threading

    from r1_watch.evalcap import EvalStore
    from r1_watch.testing import default_bind

    store = EvalStore(str(tmp_path / "eval"), call_bytes=10**9, total_bytes=10**9, min_free_bytes=0, encode=lambda f: b"x")
    writer = store.open(__import__("dataclasses").replace(default_bind(), capture=True))
    assert writer is not None
    walking = threading.Event()
    release = threading.Event()
    real = store._measure

    def slow_measure() -> int:
        walking.set()
        release.wait(5)
        return real()

    store._measure = slow_measure  # type: ignore[method-assign]
    sweeper = threading.Thread(target=store.sweep)
    sweeper.start()
    assert walking.wait(5)
    took = {}

    def reserve() -> None:
        took["ok"] = store.reserve(writer, 10)

    t = threading.Thread(target=reserve)
    t.start()
    t.join(1.0)
    alive = t.is_alive()
    release.set()
    sweeper.join(5)
    t.join(5)
    assert not alive and took["ok"]  # a call's frame was not held up by the walk
