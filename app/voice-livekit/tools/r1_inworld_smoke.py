#!/usr/bin/env python3
"""Listen to R1's Inworld TTS-2 voices before the switch goes on (owner decision 2026-12-13).

``R1_TTS_PROFILE=inworld`` (``r1_tts.inworld_voice_set``, ``r1_inworld``) ships dark.  This tool
speaks R1's sample lines through the SAME classes the worker uses, on the real Inworld service,
and writes one WAV per utterance so a person can listen before the profile is set on
project-hello-voice.  It is NOT in the worker image and the worker never imports it.  Its pure
helpers import without the SDK; the transports import the SDK (livekit-agents 1.6.4,
livekit-plugins-inworld 1.6.4, aiohttp) lazily.

Usage:
    python tools/r1_inworld_smoke.py --out FOLDER [--list-voices] [--voices Sarah,Zoe,Zadie]
        [--style-interviewer WORDS] [--style-learner WORDS] [--delivery-mode STABLE|BALANCED|CREATIVE]
        [--tokenizer blingfire|basic] [--no-lines] [--no-cache-path]

The key: ``INWORLD_API_KEY`` from the environment only.  It is never printed: every string this
tool writes, errors included, passes through ``redact``.

What it does, in order (exit 0 only when every step passed; 1 on any failure; 2 on bad usage):

1. ``--list-voices``: lists the English voices of the account (voiceId, description, tags) and
   checks that every id in ``r1_tts.INWORLD_SPEAKERS`` (or ``--voices``) is there.  A missing id
   fails: put the real ids in the "Inworld voice ids" block of ``r1_tts.py``.
2. Each role speaks the sample lines through ``r1_inworld.R1InworldTTS``, driven exactly as the
   session drives it: ``bind_voice(role)`` in the speech's own task, then ``r1_tts.flush_tts``
   (the early flush, ``R1_TTS_FLUSH_MIN_CHARS``) over a stream-per-call synth that mirrors the
   SDK's default ``tts_node``.  The text arrives in small pieces, as a language model's does.
3. ``--voices`` auditions each listed id on one short line per role.
4. One line per role through the line cache's own ``InworldSynthesizer`` (the REST path).

It prints the time to first audio of every utterance, and the cold first connection apart from
the warm median.  The sample lines cover the risky shapes: amounts and slashes ("$9,000",
"$500/$1000", "24/7", "9/10"), short capitals ("IK", "EMI", "LinkedIn"), an all-capitals first
name, a sentence over 120 characters, and the chunk sequence a model can stream when it writes a
bracket itself (``"[tag] "`` alone, then the sentence): that bracket must be read as words, never
as a second steering tag.
"""
from __future__ import annotations

import argparse
import asyncio
import os
import statistics
import sys
import time
import wave
from pathlib import Path
from typing import Any, AsyncIterator, Iterable

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_tts  # noqa: E402

VOICES_URL = "https://api.inworld.ai/tts/v1/voices?filter=language%3Den"

# (label, text pieces as a model would stream them).  A label is a file name: ASCII only.
SAMPLE_LINES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("amounts", ("The full programme is $9,000, ", "or $500/$1000 a month on EMI, ",
                 "and support is open 24/7.")),
    ("rating", ("Most learners rate the live classes 9/10, ", "and IK posts them on LinkedIn.")),
    ("capital_name", ("Thanks, RAHUL. ", "Shall we start with your current role?")),
    ("long_sentence", ("I understand that the timing matters a lot to you, so let me be clear "
                       "about the schedule, the weekly hours and the support you would get "
                       "before we talk about anything else today.",)),
    ("bracket_stream", ("[tag] ", "Hi, I'm Lexy. ", "Let's begin with your background.")),
)
AUDITION_LINE: tuple[str, ...] = ("Hi, thanks for taking the time today. ", "How are you?")
CACHE_LINE = "Thank you. Let us pause the mock call here."


def redact(text: Any, secret: str | None = None) -> str:
    """``text`` as a string with the key (and its Basic header form) replaced by ``***``."""
    out = str(text)
    key = secret if secret is not None else os.getenv("INWORLD_API_KEY")
    if key:
        out = out.replace(key, "***")
    return out


