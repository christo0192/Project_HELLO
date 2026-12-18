"""``check``, ``see``, ``capture``, ``bakeoff``, ``ask`` and the ``voice`` stub."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import re
import sys
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from . import scene
from .ask import SYSTEM_PROMPT, check_reply, facts_block, offline_answer, user_message
from .bakeoff import MAX_JPEG, load_labelled, report_markdown, run_bakeoff, write_csv
from .camera import (
    MeetLike,
    as_frame,
    default_backend,
    dshow_names,
    load_analyser,
    model_dir,
    open_camera,
    pick_camera,
    read_rgb,
)
from .common import KEY_NAMES, frames_allowed, free_mb, key_names_set, run_dir
from .models import fake_callers, provider_notice, real_callers, vision_messages

# ── check ───────────────────────────────────────────────────────────────────


def run_check(args: Any) -> int:
    problems = 0

    def line(status: str, what: str, todo: str = "") -> None:
        nonlocal problems
        problems += status == "FAIL"
        print(f"{status:<5} {what}")
        if todo:
            print(f"      next: {todo}")

    line(
        "PASS" if sys.version_info >= (3, 11) else "FAIL",
        f"Python {sys.version.split()[0]} at {sys.executable}",
        "" if sys.version_info >= (3, 11) else "use Python 3.12",
    )
    for name in ("numpy", "PIL", "mediapipe", "cv2", "av", "aiohttp", "sounddevice"):
        found = importlib.util.find_spec(name) is not None
        line(
            "PASS" if found else "FAIL",
            f"package {name}",
            "" if found else f"install {name} into this Python (not on this laptop's small disk without asking)",
        )
    # the microphone first: MediaPipe's import hides sounddevice when it is not imported yet
    try:
        import sounddevice

        devices = [d for d in sounddevice.query_devices() if int(d.get("max_input_channels", 0)) > 0]
        default_in = sounddevice.query_devices(kind="input")
        line("PASS" if devices else "WARN", f"microphone: {len(devices)} input device(s); default: {default_in.get('name', '?')}")
    except Exception as exc:  # noqa: BLE001
        line("WARN", f"microphone: not checked ({type(exc).__name__})", "only the later voice calibration needs it")
    mdir = Path(model_dir())
    missing = [f for f in ("blaze_face_short_range.tflite", "face_landmarker.task") if not (mdir / f).is_file()]
    line(
        "FAIL" if missing else "PASS",
        f"face models in {mdir}" + (f": missing {', '.join(missing)}" if missing else ""),
        "set R1_WATCH_MODEL_DIR to the folder with the watcher's models" if missing else "",
    )
    analyser = None
    if not missing:
        try:
            analyser = load_analyser(str(mdir))
            line("PASS", "face analyser (BlazeFace + Face Landmarker, the watcher's pb_face) loads and warms up")
        except Exception as exc:  # noqa: BLE001
            line("FAIL", f"face analyser did not load: {type(exc).__name__}: {exc}")
    try:
        import numpy as np

        out = None
        meet = MeetLike(300)
        for i in range(3):
            out = meet.process(np.zeros((480, 640, 3), dtype=np.uint8), i * 33)
        line("PASS" if out is not None else "FAIL", "meet-like H.264 round trip (PyAV libx264)")
    except Exception as exc:  # noqa: BLE001
        line("FAIL", f"meet-like H.264 round trip: {type(exc).__name__}", "use --no-meet-like until PyAV has libx264")
    backend = args.backend or default_backend()
    names = dshow_names() if backend == "dshow" else []
    if names:
        print("      cameras Windows lists (DirectShow order = --camera index): " + "; ".join(f"{i}: {n}" for i, n in enumerate(names)))
    index, probed = pick_camera(args.camera, backend)
    for p in probed:
        if p.get("frame"):
            kind = "colour" if p.get("colour") else "GREY (infrared?)"
            print(f"      index {p['index']}: {p['width']}x{p['height']}, {kind} (score {p['colour_score']})")
        else:
            print(f"      index {p['index']}: opened, no frame")
    if index is None:
        line("FAIL", "no colour camera gave a picture", "close other apps using the camera (Teams, Meet in a browser), or pass --camera N")
    else:
        name = names[index] if index < len(names) else f"index {index}"
        cap = open_camera(index, backend)
        frames, rgb, t0 = 0, None, time.monotonic()
        while cap is not None and time.monotonic() - t0 < args.check_seconds:
            got = read_rgb(cap)
            if got is not None:
                frames, rgb = frames + 1, got
        if cap is not None:
            cap.release()
        fps = frames / max(0.001, time.monotonic() - t0)
        if rgb is None:
            line("FAIL", f"camera {name} opened but gave no frames")
        else:
            line(
                "PASS" if fps >= 10 else "WARN",
                f"camera {name} (--camera {index}): {rgb.shape[1]}x{rgb.shape[0]}, {fps:.1f} frames per second",
                "" if fps >= 10 else "more light usually raises the frame rate",
            )
            if analyser is not None:
                from .presence import present_count

                faces = present_count(analyser.analyse(as_frame(rgb, 0), None).faces)
                line(
                    "PASS" if faces else "WARN",
                    f"face detector on the last frame: {faces} face(s)",
                    "" if faces else "sit in front of the camera and run check again",
                )
    if analyser is not None:
        analyser.close()
    names_set = key_names_set()
    all_names = [n for names_ in KEY_NAMES.values() for n in names_]
    print(
        f"INFO  API key names set: {', '.join(names_set) if names_set else 'none'} (read only from {', '.join(all_names)}; values are never shown)"
    )
    if not names_set:
        print("      next: for see, bakeoff and ask, set a key in your own PowerShell window, e.g. $env:DEEPSEEK_API_KEY = '...'")
    free = free_mb(Path(args.out))
    line("PASS" if free >= 150 else "WARN", f"free disk: {free:.0f} MB", "" if free >= 150 else "frames are not saved below 150 MB free")
    print(
        "RESULT: all checks passed." if problems == 0 else f"RESULT: {problems} problem(s). Fix the FAIL lines above, then run check again."
    )
    return 0 if problems == 0 else 1


# ── one frame ───────────────────────────────────────────────────────────────


def grab_frame(args: Any) -> tuple[Any, str]:
    """(RGB array, description) from --image or the camera (meet-like unless --no-meet-like)."""
    import numpy as np
    from PIL import Image

    if getattr(args, "image", None):
        return np.asarray(Image.open(args.image).convert("RGB")), f"image {args.image}"
    backend = args.backend or default_backend()
    index, _ = pick_camera(args.camera, backend)
    if index is None:
        raise RuntimeError("no colour camera gave a picture; run check")
    cap = open_camera(index, backend)
    meet = MeetLike(args.meet_kbps) if args.meet_like else None
    rgb = None
    try:
        t0 = time.monotonic()
        while time.monotonic() - t0 < 1.5:  # let exposure settle and the encoder fill
            got = read_rgb(cap)
            if got is None:
                continue
            t = int((time.monotonic() - t0) * 1000)
            out = meet.process(got, t) if meet is not None else got
            rgb = out if out is not None else rgb
    finally:
        cap.release()
    if rgb is None:
        raise RuntimeError("the camera gave no frame")
    return rgb, f"camera {index}" + (" (meet-like)" if meet else "")


def frame_jpeg(rgb: Any, px: int) -> bytes | None:
    from r1_watch.engines.vlm import jpeg_for

    return jpeg_for(as_frame(rgb, 0), max_side=px, max_bytes=MAX_JPEG)


def parse_models(text: str) -> list[str]:
    return [m.strip().lower() for m in text.split(",") if m.strip()]


async def _callers(aliases: list[str], dry_run: bool, session: Any) -> tuple[dict[str, Any], list[str]]:
    if dry_run:
        return dict(fake_callers(aliases)), []
    return real_callers(aliases, session)  # type: ignore[return-value]


async def run_see_async(args: Any) -> int:
    import aiohttp

    aliases = parse_models(args.models)
    async with aiohttp.ClientSession() as session:
        callers, problems = await _callers(aliases, args.dry_run, session)
        for p in problems:
            print("FAIL  " + p)
        if not callers:
            return 2
        print("DRY RUN: fake model answers, nothing is sent." if args.dry_run else provider_notice(list(callers)))
        rgb, source = grab_frame(args)
        jpeg = frame_jpeg(rgb, args.px)
        if jpeg is None:
            print("FAIL: the frame could not be encoded under 150 KB")
            return 2
        print(f"Frame: {source}, {rgb.shape[1]}x{rgb.shape[0]}, JPEG {len(jpeg) // 1024} KB at most {args.px} px")
        msgs = vision_messages(scene.PROMPT, jpeg, args.detail)
        results = await asyncio.gather(
            *(c.call(msgs, max_tokens=args.max_tokens, timeout_s=args.timeout, json_mode=True, temperature=0.0) for c in callers.values())
        )
    notes = {}
    cols = list(callers)
    print()
    print(f"{'field':<18}" + "".join(f"{a:<24}" for a in cols))
    parsed = []
    for res in results:
        note, why = scene.validate_note(res.text) if res.ok else (None, res.error)
        parsed.append((note, why))
    for key in (*scene.ENUMS, *scene.LIST_FIELDS):
        cells = []
        for note, _ in parsed:
            v = note.get(key) if note else None
            cells.append(("+".join(v) or "-") if isinstance(v, list) else (v or "-"))
        print(f"{key:<18}" + "".join(f"{c:<24}" for c in cells))
    print(f"{'status':<18}" + "".join(f"{('valid' if n else 'INVALID: ' + w):<24}" for n, w in parsed))
    print(f"{'latency':<18}" + "".join(f"{r.latency_ms / 1000:.2f} s{'':<18}" for r in results))
    print(f"{'tokens in/out':<18}" + "".join(f"{f'{r.tokens_in}/{r.tokens_out}':<24}" for r in results))
    print(f"{'reasoning tokens':<18}" + "".join(f"{r.reasoning_tokens:<24}" for r in results))
    costs = [callers[a].provider.cost(r.tokens_in, r.tokens_out) for a, r in zip(cols, results, strict=True)]
    print(f"{'cost per call':<18}" + "".join(f"{f'${c:.5f}':<24}" for c in costs))
    for a, r in zip(cols, results, strict=True):
        if not r.ok and r.error_detail:
            print(f"{a}: {r.error} ({r.error_detail[:200]})")
        forbidden = scene.forbidden_mentions(r.text) if r.ok else []
        if forbidden:
            print(f"{a}: FORBIDDEN words in the answer: {', '.join(forbidden)}")
    out = run_dir(Path(args.out), "see")
    for (a, r), (note, why) in zip(zip(cols, results, strict=True), parsed, strict=True):
        notes[a] = {
            "model": callers[a].provider.model,
            "note": note,
            "status": "valid" if note else why,
            "latency_ms": r.latency_ms,
            "tokens_in": r.tokens_in,
            "tokens_out": r.tokens_out,
            "reasoning_tokens": r.reasoning_tokens,
        }
    (out / "notes.json").write_text(
        json.dumps({"source": source, "px": args.px, "detail": args.detail, "dry_run": args.dry_run, "notes": notes}, indent=2),
        encoding="utf-8",
    )
    if args.save_frames:
        allowed, free = frames_allowed(out)
        if allowed:
            (out / "frame.jpg").write_bytes(jpeg)
        else:
            print(f"WARNING: only {free:.0f} MB free; the frame was not saved.")
    print(f"Saved: {out / 'notes.json'}")
    return 0


# ── capture ─────────────────────────────────────────────────────────────────

CARD_FIELDS: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("people", "How many people are in the picture?", ("0", "1", "2", "3+")),
    ("glasses", "Glasses (main person)?", ("yes", "no")),
    ("facial_hair", "Facial hair?", scene.FACIAL_HAIR[:-1]),
    ("top_colour", "Top colour family?", scene.TOP_COLOURS[:-1]),
    ("top_type", "Top type?", scene.TOP_TYPES[:-1]),
    ("background_kind", "Background?", scene.BACKGROUNDS[:-1]),
    ("lighting", "Lighting?", scene.LIGHTING),
)


def slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.strip().lower()).strip("-")
    return s[:40] or "scene"


def labels_from_card(card: dict[str, Any]) -> dict[str, Any]:
    """The bake-off labels for one scene card. Without a person, the person fields are unscored."""
    people = card["people"]
    labels: dict[str, Any] = {
        "faces": people,
        "main_face_visible": "no" if people == "0" else "yes",
        "other_people": "yes" if people in ("2", "3+") else "no",
        "lighting": card["lighting"],
        "background_kind": card["background_kind"],
        "objects": sorted(card.get("objects") or []),
    }
    for key in ("glasses", "facial_hair", "top_colour", "top_type"):
        labels[key] = "unsure" if people == "0" else card[key]
    return labels


def ask_choice(prompt: str, options: tuple[str, ...], read: Callable[[str], str]) -> str:
    listing = ", ".join(f"{i + 1}={o}" for i, o in enumerate(options))
    while True:
        answer = read(f"{prompt} [{listing}]: ").strip().lower()
        if answer in options:
            return answer
        if answer.isdigit() and 1 <= int(answer) <= len(options):
            return options[int(answer) - 1]
        print("  please type one of the values or its number")


def ask_card(read: Callable[[str], str] = input) -> dict[str, Any]:
    card: dict[str, Any] = {"scene": slug(read("Scene name (e.g. desk-glasses-blue): "))}
    for key, prompt, options in CARD_FIELDS:
        if key in ("glasses", "facial_hair", "top_colour", "top_type") and card.get("people") == "0":
            continue
        card[key] = ask_choice(prompt, options, read)
    while True:
        raw = read(f"Objects in view (comma separated, blank for none) [{', '.join(scene.OBJECTS)}]: ").strip().lower()
        objects = [o.strip() for o in raw.split(",") if o.strip()]
        if all(o in scene.OBJECTS for o in objects):
            card["objects"] = sorted(set(objects))
            return card
        print("  only these: " + ", ".join(scene.OBJECTS))


def run_capture(args: Any) -> int:
    root = Path(args.labelled)
    print("Lexy lab: capture labelled frames. Nothing leaves this laptop. Describe the scene as it will be in front of the camera.")
    card = ask_card()
    folder = root / card["scene"]
    n = 2
    while folder.exists():
        folder = root / f"{card['scene']}-{n}"
        n += 1
    allowed, free = frames_allowed(root)
    if not allowed:
        print(f"REFUSED: only {free:.0f} MB free on the disk; frames are saved only with 150 MB or more free.")
        return 2
    backend = args.backend or default_backend()
    index, _ = pick_camera(args.camera, backend)
    if index is None:
        print("FAIL: no colour camera gave a picture; run check.")
        return 2
    cap = open_camera(index, backend)
    meet = MeetLike(args.meet_kbps) if args.meet_like else None
    folder.mkdir(parents=True)
    names: list[str] = []
    try:
        print("Get into position. Capturing in 3 ...", end="", flush=True)
        t0 = time.monotonic()
        latest = None
        next_count = 1.0
        countdown = 3
        due = 3.0
        while len(names) < args.frames:
            got = read_rgb(cap)
            now = time.monotonic() - t0
            if got is not None:
                t = int(now * 1000)
                out = meet.process(got, t) if meet is not None else got
                latest = out if out is not None else latest
            if countdown > 0 and now >= next_count:
                countdown -= 1
                next_count += 1.0
                print(f" {countdown}" if countdown else " now", end="", flush=True)
            if now >= due and latest is not None:
                from PIL import Image

                name = f"frame_{len(names):02d}.jpg"
                Image.fromarray(latest).save(folder / name, format="JPEG", quality=90)
                names.append(name)
                due += args.every
    finally:
        cap.release()
    print()
    data = {
        "version": 1,
        "scene": folder.name,
        "labels": labels_from_card(card),
        "card": card,
        "frames": names,
        "meet_like": bool(meet),
        "captured": datetime.now().isoformat(timespec="seconds"),
    }
    (folder / "labels.json").write_text(json.dumps(data, indent=2), encoding="utf-8")
    print(f"Saved {len(names)} frames and labels.json in {folder}")
    return 0


# ── bakeoff ─────────────────────────────────────────────────────────────────

SYNTHETIC = (
    (
        "one-glasses",
        {
            "people": "1",
            "glasses": "yes",
            "facial_hair": "none",
            "top_colour": "blue",
            "top_type": "collared_shirt",
            "background_kind": "room",
            "lighting": "good",
            "objects": [],
        },
    ),
    (
        "one-beard",
        {
            "people": "1",
            "glasses": "no",
            "facial_hair": "beard",
            "top_colour": "black",
            "top_type": "t_shirt",
            "background_kind": "plain_wall",
            "lighting": "dim",
            "objects": ["phone"],
        },
    ),
    ("away", {"people": "0", "background_kind": "shelves", "lighting": "good", "objects": []}),
    (
        "two-people",
        {
            "people": "2",
            "glasses": "no",
            "facial_hair": "stubble",
            "top_colour": "white",
            "top_type": "kurta_or_tunic",
            "background_kind": "window",
            "lighting": "backlit",
            "objects": [],
        },
    ),
)


def make_synthetic_set(root: Path, frames_per_scene: int = 4) -> None:
    """Plain coloured pictures with labels, for a dry run with no captured frames (a few KB)."""
    from PIL import Image

    for i, (name, card) in enumerate(SYNTHETIC):
        folder = root / name
        folder.mkdir(parents=True, exist_ok=True)
        files = []
        for j in range(frames_per_scene):
            img = Image.new("RGB", (640, 360), (40 + 50 * i, 90 + 10 * j, 160 - 30 * i))
            fname = f"frame_{j:02d}.jpg"
            img.save(folder / fname, format="JPEG", quality=70)
            files.append(fname)
        data = {"version": 1, "scene": name, "labels": labels_from_card({**card}), "frames": files, "meet_like": False, "synthetic": True}
        (folder / "labels.json").write_text(json.dumps(data, indent=2), encoding="utf-8")


async def run_bakeoff_async(args: Any) -> int:
    import aiohttp

    aliases = parse_models(args.models)
    out = Path(args.run_dir) if getattr(args, "run_dir", None) else run_dir(Path(args.out), "bakeoff" + ("-dry" if args.dry_run else ""))
    out.mkdir(parents=True, exist_ok=True)
    label_problems: list[str] = []
    frames = load_labelled(Path(args.labelled), label_problems)
    for problem in label_problems:
        print("WARN  " + problem)
    if args.dry_run and not frames:
        synthetic = out / "synthetic-labelled"
        make_synthetic_set(synthetic)
        frames = load_labelled(synthetic)
        print(f"DRY RUN: no labelled frames in {args.labelled}; using {len(frames)} synthetic frames in {synthetic}")
    if not frames:
        print(f"FAIL: no labelled frames in {args.labelled}. Run capture first (one scene per look you want to test).")
        return 2
    async with aiohttp.ClientSession() as session:
        callers, problems = await _callers(aliases, args.dry_run, session)
        if problems:
            for p in problems:
                print("FAIL  " + p)
            return 2
        print("DRY RUN: the built-in fake model answers; nothing is sent." if args.dry_run else provider_notice(aliases))
        total = len(frames) * len(aliases) * args.repeats
        scenes = len({f.scene for f in frames})
        print(f"{len(frames)} frames from {scenes} scene(s) x {len(aliases)} model(s) x {args.repeats} repeat(s) = {total} calls")
        step = max(1, total // 10)

        def progress(done: int, all_: int) -> None:
            if done % step == 0 or done == all_:
                print(f"  {done}/{all_} calls", flush=True)

        rows = await run_bakeoff(
            frames,
            callers,
            repeats=args.repeats,
            px=args.px,
            detail=args.detail,
            max_tokens=args.max_tokens,
            timeout_s=args.timeout,
            concurrency=args.concurrency,
            progress=progress,
        )
    settings = {
        "Frames": f"{len(frames)} from {scenes} scene(s), {args.repeats} repeat(s)",
        "Image": f"at most {args.px} px and 150 KB JPEG (the watcher's encoder), detail {args.detail}",
        "Max tokens": args.max_tokens,
        "Timeout": f"{args.timeout} s, zero retries",
        "Concurrency": args.concurrency,
    }
    providers = {a: callers[a].provider for a in aliases}
    md, _verdicts = report_markdown(rows, providers, settings, dry_run=args.dry_run)
    (out / "report.md").write_text(md, encoding="utf-8")
    write_csv(rows, out / "results.csv")
    print()
    print(md)
    print(f"Saved: {out / 'report.md'} and {out / 'results.csv'}")
    return 0


# ── ask ─────────────────────────────────────────────────────────────────────


class PresenceWorker(threading.Thread):
    """Camera + analyser + the real FaceAbsentRule at 5 samples a second, in the background."""

    def __init__(self, args: Any) -> None:
        super().__init__(daemon=True)
        self.args = args
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.state: dict[str, Any] = {"presence": "unknown", "faces": None, "last_frame": None, "rgb": None, "error": None}

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            s = dict(self.state)
        now = time.monotonic()
        last = s["last_frame"]
        s["video"] = "unknown" if last is None else ("on" if now - last <= 2.0 else "stalled")
        if s["video"] != "on":
            s["presence"] = "unknown"
        return s

    def run(self) -> None:
        from .presence import LabConfig, PresenceLab, presence_state, present_count

        try:
            analyser = load_analyser(model_dir())
            backend = self.args.backend or default_backend()
            index, _ = pick_camera(self.args.camera, backend)
            if index is None:
                raise RuntimeError("no colour camera")
            cap = open_camera(index, backend)
            meet = MeetLike(self.args.meet_kbps) if self.args.meet_like else None
        except Exception as exc:  # noqa: BLE001
            with self.lock:
                self.state["error"] = f"{type(exc).__name__}: {exc}"
            return
        lab = PresenceLab(LabConfig())
        t0 = time.monotonic()
        try:
            while not self.stop.is_set():
                got = read_rgb(cap)
                if got is None:
                    continue
                t = int((time.monotonic() - t0) * 1000)
                rgb = meet.process(got, t) if meet is not None else got
                if rgb is None or not lab.rule_due(t):
                    continue
                faces = analyser.analyse(as_frame(rgb, t), None).faces
                lab.on_rule_sample(t, faces, int(rgb.shape[1]), int(rgb.shape[0]))
                with self.lock:
                    self.state.update(
                        presence=presence_state(lab.open is not None, present_count(faces)),
                        faces=present_count(faces),
                        last_frame=time.monotonic(),
                        rgb=rgb,
                    )
        finally:
            cap.release()
            analyser.close()


def resolve_vision(vision: str | None, no_model: bool) -> str:
    """The scene-note model for ``ask``: as given, else none with ``--no-model``, else deepseek."""
    if vision:
        return vision.lower()
    return "none" if no_model else "deepseek"


async def run_ask_async(args: Any) -> int:
    import aiohttp

    print("Lexy lab: ask. This previews the WORDING of camera answers. It is not the production prompt or the production guard.")
    vision = resolve_vision(args.vision, args.no_model)
    if vision == "none":
        print("No camera frame leaves this laptop (no scene note).")
    async with aiohttp.ClientSession() as session:
        answerer = None
        if not args.no_model:
            got, problems = real_callers(["deepseek"], session)
            for p in problems:
                print("FAIL  " + p + " (or use --no-model to see the facts and the true fallback lines only)")
            if not got:
                return 2
            answerer = got["deepseek"]
            print(
                "Your typed question and the camera FACTS (closed words, no picture) go to DeepSeek (api.deepseek.com), model deepseek-flash."
            )
        seer = None
        if vision != "none":
            got, problems = real_callers([vision], session)
            for p in problems:
                print("FAIL  " + p + " (or use --vision none)")
            if not got:
                return 2
            seer = got[vision]
            print(provider_notice([vision]) + " One frame every 10 s, for the scene note.")
        worker = PresenceWorker(args)
        worker.start()
        note_state: dict[str, Any] = {"id": None, "note": None, "n": 0}

        async def refresh_notes() -> None:
            while True:
                snap = worker.snapshot()
                if seer is not None and snap["rgb"] is not None:
                    jpeg = frame_jpeg(snap["rgb"], 640)
                    if jpeg is not None:
                        res = await seer.call(
                            vision_messages(scene.PROMPT, jpeg, args.detail), max_tokens=200, timeout_s=4.0, json_mode=True, temperature=0.0
                        )
                        note, _why = scene.validate_note(res.text) if res.ok else (None, res.error)
                        if note is not None:
                            note_state["n"] += 1
                            note_state.update(id=f"n{note_state['n']}", note=note)
                await asyncio.sleep(10.0)

        print("Starting the camera and the face detector (about 5 to 10 s) ...")
        waited = time.monotonic()
        while time.monotonic() - waited < 15.0:
            snap = worker.snapshot()
            if snap["video"] == "on" or snap["error"]:
                break
            await asyncio.sleep(0.2)
        snap = worker.snapshot()
        print(f"Camera {'ready' if snap['video'] == 'on' else 'NOT ready'}: " + facts_block(snap["presence"], snap["faces"], snap["video"]))
        notes_task = asyncio.create_task(refresh_notes())
        loop = asyncio.get_running_loop()
        print("Type a question (for example: can you see me?) and Enter. Type q to quit.")
        try:
            while True:
                question = (await loop.run_in_executor(None, input, "You> ")).strip()
                if question.lower() in ("q", "quit", "exit"):
                    break
                if not question:
                    continue
                snap = worker.snapshot()
                if snap["error"]:
                    print(f"  (camera worker failed: {snap['error']}; presence is unknown)")
                facts = facts_block(snap["presence"], snap["faces"], snap["video"], note_state["id"], note_state["note"])
                start = time.perf_counter()
                if answerer is None:
                    raw = offline_answer(snap["presence"])
                    latency_ms = 0
                else:
                    res = await answerer.call(
                        [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user_message(facts, question)}],
                        max_tokens=300,
                        timeout_s=args.timeout,
                        json_mode=False,
                        temperature=0.6,
                    )
                    latency_ms = res.latency_ms
                    raw = res.text.strip() if res.ok else offline_answer(snap["presence"])
                    if not res.ok:
                        print(f"  (model call failed: {res.error}; the true fallback line is shown)")
                final, reason = check_reply(raw, snap["presence"])
                print(f"Lexy> {final}")
                print(f"  facts: {facts}")
                print(
                    f"  latency: {latency_ms} ms"
                    if answerer is not None
                    else f"  (no model; {int((time.perf_counter() - start) * 1000)} ms)"
                )
                if reason:
                    print(f"  replaced by the check ({reason}); the model said: {raw}")
        except (EOFError, KeyboardInterrupt):
            pass
        finally:
            notes_task.cancel()
            worker.stop.set()
    return 0


# ── voice ───────────────────────────────────────────────────────────────────


def run_voice(_args: Any) -> int:
    print(
        "voice: not built yet. Same-microphone voice calibration needs the watcher's voice model "
        "(the exported ECAPA or ReDimNet2 ONNX files), which is not on this laptop. It comes later, "
        "after the staff-call plan in design-v2 section E."
    )
    return 0
