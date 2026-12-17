"""``talk`` on the laptop: the camera thread, the microphone, the speakers and the real providers.

``run_talk`` picks the providers (``--stt sarvam|windows``, ``--tts inworld|windows``; the cloud one
when its key is set, else Windows), names every outside provider in one line, writes her face-line
pool with one model call and prepares its audio, then runs ``talk_mode.TalkSession``.
``--say TEXT`` speaks one line and reports the time to first audio; ``--check-stt`` transcribes one
utterance (from the microphone, or a clip the Windows voice speaks when nobody talks) and reports
end of speech to text; ``--dry-run`` runs a scripted virtual conversation with fakes (no camera,
microphone, speakers, key or network).
"""

from __future__ import annotations

import asyncio
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np

from . import scene
from .camera import MeetLike, as_frame, default_backend, dshow_names, load_analyser, model_dir, open_camera, pick_camera, read_rgb
from .common import JsonlWriter, all_keys, frames_allowed, key_for, run_dir
from .models import PROVIDERS, real_callers, vision_messages
from .talk_audio import FRAME_MS, SAMPLE_RATE, Endpointer, Microphone, Segment, SilentPlayer, SoundPlayer, Utterance, wav_bytes
from .talk_face import FaceTalk, TalkFaceConfig
from .talk_llm import LinePool, StreamingCaller, generate_pool
from .talk_mode import TalkConfig, TalkSession, info_lines, run_virtual, virtual_session, write_outputs
from .talk_speech import InworldTts, SarvamStt, TtsResult, WindowsHelper, WindowsStt, WindowsTts


def choose(stt: str | None, tts: str | None) -> tuple[str, str]:
    """The providers: as given, else the cloud one when its key is set, else Windows."""
    return (stt or ("sarvam" if key_for("sarvam") else "windows"), tts or ("inworld" if key_for("inworld") else "windows"))


def provider_lines(stt: str, tts: str) -> list[str]:
    mic = {"sarvam": "Sarvam (api.sarvam.ai), saaras:v4, en-IN", "windows": "nobody (the Windows recogniser on this laptop)"}[stt]
    voice = {
        "inworld": "Inworld (api.inworld.ai) turns her words into her voice",
        "windows": "the Windows voice on this laptop speaks her words",
    }[tts]
    return [
        "Outside providers: camera frames go to DeepSeek (api.deepseek.com), deepseek-flash, one frame every 10 s, at each"
        " face-missing start and end, when a second face has been in view for 2 s, and on a camera question; microphone"
        f" audio goes to {mic}.",
        f"Text only: what you said (as text) and the camera facts go to DeepSeek for her replies; {voice}.",
    ]


def next_frame(cap: Any, stop: Any, read: Any = None, wait_s: float = 0.01) -> Any:
    """The next camera picture, or None after a short wait (no busy loop when the camera gives none)."""
    got = (read or read_rgb)(cap)
    if got is None:
        stop.wait(wait_s)
    return got


class Helpers:
    """The Windows speech helpers of one run; every helper started is closed, even one whose
    start-up check failed."""

    def __init__(self, factory: Any = None) -> None:
        self.factory = factory or WindowsHelper
        self.started: list[Any] = []

    def get(self) -> Any:
        h = self.factory()
        self.started.append(h)  # kept before start(): a failed PING still gets closed
        h.start()
        return h

    def close_all(self) -> None:
        for h in self.started:
            try:
                h.close()
            except Exception:  # noqa: BLE001, S110 - closing is best effort
                pass


