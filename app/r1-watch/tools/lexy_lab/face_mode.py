"""``face``: live calibration of the face-missing check with the real analyser and the real rule.

Every camera frame is analysed on the raw picture (ground truth). On the rule's own grid (``fps``
samples a second) the picture the rule sees (meet-like by default) is analysed and fed to the real
``FaceAbsentRule``. Nothing leaves the laptop in this mode.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from .camera import MeetLike, as_frame, beep, default_backend, dshow_names, load_analyser, model_dir, open_camera, pick_camera, read_rgb
from .common import JsonlWriter, fmt_s, frames_allowed, median, run_dir
from .presence import Action, LabConfig, PresenceLab, present_count, summary_markdown


class Printer:
    """Prints, beeps, logs and (optionally) saves a frame for each action."""

    def __init__(self, events: JsonlWriter, lab: PresenceLab, beep_on: bool, frames_dir: Path | None) -> None:
        self.events = events
        self.lab = lab
        self.beep_on = beep_on
        self.frames_dir = frames_dir
        self.last_line = ""

    def handle(self, actions: list[Action], frame_rgb: Any = None) -> None:
        for a in actions:
            self.events.write(a.as_dict())
            stamp = f"[{a.t_ms / 1000:7.2f} s]"
            ep = self.lab.episodes[a.episode - 1] if a.episode else None
            if a.kind == "trigger" and ep is not None:
                if ep.no_face_yet:
                    print(f"{stamp} FIRED episode {ep.n}: no face since the start, so nothing is measured (sit in view first, then leave)")
                elif ep.truth_saw_face:
                    print(f"{stamp} FIRED episode {ep.n}, but the raw picture still had a face (a likely false trigger)")
                else:
                    voice = ep.voice_ms(self.lab.cfg.voice_extra_ms)
                    print(
                        f"{stamp} FIRED episode {ep.n}: detection delay {fmt_s(ep.delay_ms)}, her voice at these settings about {fmt_s(voice)}"
                    )
            elif a.kind == "line":
                print(f'{stamp} LEXY ({a.data.get("tense")}, {a.data.get("line_kind")}): "{a.text}"')
                self.last_line = a.text
                beep(self.beep_on)
            elif a.kind == "back" and ep is not None:
                print(f"{stamp} face back: the rule ended {fmt_s(ep.end_delay_ms)} after the face returned (episode {ep.n})")
                if a.text:
                    print(f'{stamp} LEXY (back): "{a.text}"')
                    self.last_line = a.text
            elif a.kind == "auto_miss":
                secs = (a.data["to_ms"] - a.data["from_ms"]) / 1000
                print(f"{stamp} POSSIBLE MISS: the raw picture had no face for {secs:.1f} s and nothing fired")
            elif a.kind == "mark_false":
                print(f"{stamp} marked episode {a.episode} as a FALSE trigger")
            elif a.kind == "mark_miss":
                print(f"{stamp} marked a MISS")
            if self.frames_dir is not None and frame_rgb is not None and a.kind in ("trigger", "line"):
                self._save(frame_rgb, f"{a.t_ms:08d}-{a.kind}-ep{a.episode}.jpg")

    def _save(self, rgb: Any, name: str) -> None:
        if self.frames_dir is None:
            return
        allowed, free = frames_allowed(self.frames_dir)
        if not allowed:
            print(f"WARNING: only {free:.0f} MB free; frame saving stopped (needs 150 MB).")
            self.frames_dir = None
            return
        from PIL import Image

        self.frames_dir.mkdir(parents=True, exist_ok=True)
        Image.fromarray(rgb).save(self.frames_dir / name, format="JPEG", quality=85)


def _draw(cv2: Any, rgb: Any, lab: PresenceLab, t_ms: int, faces: int, fps: float, mode: str, last_line: str) -> None:
    bgr = rgb[:, :, ::-1].copy()
    scale = 960 / bgr.shape[1]
    bgr = cv2.resize(bgr, (960, int(bgr.shape[0] * scale)))
    if lab.open is not None:
        status, colour = f"FACE MISSING for {(t_ms - lab.open.rule_start_ms) / 1000:.1f} s", (0, 0, 230)
    elif faces > 0:
        status, colour = "FACE OK", (0, 170, 0)
    else:
        status, colour = "NO FACE (not missing yet)", (0, 150, 230)
    cv2.rectangle(bgr, (0, 0), (960, 70), (0, 0, 0), -1)
    cv2.putText(bgr, status, (16, 50), cv2.FONT_HERSHEY_SIMPLEX, 1.4, colour, 3, cv2.LINE_AA)
    info = f"faces {faces} | {fps:.0f} fps | {mode} | episodes {len(lab.episodes)} | f = false trigger, m = miss, q = quit"
    h = bgr.shape[0]
    cv2.rectangle(bgr, (0, h - 56), (960, h), (0, 0, 0), -1)
    cv2.putText(bgr, info, (12, h - 34), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (230, 230, 230), 1, cv2.LINE_AA)
    if last_line:
        cv2.putText(bgr, "Lexy: " + last_line[:110], (12, h - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (120, 220, 255), 1, cv2.LINE_AA)
    cv2.imshow("Lexy lab - face", bgr)


def run_face(args: Any) -> int:
    cfg = LabConfig(
        absent_s=args.absent_s, fps=args.fps, coverage=args.coverage, ratio=args.ratio, repeat_s=args.repeat_s, legs_ms=args.legs_ms
    )
    out = run_dir(Path(args.out), "face")
    frames_dir = None
    if args.save_frames:
        allowed, free = frames_allowed(out)
        if allowed:
            frames_dir = out / "frames"
        else:
            print(f"WARNING: only {free:.0f} MB free on the disk; frames will NOT be saved (needs 150 MB).")
    backend = args.backend or default_backend()
    mode = f"meet-like 640x360 {args.meet_kbps} kbps" if args.meet_like else "raw camera picture"
    print("Lexy lab: face-missing calibration. No camera frame leaves this laptop in this mode.")
    print(
        f"Settings: absent_s {cfg.absent_s}, fps {cfg.fps}, coverage {cfg.coverage}, ratio {cfg.ratio}, repeat {cfg.repeat_s} s, legs {cfg.legs_ms} ms; rule sees: {mode}"
    )
    analyser = load_analyser(model_dir())
    index, _probed = pick_camera(args.camera, backend)
    if index is None:
        print("FAIL: no colour camera gave a picture. Run 'check', then pass --camera N.")
        return 2
    names = dshow_names() if backend == "dshow" else []
    cam_name = names[index] if index < len(names) else f"index {index}"
    cap = open_camera(index, backend)
    if cap is None:
        print(f"FAIL: camera {index} did not open.")
        return 2
    meet = MeetLike(args.meet_kbps) if args.meet_like else None
    lab = PresenceLab(cfg)
    events = JsonlWriter(out / "events.jsonl")
    printer = Printer(events, lab, not args.no_beep, frames_dir)
    cv2 = None
    if not args.no_window:
        import cv2 as _cv2

        cv2 = _cv2
    print(
        f"Camera: {cam_name}. Walk out of view and back. "
        + ("Keys in the window: f, m, q." if cv2 else "Ctrl+C stops.")
        + f" Output: {out}"
    )
    t0 = time.monotonic()
    t = 0
    frames = truth_with_face = failures = 0
    analysis_ms: list[float] = []
    size = (0, 0)
    rule_faces = 0
    show_rgb = None
    try:
        while True:
            rgb = read_rgb(cap)
            if rgb is None:
                failures += 1
                if failures >= 30:
                    print("FAIL: the camera stopped giving frames.")
                    break
                continue
            failures = 0
            t = int((time.monotonic() - t0) * 1000)
            if args.seconds and t >= args.seconds * 1000:
                break
            frames += 1
            size = (int(rgb.shape[1]), int(rgb.shape[0]))
            a0 = time.perf_counter()
            truth = analyser.analyse(as_frame(rgb, t), None)
            analysis_ms.append((time.perf_counter() - a0) * 1000)
            n_truth = present_count(truth.faces)
            truth_with_face += n_truth > 0
            actions = lab.on_truth(t, n_truth)
            rule_rgb = meet.process(rgb, t) if meet is not None else rgb
            show_rgb = rule_rgb if rule_rgb is not None else rgb
            if lab.rule_due(t) and rule_rgb is not None:
                faces = analyser.analyse(as_frame(rule_rgb, t), None).faces if meet is not None else truth.faces
                rule_faces = present_count(faces)
                actions += lab.on_rule_sample(t, faces, int(rule_rgb.shape[1]), int(rule_rgb.shape[0]))
            actions += lab.tick(t)
            printer.handle(actions, show_rgb)
            if cv2 is not None:
                fps_now = frames / max(0.001, t / 1000)
                _draw(cv2, show_rgb, lab, t, rule_faces, fps_now, mode, printer.last_line)
                key = cv2.waitKey(1) & 0xFF
                if key == ord("q"):
                    break
                if key == ord("f"):
                    printer.handle(lab.mark_false(t))
                elif key == ord("m"):
                    printer.handle(lab.mark_miss(t))
    except KeyboardInterrupt:
        print("Stopped.")
    finally:
        cap.release()
        if cv2 is not None:
            cv2.destroyAllWindows()
        analyser.close()
    printer.handle(lab.finish(t))
    elapsed = max(0.001, t / 1000)
    info = {
        "Camera": cam_name,
        "Frame size": f"{size[0]}x{size[1]}",
        "Frames": frames,
        "Achieved frames per second (with analysis)": f"{frames / elapsed:.1f}",
        "Analysis per frame, median": f"{median(analysis_ms) or 0:.0f} ms",
        "Raw frames with a face": f"{100 * truth_with_face / frames:.0f}%" if frames else "n/a",
        "Rule sees": mode,
        "Seconds": f"{elapsed:.1f}",
        "Frames saved": "yes" if frames_dir is not None else "no",
    }
    summary = lab.summary()
    events.write(
        {
            "kind": "summary",
            **summary,
            **{k.lower(): v for k, v in info.items()},
            "episodes_detail": [e.as_dict(cfg.voice_extra_ms) for e in lab.episodes],
        }
    )
    events.close()
    md = summary_markdown(lab, info)
    (out / "summary.md").write_text(md, encoding="utf-8")
    print()
    print(md)
    print(f"Saved: {out / 'events.jsonl'} and {out / 'summary.md'}")
    return 0
