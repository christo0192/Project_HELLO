"""Command line: ``python -m lexy_lab <check|face|see|capture|bakeoff|ask|talk|voice> [options]``."""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections.abc import Sequence

from .bakeoff import MAX_TOKENS, TIMEOUT_S
from .common import DEFAULT_RUNS


def _camera_opts(p: argparse.ArgumentParser, meet_default: bool = True) -> None:
    p.add_argument("--camera", type=int, default=None, help="camera index (default: the first colour camera)")
    p.add_argument("--backend", choices=("dshow", "msmf", "any"), default=None, help="OpenCV camera backend (default dshow on Windows)")
    p.add_argument(
        "--meet-like", dest="meet_like", action="store_true", default=meet_default, help="640x360 low-bitrate H.264 round trip (default on)"
    )
    p.add_argument("--no-meet-like", dest="meet_like", action="store_false", help="use the raw camera picture")
    p.add_argument("--meet-kbps", type=int, default=300, help="meet-like bitrate in kbps (default 300)")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="lexy-lab", description="Local camera tests for Lexy's vision (R1 watcher). Nothing here touches production."
    )
    sub = ap.add_subparsers(dest="mode", required=True)

    p = sub.add_parser("check", help="packages, models, camera, microphone, key names, disk")
    _camera_opts(p)
    p.add_argument("--check-seconds", type=float, default=3.0)

    p = sub.add_parser("face", help="live calibration of the face-missing check (real detector, real rule)")
    _camera_opts(p)
    p.add_argument("--absent-s", type=float, default=1.4)
    p.add_argument("--fps", type=float, default=5.0)
    p.add_argument("--coverage", type=float, default=0.75)
    p.add_argument("--ratio", type=float, default=1.0)
    p.add_argument("--repeat-s", type=float, default=10.0)
    p.add_argument("--legs-ms", type=int, default=400, help="estimated watcher -> API -> voice delay in production")
    p.add_argument("--seconds", type=float, default=0, help="stop after N seconds (default: run until q)")
    p.add_argument("--no-window", action="store_true", help="no preview window (Ctrl+C or --seconds stops)")
    p.add_argument("--no-beep", action="store_true")
    p.add_argument("--save-frames", action="store_true", help="save the frame at each trigger and line (needs 150 MB free)")

    for name, helptext in (
        ("see", "one frame to one or both vision models, notes side by side"),
        ("bakeoff", "every labelled frame through every model, scored"),
    ):
        p = sub.add_parser(name, help=helptext)
        p.add_argument("--models", default="deepseek,gemini", help="comma list: deepseek, gemini, gemini35")
        p.add_argument("--px", type=int, default=640, choices=(640, 960))
        p.add_argument("--detail", default="low", choices=("low", "high", "auto", "none"), help="image detail field ('none' leaves it out)")
        p.add_argument("--max-tokens", type=int, default=MAX_TOKENS)
        p.add_argument("--timeout", type=float, default=TIMEOUT_S)
        p.add_argument("--dry-run", action="store_true", help="built-in fake model; no key, no network")
        if name == "see":
            _camera_opts(p)
            p.add_argument("--image", default=None, help="use this picture instead of the camera")
            p.add_argument("--save-frames", action="store_true", help="also save the frame sent")
        else:
            p.add_argument("--labelled", default=str(DEFAULT_RUNS / "labelled"))
            p.add_argument("--repeats", type=int, default=3)
            p.add_argument("--concurrency", type=int, default=4)
            p.add_argument("--run-dir", default=None, help=argparse.SUPPRESS)

    p = sub.add_parser("capture", help="collect labelled frames for the bake-off")
    _camera_opts(p)
    p.add_argument("--frames", type=int, default=8)
    p.add_argument("--every", type=float, default=0.5, help="seconds between frames")
    p.add_argument("--labelled", default=str(DEFAULT_RUNS / "labelled"))

    p = sub.add_parser("ask", help='text preview of "can you see me?"')
    _camera_opts(p)
    p.add_argument(
        "--vision",
        default=None,
        choices=("deepseek", "gemini", "gemini35", "none"),
        help="scene-note model (default deepseek; none with --no-model, so no frame leaves the laptop)",
    )
    p.add_argument("--detail", default="low", choices=("low", "high", "auto", "none"))
    p.add_argument("--timeout", type=float, default=8.0)
    p.add_argument(
        "--no-model", action="store_true", help="no model at all: the facts and the true fallback line; no frame or text leaves the laptop"
    )

    p = sub.add_parser("talk", help="hands-free spoken chat with Lexy while the camera watches")
    _camera_opts(p)
    p.add_argument(
        "--stt", choices=("sarvam", "windows"), default=None, help="speech to text (default sarvam when its key is set, else windows)"
    )
    p.add_argument(
        "--tts", choices=("inworld", "windows"), default=None, help="her voice (default inworld when its key is set, else windows)"
    )
    p.add_argument("--headphones", action="store_true", help="you may talk over her (default: the microphone is off while she speaks)")
    p.add_argument("--mute", action="store_true", help="synthesise and time her speech but play nothing aloud (no output device is opened)")
    p.add_argument("--clip", default=None, help="with --check-stt: transcribe this 16-bit WAV file instead of the microphone")
    p.add_argument("--absent-s", type=float, default=1.4)
    p.add_argument("--fps", type=float, default=5.0)
    p.add_argument("--coverage", type=float, default=0.75)
    p.add_argument("--ratio", type=float, default=1.0)
    p.add_argument("--repeat-s", type=float, default=10.0, help="seconds from the end of one face line to the next")
    p.add_argument("--note-every", type=float, default=10.0, help="seconds between scene notes")
    p.add_argument("--seconds", type=float, default=0, help="stop after N seconds (default: run until q)")
    p.add_argument("--no-window", action="store_true", help="no preview window (Ctrl+C or --seconds stops)")
    p.add_argument("--save-media", action="store_true", help="also save what you said (WAV) and the note frames (needs 150 MB free)")
    p.add_argument("--say", default=None, help="speak this one line with the chosen voice, report the time to first audio, exit")
    p.add_argument(
        "--check-stt", action="store_true", help="transcribe one utterance with the chosen recogniser and report the timing, exit"
    )
    p.add_argument("--dry-run", action="store_true", help="a scripted conversation with fakes; no camera, microphone, key or network")
    p.add_argument("--no-compliments", action="store_true", help="she gives no compliment at all (default: at most one unprompted)")

    sub.add_parser("voice", help="not built yet (explains why)")
    for p in sub.choices.values():
        p.add_argument("--out", default=str(DEFAULT_RUNS), help=f"folder for run outputs (default {DEFAULT_RUNS})")
    return ap


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    from . import modes

    if args.mode == "check":
        return modes.run_check(args)
    if args.mode == "face":
        from .face_mode import run_face

        return run_face(args)
    if args.mode == "see":
        return asyncio.run(modes.run_see_async(args))
    if args.mode == "capture":
        return modes.run_capture(args)
    if args.mode == "bakeoff":
        return asyncio.run(modes.run_bakeoff_async(args))
    if args.mode == "ask":
        return asyncio.run(modes.run_ask_async(args))
    if args.mode == "talk":
        from .talk_run import run_talk

        return run_talk(args)
    return modes.run_voice(args)