class CameraWorker(threading.Thread):
    """Camera -> (meet-like) -> the face detector at ``fps``; samples go to the session on the loop."""

    def __init__(self, args: Any, loop: asyncio.AbstractEventLoop, clock: Any, window: bool) -> None:
        super().__init__(daemon=True)
        self.args = args
        self.loop = loop
        self.clock = clock
        self.window = window
        self.session: TalkSession | None = None
        self.stop = threading.Event()
        self.quit = threading.Event()
        self.ready = threading.Event()
        self.rgb: Any = None
        self.error = ""
        self.name_ = "?"

    def run(self) -> None:
        try:
            analyser = load_analyser(model_dir())
            backend = self.args.backend or default_backend()
            index, _ = pick_camera(self.args.camera, backend)
            if index is None:
                raise RuntimeError("no colour camera")
            names = dshow_names() if backend == "dshow" else []
            self.name_ = names[index] if index < len(names) else f"index {index}"
            cap = open_camera(index, backend)
            if cap is None:
                raise RuntimeError(f"camera {index} did not open")
            meet = MeetLike(self.args.meet_kbps) if self.args.meet_like else None
        except Exception as exc:  # noqa: BLE001
            self.error = f"{type(exc).__name__}: {exc}"
            self.ready.set()
            return
        cv2 = None
        if self.window:
            import cv2 as _cv2

            cv2 = _cv2
        interval = max(20, int(round(1000 / self.args.fps)))
        next_t = 0
        self.ready.set()
        try:
            while not self.stop.is_set():
                got = next_frame(cap, self.stop)
                if got is None:
                    continue
                t = self.clock()
                rgb = meet.process(got, t) if meet is not None else got
                if rgb is None:
                    continue
                self.rgb = rgb
                if t >= next_t and self.session is not None:
                    next_t = max(next_t + interval, t)
                    faces = analyser.analyse(as_frame(rgb, t), None).faces
                    self.loop.call_soon_threadsafe(self.session.feed_faces, t, list(faces), int(rgb.shape[1]), int(rgb.shape[0]))
                if cv2 is not None and self.session is not None:
                    _draw(cv2, rgb, self.session.status())
                    key = cv2.waitKey(1) & 0xFF
                    if key == ord("q"):
                        self.quit.set()
                    elif key in (ord("f"), ord("m")):
                        self.loop.call_soon_threadsafe(self.session.on_key, chr(key))
        finally:
            cap.release()
            analyser.close()
            if cv2 is not None:
                cv2.destroyAllWindows()