def parse_args(argv: Iterable[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Speak R1's Inworld TTS-2 sample lines.")
    parser.add_argument("--out", type=Path, help="folder for the WAV files (created)")
    parser.add_argument("--list-voices", action="store_true",
                        help="list the account's English voices and check the configured ids")
    parser.add_argument("--voices", default="",
                        help="comma-separated voice ids to check and audition (default: none "
                             "auditioned, INWORLD_SPEAKERS checked)")
    parser.add_argument("--style-interviewer", default=None)
    parser.add_argument("--style-learner", default=None)
    parser.add_argument("--delivery-mode", default=None)
    parser.add_argument("--tokenizer", choices=("blingfire", "basic"), default="blingfire")
    parser.add_argument("--no-lines", action="store_true", help="skip the session-path lines")
    parser.add_argument("--no-cache-path", action="store_true", help="skip the line-cache path")
    args = parser.parse_args(list(argv) if argv is not None else None)
    args.voice_ids = [v.strip() for v in args.voices.split(",") if v.strip()]
    if not args.list_voices and args.out is None:
        parser.error("--out is required unless only --list-voices is asked for")
    return args


def voice_set_for(args: argparse.Namespace) -> r1_tts.R1VoiceSet:
    """The Inworld set exactly as the worker resolves it, with the style overrides applied."""
    os.environ["R1_TTS_PROFILE"] = "inworld"
    for name, value in (("R1_INWORLD_INTERVIEWER_STYLE", args.style_interviewer),
                        ("R1_INWORLD_LEARNER_STYLE", args.style_learner),
                        ("R1_INWORLD_DELIVERY_MODE", args.delivery_mode)):
        if value is not None:
            os.environ[name] = value
    return r1_tts.r1_voice_set()


def write_wav(path: Path, pcm: bytes, sample_rate: int, channels: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm)


def summarise(first_audio: list[tuple[str, float]]) -> list[str]:
    """The timing lines: every utterance, then the cold first connection apart from the rest."""
    lines = [f"  {label}: first audio after {seconds * 1000:.0f} ms"
             for label, seconds in first_audio]
    if first_audio:
        lines.append(f"cold (first connection): {first_audio[0][1] * 1000:.0f} ms")
        warm = [seconds for _label, seconds in first_audio[1:]]
        if warm:
            lines.append(f"warm median over {len(warm)}: {statistics.median(warm) * 1000:.0f} ms")
    return lines


async def _pieces(parts: tuple[str, ...]) -> AsyncIterator[str]:
    for part in parts:
        await asyncio.sleep(0.02)  # a model's pace, roughly
        yield part


async def list_voices(session: Any, key: str, wanted: Iterable[str]) -> bool:
    async with session.get(VOICES_URL, headers={"Authorization": f"Basic {key}"}) as resp:
        if resp.status != 200:
            print(f"voice list failed: HTTP {resp.status}")
            return False
        data = await resp.json()
    voices = data.get("voices", []) if isinstance(data, dict) else []
    seen = set()
    for voice in voices:
        voice_id = str(voice.get("voiceId", ""))
        seen.add(voice_id)
        tags = ",".join(str(tag) for tag in voice.get("tags", []) or [])
        print(f"  {voice_id}: {voice.get('description', '')} [{tags}]")
    missing = sorted(set(wanted) - seen)
    if missing:
        print(f"MISSING voice ids: {', '.join(missing)} (fix the block in r1_tts.py)")
        return False
    print(f"all {len(set(wanted))} configured voice ids exist")
    return True


async def speak(tts: Any, role: str, parts: tuple[str, ...]) -> tuple[bytes, float, int, int]:
    """Speak ``parts`` as the session would; returns (pcm, seconds to first audio, rate, ch)."""
    from livekit.agents import APIConnectOptions

    started = time.perf_counter()
    first: list[float] = []

    def synth(text: Any) -> AsyncIterator[Any]:
        # Mirrors the SDK's default tts_node: one stream per call, text pushed as it arrives.
        async def frames() -> AsyncIterator[Any]:
            stream = tts.stream(conn_options=APIConnectOptions(max_retry=3, timeout=10.0))

            async def feed() -> None:
                async for chunk in text:
                    stream.push_text(chunk)
                stream.end_input()

            feeder = asyncio.create_task(feed())
            try:
                async for event in stream:
                    yield event.frame
            finally:
                feeder.cancel()
                await asyncio.gather(feeder, return_exceptions=True)
                await stream.aclose()

        return frames()

    async def run() -> tuple[bytes, int, int]:
        r1_tts.bind_voice(role)  # what r1_session's tts_node does, in the speech's own task
        pcm = bytearray()
        rate, channels = tts.sample_rate, tts.num_channels
        async for frame in r1_tts.flush_tts(
            _pieces(parts), synth, min_chars=r1_tts.flush_min_chars(),
            on_first_frame=lambda: first.append(time.perf_counter() - started),
        ):
            pcm.extend(bytes(frame.data))
            rate, channels = int(frame.sample_rate), int(frame.num_channels)
        return bytes(pcm), rate, channels

    pcm, rate, channels = await asyncio.create_task(run())
    if not pcm:
        raise RuntimeError("no audio")
    return pcm, (first[0] if first else time.perf_counter() - started), rate, channels


async def run(args: argparse.Namespace) -> int:
    key = os.getenv("INWORLD_API_KEY")
    if not key:
        print("INWORLD_API_KEY is not set (a Fly secret; export it in this shell only)")
        return 2
    import aiohttp

    import r1_inworld
    from r1_linecache import InworldSynthesizer

    voices = voice_set_for(args)
    print(f"profile {voices.profile}, model {voices.model}, notes {list(voices.notes) or 'none'}")
    for role in r1_tts.VOICES:
        settings = voices.kwargs(role)
        print(f"  {role}: {settings['voice']}, {settings['delivery_mode']}, "
              f"tag {r1_inworld.style_tag(settings['style']) or '(none)'}")
    ok = True
    first_audio: list[tuple[str, float]] = []
    session = aiohttp.ClientSession()  # M11: the tool owns its session (no job context here)
    tts = None
    try:
        if args.list_voices:
            wanted = args.voice_ids or sorted(r1_tts.INWORLD_SPEAKERS)
            ok = await list_voices(session, key, wanted) and ok
        if args.out is None:
            return 0 if ok else 1
        if args.tokenizer == "basic":
            from livekit.agents.tokenize import basic

            tokenizer = basic.SentenceTokenizer(retain_format=True)
        else:
            tokenizer = r1_inworld.default_sentence_tokenizer()
        tts = r1_inworld.build_inworld_tts(voices, sentence_tokenizer=tokenizer,
                                           http_session=session)
        tts.r1_listen(lambda kind: print(f"  event: {kind}"))

        async def one(label: str, role: str, parts: tuple[str, ...]) -> None:
            nonlocal ok
            try:
                pcm, seconds, rate, channels = await speak(tts, role, parts)
            except Exception as exc:  # noqa: BLE001 - reported, the run goes on
                ok = False
                print(f"FAIL {label}: {type(exc).__name__}: {redact(exc, key)}")
                return
            first_audio.append((label, seconds))
            write_wav(args.out / f"{label}.wav", pcm, rate, channels)
            print(f"ok {label}: {len(pcm) / (2 * channels * rate):.1f} s of audio")

        if not args.no_lines:
            for role in r1_tts.VOICES:
                for name, parts in SAMPLE_LINES:
                    await one(f"session_{role}_{name}", role, parts)
        for voice_id in args.voice_ids:
            if voice_id not in r1_tts.INWORLD_SPEAKERS:
                print(f"note: {voice_id} is not in INWORLD_SPEAKERS; auditioned anyway")
            os.environ["R1_TTS_INTERVIEWER_VOICE"] = voice_id
            os.environ["R1_TTS_LEARNER_VOICE"] = voice_id
            audition = r1_tts.r1_voice_set()
            # An id outside the allowlist is refused by the set; audition it with a copy.
            settings = {role: dict(audition.kwargs(role), voice=voice_id) for role in r1_tts.VOICES}
            audition = r1_tts.R1VoiceSet("inworld", settings["interviewer"], settings["learner"])
            audition_tts = r1_inworld.build_inworld_tts(audition, sentence_tokenizer=tokenizer,
                                                        http_session=session)
            try:
                for role in r1_tts.VOICES:
                    try:
                        pcm, seconds, rate, channels = await speak(audition_tts, role,
                                                                   AUDITION_LINE)
                    except Exception as exc:  # noqa: BLE001
                        ok = False
                        print(f"FAIL audition {voice_id} {role}: {redact(exc, key)}")
                        continue
                    first_audio.append((f"audition_{voice_id}_{role}", seconds))
                    write_wav(args.out / f"audition_{voice_id}_{role}.wav", pcm, rate, channels)
            finally:
                await audition_tts.aclose()
        if not args.no_cache_path:
            for role in r1_tts.VOICES:
                synth = InworldSynthesizer(
                    voices.kwargs(role),
                    factory=lambda s: r1_inworld.build_line_tts(s, http_session=session),
                )
                try:
                    clip = await synth(CACHE_LINE)
                    write_wav(args.out / f"cache_{role}.wav", clip.pcm, clip.sample_rate,
                              clip.channels)
                    print(f"ok cache_{role}: {clip.seconds:.1f} s of audio")
                except Exception as exc:  # noqa: BLE001
                    ok = False
                    print(f"FAIL cache_{role}: {type(exc).__name__}: {redact(exc, key)}")
                finally:
                    await synth.aclose()
    finally:
        if tts is not None:
            await tts.aclose()
        await session.close()
    for line in summarise(first_audio):
        print(line)
    print("PASS" if ok else "FAILED")
    return 0 if ok else 1


def main(argv: Iterable[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return asyncio.run(run(args))
    except Exception as exc:  # noqa: BLE001 - never a traceback with the key in it
        print(f"FAILED: {type(exc).__name__}: {redact(exc)}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