def _draw(cv2: Any, rgb: Any, st: dict[str, Any]) -> None:
    bgr = rgb[:, :, ::-1].copy()
    scale = 960 / bgr.shape[1]
    bgr = cv2.resize(bgr, (960, int(bgr.shape[0] * scale)))
    if st["missing"]:
        status, colour = f"FACE MISSING {st['missing_s']:.1f} s", (0, 0, 230)
    elif st["faces"] > 0:
        status, colour = "FACE OK", (0, 170, 0)
    else:
        status, colour = "NO FACE (not missing yet)", (0, 150, 230)
    cv2.rectangle(bgr, (0, 0), (960, 70), (0, 0, 0), -1)
    cv2.putText(bgr, status, (16, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.4, colour, 3, cv2.LINE_AA)
    h = bgr.shape[0]
    rows = [
        f"faces {st['faces']} | video {st['video']} | episodes {st['episodes']} | f = false trigger, m = miss, q = quit",
        "note: " + (st["note"] or "-")[:120],
        "heard: " + (st["heard"] or "-")[:120],
        "Lexy: " + (st["said"] or "-")[:120],
    ]
    cv2.rectangle(bgr, (0, h - 96), (960, h), (0, 0, 0), -1)
    for i, row in enumerate(rows):
        cv2.putText(bgr, row, (12, h - 76 + 22 * i), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (230, 230, 230), 1, cv2.LINE_AA)
    cv2.imshow("Lexy lab - talk", bgr)


def _make_stt(name: str, session: Any, helper: WindowsHelper | None) -> Any:
    if name == "sarvam":
        key = key_for("sarvam")
        if not key:
            raise SystemExit("FAIL  --stt sarvam: no key. Set SARVAM_API_KEY (the launcher loads it), or use --stt windows.")
        return SarvamStt(key, session)
    assert helper is not None
    return WindowsStt(helper)


def _make_tts(name: str, session: Any, helper: WindowsHelper | None) -> Any:
    if name == "inworld":
        key = key_for("inworld")
        if not key:
            raise SystemExit("FAIL  --tts inworld: no key. Set INWORLD_API_KEY (the launcher loads it), or use --tts windows.")
        return InworldTts(key, session)
    assert helper is not None
    return WindowsTts(helper)


async def _prepare_audio(tts: Any, lines: list[str], concurrency: int) -> tuple[dict[str, TtsResult], list[str]]:
    sem = asyncio.Semaphore(concurrency)
    cache: dict[str, TtsResult] = {}
    errors: list[str] = []

    async def one(text: str) -> None:
        async with sem:
            res = await tts.synth(text)
        if res.ok:
            cache[text] = res
        else:
            errors.append(res.error)

    await asyncio.gather(*(one(x) for x in dict.fromkeys(lines)))
    return cache, errors


def clip_utterance(path: Path) -> Utterance:
    """A WAV file (mono or the first channel, 16-bit) as an utterance at 16 kHz."""
    import wave

    from .talk_audio import resample

    with wave.open(str(path), "rb") as w:
        rate, channels, width = w.getframerate(), w.getnchannels(), w.getsampwidth()
        raw = w.readframes(w.getnframes())
    if width != 2:
        raise SystemExit("FAIL  --clip must be a 16-bit WAV file")
    pcm = np.frombuffer(raw, dtype=np.int16)[::channels].astype(np.float32) / 32768.0
    pcm16 = (np.clip(resample(pcm, rate, SAMPLE_RATE), -1, 1) * 32767).astype(np.int16)
    ms = int(pcm16.size * 1000 / SAMPLE_RATE)
    return Utterance(pcm16, 0, ms, ms, ms, False)


def _play_once(res: TtsResult, mute: bool, timeout_s: float = 15.0) -> None:
    done = threading.Event()
    on_event = lambda kind, _seg, _t: done.set() if kind in ("done", "cut") else None  # noqa: E731
    player = SilentPlayer(on_event) if mute else SoundPlayer(on_event)
    player.start()
    try:
        player.enqueue(Segment(1, "", "say", False, res.samples(), res.rate))
        done.wait(timeout_s)
        time.sleep(0.2)
    finally:
        player.stop_stream()


def run_talk(args: Any) -> int:
    """The command: Ctrl+C ends a run quietly (the summary is written first), exit code 130."""
    try:
        return asyncio.run(run_talk_async(args))
    except KeyboardInterrupt:
        print("Stopped (Ctrl+C).")
        return 130


async def run_talk_async(args: Any) -> int:
    if args.dry_run:
        return await run_dry(args)
    import aiohttp

    stt_name, tts_name = choose(args.stt, args.tts)
    helpers = Helpers()

    async with aiohttp.ClientSession() as http:
        try:
            if args.say:
                return await _say_once(args, tts_name, http, helpers.get)
            if args.check_stt:
                return await _check_stt(args, stt_name, http, helpers.get)
            return await _run_live(args, stt_name, tts_name, http, helpers.get)
        finally:
            helpers.close_all()


async def _say_once(args: Any, tts_name: str, http: Any, helper: Any) -> int:
    tts = _make_tts(tts_name, http, helper() if tts_name == "windows" else None)
    print(
        f"Lexy lab: talk --say. Her words go to {tts.provider_line if tts_name == 'inworld' else 'nobody (Windows voice on this laptop)'}."
    )
    res = await tts.synth(args.say)
    if not res.ok:
        print(f"FAIL  {tts_name}: {res.error} ({res.error_detail.split(':')[0] if res.error_detail else 'no detail'}) after {res.ms} ms")
        return 2
    secs = (res.pcm.size if res.pcm is not None else 0) / res.rate
    print(
        f"{tts_name}: first audio after {res.first_audio_ms} ms; whole line ready after {res.ms} ms; {secs:.1f} s of audio at {res.rate} Hz."
    )
    _play_once(res, args.mute)
    print("Played into nothing (--mute)." if args.mute else "Played through the default speakers.")
    return 0


async def _check_stt(args: Any, stt_name: str, http: Any, helper: Any) -> int:
    from r1_watch.vad import SileroVad

    stt = _make_stt(stt_name, http, helper() if stt_name == "windows" else None)
    print(f"Lexy lab: talk --check-stt. Microphone audio goes to {stt.provider_line}.")
    listen_s = max(2.0, float(args.seconds or 6.0))
    vad = SileroVad(str(Path(model_dir()) / "silero_vad.onnx"))
    ep = Endpointer(vad.new_stream)
    loop = asyncio.get_running_loop()
    got: asyncio.Future[Utterance] = loop.create_future()
    t0 = time.monotonic()

    def on_frame(frame: np.ndarray, mono: float) -> None:
        t = int((mono - t0) * 1000) - FRAME_MS

        def feed() -> None:
            for kind, value in ep.feed(frame, t):
                if kind == "end" and not got.done():
                    got.set_result(value)

        loop.call_soon_threadsafe(feed)

    utt: Utterance | None = None
    end_t: int | None = None
    source = ""
    if args.clip:
        utt = clip_utterance(Path(args.clip))
        source = f"clip {Path(args.clip).name}"
    elif not args.mute:
        mic = Microphone(on_frame)
        mic.start()
        print(f"Microphone: {mic.name}. Say one sentence now (listening up to {listen_s:.0f} s) ...")
        try:
            utt = await asyncio.wait_for(got, timeout=listen_s)
            source = "microphone"
            end_t = utt.decided_ms
        except TimeoutError:
            utt = None
        finally:
            mic.stop()
    if utt is None:
        print("No microphone speech (or --mute): using a clip the Windows voice speaks instead; the microphone stays closed.")
        w = WindowsTts(helper() if stt_name != "windows" else stt.helper)
        clip = await w.synth("Hello Lexy, can you see me? I am wearing a blue shirt today.")
        if not clip.ok or clip.pcm is None:
            print("FAIL  could not make the clip")
            return 2
        utt = Utterance(clip.pcm, 0, 0, int(clip.pcm.size * 1000 / SAMPLE_RATE), 0, False)
        source = "Windows voice clip"
        end_t = None
    sent = time.monotonic()
    res = await stt.transcribe(utt)
    took = int((time.monotonic() - sent) * 1000)
    if not res.ok:
        print(f"FAIL  {stt_name}: {res.error} ({res.error_detail.split(':')[0] if res.error_detail else 'no detail'}) after {took} ms")
        return 2
    wait = (
        ""
        if end_t is None
        else f"; end of speech -> text {utt.decided_ms - utt.end_ms + took} ms (silence wait {utt.decided_ms - utt.end_ms} ms + call {took} ms)"
    )
    print(f'{stt_name} ({source}, {utt.duration_ms / 1000:.1f} s of audio): "{res.text}"; call {took} ms{wait}.')
    return 0


async def _run_live(args: Any, stt_name: str, tts_name: str, http: Any, helper: Any) -> int:
    from r1_watch.vad import SileroVad

    callers, problems = real_callers(["deepseek"], http)
    if problems:
        print("FAIL  " + problems[0] + " (her replies and the scene notes need DeepSeek; --dry-run needs nothing)")
        return 2
    pool_caller = callers["deepseek"]
    key = key_for("deepseek")
    assert key
    llm = StreamingCaller(PROVIDERS["deepseek"], key, http)
    win = helper() if "windows" in (stt_name, tts_name) else None
    win2 = helper() if stt_name == "windows" and tts_name == "windows" else win
    stt = _make_stt(stt_name, http, win2)
    tts = _make_tts(tts_name, http, win)
    if stt_name == "windows":
        print(f"Windows recogniser loaded in {await stt.warm()} ms.")
    out = run_dir(Path(args.out), "talk")
    media_dir: Path | None = None
    if args.save_media:
        ok, free = frames_allowed(out)
        media_dir = out / "media" if ok else None
        if media_dir is None:
            print(f"WARNING: only {free:.0f} MB free; no audio or frames will be saved (needs 150 MB).")
        else:
            media_dir.mkdir(parents=True, exist_ok=True)
    print("Lexy lab: talk. A spoken practice chat with Lexy while the camera watches. Nothing here touches production.")
    for line in provider_lines(stt_name, tts_name):
        print(line)
    print("Audio and frames are saved: " + ("yes, in " + str(media_dir) if media_dir else "no") + f". Output: {out}")

    log = JsonlWriter(out / "transcript.jsonl")
    print("Writing her face lines (one DeepSeek call) ...")
    pool = LinePool()
    kept, report = await generate_pool(pool_caller)
    pool.install(kept)
    log.write(
        {
            "kind": "pool",
            "ok": report.ok,
            "ms": report.latency_ms,
            "error": report.error,
            "kept": report.kept,
            "dropped": report.dropped,
            "sources": {k: pool.source(k) for k in ("first", "repeat", "past", "ack", "stalled", "second_person")},
        }
    )
    print(
        f"  pool: {'generated' if report.ok else 'FIXED lines (generation failed: ' + report.error + ')'} in {report.latency_ms} ms; kept {report.kept}; dropped {len(report.dropped)}"
    )
    t_audio = time.perf_counter()
    cache, errors = await _prepare_audio(
        tts,
        [x for _k, x in pool.all_lines()] + [x for x in ("Let's carry on.", "You were saying something, please go on.")],
        4 if tts_name == "inworld" else 1,
    )
    print(
        f"  audio for {len(cache)} lines ready in {time.perf_counter() - t_audio:.1f} s"
        + (f" ({len(errors)} failed: {sorted(set(errors))})" if errors else "")
    )

    loop = asyncio.get_running_loop()
    t0 = time.monotonic()

    def clock() -> int:
        return int((time.monotonic() - t0) * 1000)

    def ms(mono: float) -> int:
        return int((mono - t0) * 1000)

    # the watcher's face engine blocks a later ``import sounddevice`` (it keeps MediaPipe off the
    # audio devices); talk needs the microphone and speakers, so import it before the detector loads
    import sounddevice  # noqa: F401

    camera = CameraWorker(args, loop, clock, not args.no_window)
    camera.start()
    print("Starting the camera and the face detector ...")
    await asyncio.to_thread(camera.ready.wait, 20.0)
    if camera.error:
        print(f"FAIL  camera: {camera.error}")
        log.close()
        return 2

    async def noter() -> tuple[dict[str, Any] | None, str]:
        from .modes import frame_jpeg

        rgb = camera.rgb
        if rgb is None:
            return None, "no_frame"
        jpeg = frame_jpeg(rgb, 640)
        if jpeg is None:
            return None, "no_jpeg"
        if media_dir is not None:
            (media_dir / f"note-{clock()}.jpg").write_bytes(jpeg)
        res = await pool_caller.call(
            vision_messages(scene.PROMPT, jpeg, "low"), max_tokens=200, timeout_s=4.0, json_mode=True, temperature=0.0
        )
        if not res.ok:
            return None, res.error
        return scene.validate_note(res.text)

    def save_utt(utt: Utterance, n: int) -> None:
        if media_dir is not None:
            (media_dir / f"heard-{n:03d}.wav").write_bytes(wav_bytes(utt.pcm))

    vad = SileroVad(str(Path(model_dir()) / "silero_vad.onnx"))
    session_box: dict[str, TalkSession] = {}

    def on_play(kind: str, seg: Segment, mono: float) -> None:
        loop.call_soon_threadsafe(session_box["s"].on_player_event, kind, seg, ms(mono))

    player = SilentPlayer(on_play) if args.mute else SoundPlayer(on_play)
    session = TalkSession(
        TalkConfig(
            headphones=args.headphones, note_every_ms=int(args.note_every * 1000), compliments=not getattr(args, "no_compliments", False)
        ),
        clock=clock,
        endpointer=Endpointer(vad.new_stream),
        stt=stt,
        tts=tts,
        llm=llm,
        noter=noter,
        player=player,
        face=FaceTalk(
            TalkFaceConfig(absent_s=args.absent_s, fps=args.fps, coverage=args.coverage, ratio=args.ratio, repeat_s=args.repeat_s), pool
        ),
        pool=pool,
        log=log,
        audio_cache=cache,
        secrets=all_keys(),
        save_utterance=save_utt if media_dir is not None else None,
    )
    session_box["s"] = session
    camera.session = session
    mic = Microphone(lambda frame, mono: loop.call_soon_threadsafe(session.feed_audio, frame, ms(mono) - FRAME_MS))
    player.start()
    mic.start()
    print(
        f"Camera: {camera.name_}. Microphone: {mic.name}. Speakers: {player.name}. "
        + ("Headphones: you may talk over her." if args.headphones else "No headphones: the microphone is off while she speaks.")
        + (" Keys in the window: f, m, q." if not args.no_window else " Ctrl+C stops.")
    )
    await session.start()
    started = clock()  # --seconds counts the conversation, not the camera warm-up
    try:
        while not camera.quit.is_set():
            t = clock()
            if args.seconds and t - started >= args.seconds * 1000:
                break
            session.tick(t)
            await asyncio.sleep(0.05)
    except (KeyboardInterrupt, asyncio.CancelledError):
        print("Stopped.")
    finally:
        mic.stop()
        await session.stop()
        player.stop()
        player.stop_stream()
        camera.stop.set()
        await asyncio.to_thread(camera.join, 5.0)
    info = {
        "Camera": camera.name_,
        **info_lines(args, stt.provider_line, tts.provider_line),
        "Face lines": "generated" if report.ok else "fixed (generation failed)",
        "Device latency the driver reported (output / input)": f"{_ms_or_dash(player.delay_ms)} / {_ms_or_dash(mic.delay_ms)}",
    }
    md = write_outputs(out, session, info)
    log.close()
    print()
    print(md)
    print(f"Saved: {out / 'transcript.jsonl'} and {out / 'summary.md'}")
    return 0


def _ms_or_dash(v: int | None) -> str:
    return "-" if v is None else f"{v} ms"


async def run_dry(args: Any) -> int:
    """A scripted 60 s conversation on a virtual clock with fakes: answers, a camera question, the
    face away for 22 s with a question asked meanwhile, then back."""
    speech = [
        (4000, 6000, "I worked in sales for five years."),
        (12000, 13500, "Can you see me?"),
        (30000, 31500, "How long will this take?"),
    ]
    out = run_dir(Path(args.out), "talk-dry")
    log = JsonlWriter(out / "transcript.jsonl")
    print("Lexy lab: talk --dry-run. A scripted conversation with fakes: no camera, microphone, speakers, key or network.")
    session, clock, player, _fakes = virtual_session(speech, log=log, say=print, compliments=not getattr(args, "no_compliments", False))
    await run_virtual(session, clock, player, until_ms=60_000, speech=speech, faces_at=lambda t: 0 if 20_000 <= t < 42_000 else 1)
    md = write_outputs(out, session, {"Run": "DRY RUN (fakes, virtual clock)", **info_lines(args, "fake", "fake")})
    log.close()
    print()
    print(md)
    print(f"Saved: {out / 'transcript.jsonl'} and {out / 'summary.md'}")
    return 0
