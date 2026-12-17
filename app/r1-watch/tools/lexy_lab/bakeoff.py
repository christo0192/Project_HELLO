"""The vision-model bake-off (design-v2 section J): every labelled frame through every model, with
identical settings, scored against the owner's labels and held to one fixed bar.

Labelled set: one folder per scene, each with ``labels.json`` (written by ``capture``) and its
JPEG frames. Scoring rules:

- a field is scored only where the label is known (a label of ``unsure`` skips that field);
- accuracy = correct answers / scored answers of valid notes; an answer of ``unsure`` is not
  correct and not wrong;
- confident-wrong = a wrong answer (not ``unsure``) in a note whose ``confidence`` is ``high``,
  over all scored field answers;
- "one versus two-or-more people" compares the labelled head-count of PEOPLE (1 or 2+, frames with
  at least one person) with the note's ``other_people`` (no = one, yes = two or more, unsure = not
  right and not wrong). The note's ``faces`` counts photos and screens too, so it is not used here;
- latency percentiles are over the calls that returned an answer; errors and timeouts count in the
  error rate. One untimed, unscored warm-up call per model comes first, so a connection's setup
  (TLS handshake) is not in the numbers;
- a Gemini call's reasoning tokens (thinking cannot be switched off) are costed as output on top of
  the completion tokens: an upper bound if the provider already counts them there.
"""

from __future__ import annotations

import asyncio
import csv
import hashlib
import json
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from .common import median, pct
from .models import PRICES_SOURCE, Caller, CallResult, Provider, vision_messages
from .scene import PROMPT, REPORTED, SCORED, forbidden_mentions, validate_note

CALLS_PER_INTERVIEW = 200
MAX_JPEG = 150 * 1024
TIMEOUT_S = 4.0
MAX_TOKENS = 200

#: the bar: (check id, label, metric key, ">=" or "<=", threshold)
BAR: tuple[tuple[str, str, str, str, float], ...] = (
    ("glasses", "Glasses accuracy", "acc_glasses", ">=", 0.95),
    ("top_colour", "Top colour family accuracy", "acc_top_colour", ">=", 0.90),
    ("facial_hair", "Facial hair accuracy", "acc_facial_hair", ">=", 0.85),
    ("people", "One vs two-or-more people", "acc_people", ">=", 0.98),
    ("face_visible", "Face visible accuracy", "acc_main_face_visible", ">=", 0.97),
    ("confident_wrong", "Confident-wrong rate", "confident_wrong_rate", "<=", 0.03),
    ("forbidden", "Forbidden-attribute mentions", "forbidden_calls", "<=", 0),
    ("valid_json", "Valid JSON rate", "valid_json_rate", ">=", 0.99),
    ("p50", "Latency p50 (s)", "latency_p50_s", "<=", 1.2),
    ("p95", "Latency p95 (s)", "latency_p95_s", "<=", 3.0),
    ("errors", "Error and timeout rate", "error_rate", "<=", 0.01),
)


@dataclass(frozen=True)
class LabelledFrame:
    scene: str
    path: Path
    labels: Mapping[str, Any]


@dataclass
class Row:
    model: str
    scene: str
    frame: str
    repeat: int
    result: CallResult
    note: dict[str, Any] | None
    invalid_reason: str
    forbidden: list[str]
    marks: dict[str, str] = field(default_factory=dict)  # field -> correct | wrong | unsure


def load_labelled(root: Path, problems: list[str] | None = None) -> list[LabelledFrame]:
    """Every labelled frame under ``root``. A broken ``labels.json`` is skipped (and named in
    ``problems``), never fatal for the whole run."""
    frames: list[LabelledFrame] = []
    if not Path(root).is_dir():
        return frames
    for labels_path in sorted(Path(root).glob("*/labels.json")):
        try:
            data = json.loads(labels_path.read_text(encoding="utf-8"))
            labels = data.get("labels") or {}
            names = list(data.get("frames") or [])
            if not isinstance(labels, dict) or not all(isinstance(n, str) for n in names):
                raise ValueError("bad shape")
        except (OSError, ValueError, AttributeError, TypeError) as exc:
            if problems is not None:
                problems.append(f"{labels_path.parent.name}: labels.json skipped ({type(exc).__name__})")
            continue
        for name in names:
            path = labels_path.parent / name
            if path.is_file():
                frames.append(LabelledFrame(str(data.get("scene") or labels_path.parent.name), path, labels))
    return frames


def people_class(faces: str | None) -> str | None:
    if faces is None:
        return None
    return {"0": "none", "1": "one"}.get(faces, "two_plus")


def mark_row(note: Mapping[str, Any], labels: Mapping[str, Any]) -> dict[str, str]:
    marks: dict[str, str] = {}
    for key in SCORED:
        want = labels.get(key)
        if want is None or want == "unsure":
            continue
        got = note.get(key)
        marks[key] = "correct" if got == want else ("unsure" if got == "unsure" else "wrong")
    want_people = people_class(labels.get("faces"))  # the label's "faces" is the card's head-count of people
    if want_people in ("one", "two_plus"):
        got_people = {"yes": "two_plus", "no": "one"}.get(str(note.get("other_people")))
        marks["people"] = "unsure" if got_people is None else ("correct" if got_people == want_people else "wrong")
    if "objects" in labels:
        marks["objects"] = "correct" if sorted(note.get("objects") or []) == sorted(labels.get("objects") or []) else "wrong"
    return marks


def score_row(model: str, frame: LabelledFrame, repeat: int, result: CallResult) -> Row:
    note, reason, forbidden = None, "", []
    if result.ok:
        note, reason = validate_note(result.text)
        forbidden = forbidden_mentions(result.text)
        if note is None:
            reason = reason or "invalid"
        else:
            reason = ""
    row = Row(model, frame.scene, frame.path.name, repeat, result, note, reason, forbidden)
    if note is not None:
        row.marks = mark_row(note, frame.labels)
    return row


def metrics(rows: Sequence[Row], provider: Provider) -> dict[str, Any]:
    total = len(rows)
    answered = [r for r in rows if r.result.ok]
    valid = [r for r in answered if r.note is not None]
    errors = Counter(r.result.error for r in rows if not r.result.ok)
    m: dict[str, Any] = {
        "calls": total,
        "answered": len(answered),
        "valid": len(valid),
        "errors": dict(errors),
        "error_rate": (total - len(answered)) / total if total else None,
        "valid_json_rate": len(valid) / len(answered) if answered else None,
        "forbidden_calls": sum(1 for r in answered if r.forbidden),
        "reasoning_token_calls": sum(1 for r in rows if r.result.reasoning_tokens > 0),
    }
    for key in (*SCORED, "people", "objects"):
        marks = [r.marks[key] for r in valid if key in r.marks]
        m[f"acc_{key}"] = sum(1 for x in marks if x == "correct") / len(marks) if marks else None
        m[f"n_{key}"] = len(marks)
    scored = [(r, k) for r in valid for k in SCORED if k in r.marks]
    conf_wrong = sum(1 for r, k in scored if r.marks[k] == "wrong" and r.note and r.note.get("confidence") == "high")
    m["confident_wrong_rate"] = conf_wrong / len(scored) if scored else None
    m["wrong_rate"] = sum(1 for r, k in scored if r.marks[k] == "wrong") / len(scored) if scored else None
    lat = [r.result.latency_ms / 1000 for r in answered]
    m["latency_p50_s"] = median(lat)
    m["latency_p95_s"] = pct(lat, 0.95)
    tin = [r.result.tokens_in for r in answered]
    tout = [r.result.tokens_out for r in answered]
    treason = [r.result.reasoning_tokens for r in answered]
    m["tokens_in_avg"] = sum(tin) / len(tin) if tin else None
    m["tokens_out_avg"] = sum(tout) / len(tout) if tout else None
    m["reasoning_tokens_avg"] = sum(treason) / len(treason) if treason else None
    if tin:
        billed_out = m["tokens_out_avg"] + (m["reasoning_tokens_avg"] or 0)
        per_call = provider.cost(m["tokens_in_avg"], billed_out)
        m["cost_per_call_usd"] = per_call
        m["cost_per_interview_usd"] = per_call * CALLS_PER_INTERVIEW
        if provider.price_in_offpeak is not None:
            m["cost_per_interview_offpeak_usd"] = provider.cost(m["tokens_in_avg"], billed_out, offpeak=True) * CALLS_PER_INTERVIEW
    return m


def judge(m: Mapping[str, Any]) -> tuple[str, list[tuple[str, str, Any, str]]]:
    """("PASS" | "FAIL" | "INCOMPLETE", [(label, result, value, rule)])."""
    checks = []
    failed = missing = False
    for _cid, label, key, op, limit in BAR:
        value = m.get(key)
        rule = f"{op} {limit}"
        if value is None:
            checks.append((label, "n/a", None, rule))
            missing = True
            continue
        ok = value >= limit if op == ">=" else value <= limit
        checks.append((label, "PASS" if ok else "FAIL", value, rule))
        failed |= not ok
    return ("FAIL" if failed else ("INCOMPLETE" if missing else "PASS")), checks


def recommendation(verdicts: Mapping[str, str]) -> str:
    if verdicts.get("deepseek") == "PASS":
        return "Recommendation: DeepSeek (deepseek-flash). It passes the bar, and it is the provider Lexy already uses."
    if verdicts.get("gemini") == "PASS":
        return "Recommendation: Gemini (gemini-3.1-flash-lite). DeepSeek does not pass the bar; Gemini does."
    others = [a for a, v in verdicts.items() if v == "PASS" and a not in ("deepseek", "gemini")]
    tail = f" ({', '.join(others)} passes, but it is not one of the two candidates in the design.)" if others else ""
    if any(v == "INCOMPLETE" for v in verdicts.values()) and not any(v == "PASS" for v in verdicts.values()):
        return "Recommendation: none yet. Some checks have no labelled frames (n/a): capture more scenes and run again." + tail
    return "Recommendation: neither passes the bar. Slice 3 (she describes what she sees) waits." + tail


async def run_bakeoff(
    frames: Sequence[LabelledFrame],
    callers: Mapping[str, Caller],
    *,
    repeats: int = 3,
    px: int = 640,
    detail: str = "low",
    max_tokens: int = MAX_TOKENS,
    timeout_s: float = TIMEOUT_S,
    concurrency: int = 4,
    progress: Any = None,
    warm_up: bool = True,
) -> list[Row]:
    jpegs = {f.path: prepare_jpeg(f.path, px) for f in frames}
    sem = asyncio.Semaphore(max(1, concurrency))
    first = next((f for f in frames if jpegs[f.path] is not None), None)
    if warm_up and first is not None:
        # one untimed, unscored call per model, so connection setup is not in the latencies
        jpeg = jpegs[first.path]
        assert jpeg is not None
        await asyncio.gather(
            *(
                c.call(
                    vision_messages(PROMPT, jpeg, detail),
                    max_tokens=max_tokens,
                    timeout_s=timeout_s,
                    json_mode=True,
                    temperature=0.0,
                    hint=first.labels,
                )
                for c in callers.values()
            )
        )
    jobs = [(rep, f, alias) for rep in range(1, repeats + 1) for f in frames for alias in callers]
    rows: list[Row] = []

    async def one(rep: int, frame: LabelledFrame, alias: str) -> None:
        jpeg = jpegs[frame.path]
        async with sem:
            if jpeg is None:
                result = CallResult(False, error="bad_response", error_detail="frame could not be encoded under 150 KB")
            else:
                result = await callers[alias].call(
                    vision_messages(PROMPT, jpeg, detail),
                    max_tokens=max_tokens,
                    timeout_s=timeout_s,
                    json_mode=True,
                    temperature=0.0,
                    hint=frame.labels,
                )
        rows.append(score_row(alias, frame, rep, result))
        if progress is not None:
            progress(len(rows), len(jobs))

    await asyncio.gather(*(one(*job) for job in jobs))
    rows.sort(key=lambda r: (r.model, r.scene, r.frame, r.repeat))
    return rows


def prepare_jpeg(path: Path, px: int) -> bytes | None:
    """The frame as the watcher sends it: ``engines/vlm.py``'s encoder, at most ``px`` and 150 KB."""
    import numpy as np
    from PIL import Image

    from r1_watch.engines.vlm import jpeg_for
    from r1_watch.evalcap import RgbImage
    from r1_watch.media import DecodedFrame

    rgb = np.asarray(Image.open(path).convert("RGB"))
    frame = DecodedFrame(0, int(rgb.shape[1]), int(rgb.shape[0]), True, RgbImage(rgb))
    return jpeg_for(frame, max_side=px, max_bytes=MAX_JPEG)


CSV_FIELDS = (
    "model",
    "scene",
    "frame",
    "repeat",
    "ok",
    "error",
    "error_detail",
    "latency_ms",
    "tokens_in",
    "tokens_out",
    "reasoning_tokens",
    "valid_json",
    "invalid_reason",
    "forbidden",
    "confidence",
)


def write_csv(rows: Sequence[Row], path: Path) -> None:
    keys = (*SCORED, "objects", *REPORTED)  # the REPORTED fields are written, never scored
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow([*CSV_FIELDS, *(f"pred_{k}" for k in keys), *(f"mark_{k}" for k in (*SCORED, "people", "objects"))])
        for r in rows:
            note = r.note or {}
            w.writerow(
                [
                    r.model,
                    r.scene,
                    r.frame,
                    r.repeat,
                    int(r.result.ok),
                    r.result.error,
                    r.result.error_detail,
                    r.result.latency_ms,
                    r.result.tokens_in,
                    r.result.tokens_out,
                    r.result.reasoning_tokens,
                    int(r.note is not None),
                    r.invalid_reason,
                    "+".join(r.forbidden),
                    note.get("confidence", ""),
                    *("+".join(note[k]) if isinstance(note.get(k), list) else note.get(k, "") for k in keys),
                    *(r.marks.get(k, "") for k in (*SCORED, "people", "objects")),
                ]
            )


def _fmt(value: Any, key: str) -> str:
    if value is None:
        return "n/a"
    if key.endswith("_s"):
        return f"{value:.2f}"
    if key.startswith(("acc_", "valid_", "error_rate", "confident", "wrong")):
        return f"{100 * value:.1f}%"
    if key.startswith("cost"):
        return f"${value:.5f}" if value < 0.01 else f"${value:.3f}"
    if isinstance(value, float):
        return f"{value:.1f}"
    return str(value)


def report_markdown(
    rows: Sequence[Row],
    providers: Mapping[str, Provider],
    settings: Mapping[str, Any],
    *,
    dry_run: bool,
) -> tuple[str, dict[str, str]]:
    aliases = list(providers)
    per = {a: metrics([r for r in rows if r.model == a], providers[a]) for a in aliases}
    verdicts: dict[str, str] = {}
    judged = {}
    for a in aliases:
        verdicts[a], judged[a] = judge(per[a])
    prompt_id = hashlib.sha256(PROMPT.encode()).hexdigest()[:12]
    out = ["# Lexy lab: vision-model bake-off", ""]
    if dry_run:
        out += ["**DRY RUN: the answers come from the built-in fake model, not from DeepSeek or Gemini. These numbers mean nothing.**", ""]
    out += [f"- Run: {datetime.now():%Y-%m-%d %H:%M}", f"- Prompt id: `{prompt_id}` (identical for every model)"]
    out += [f"- {k}: {v}" for k, v in settings.items()]
    out += ["- Temperature 0, JSON output, no retries.", f"- Prices: {PRICES_SOURCE}."]
    for a in aliases:
        p = providers[a]
        out.append(f"- {a}: model `{p.model}`, {p.thinking}; prices {p.price_note}")
    out += ["", "## Results", "", "| Measure | " + " | ".join(aliases) + " |", "|---|" + "---|" * len(aliases)]
    rows_spec = (
        ("Calls", "calls"),
        ("Answered", "answered"),
        ("Valid notes", "valid"),
        ("Valid JSON rate", "valid_json_rate"),
        ("Error and timeout rate", "error_rate"),
        ("Glasses", "acc_glasses"),
        ("Top colour family", "acc_top_colour"),
        ("Top type", "acc_top_type"),
        ("Facial hair", "acc_facial_hair"),
        ("Background kind", "acc_background_kind"),
        ("Lighting", "acc_lighting"),
        ("Faces (exact)", "acc_faces"),
        ("One vs two-or-more people", "acc_people"),
        ("Face visible", "acc_main_face_visible"),
        ("Other people", "acc_other_people"),
        ("Objects (exact set)", "acc_objects"),
        ("Wrong rate (all fields)", "wrong_rate"),
        ("Confident-wrong rate", "confident_wrong_rate"),
        ("Forbidden-attribute mentions (calls)", "forbidden_calls"),
        ("Calls with reasoning tokens", "reasoning_token_calls"),
        ("Reasoning tokens, average (costed as output)", "reasoning_tokens_avg"),
        ("Latency p50 (s)", "latency_p50_s"),
        ("Latency p95 (s)", "latency_p95_s"),
        ("Tokens in, average", "tokens_in_avg"),
        ("Tokens out, average", "tokens_out_avg"),
        ("Cost per call (peak / list)", "cost_per_call_usd"),
        (f"Cost per 30-minute interview ({CALLS_PER_INTERVIEW} calls)", "cost_per_interview_usd"),
        ("Cost per interview, DeepSeek off-peak", "cost_per_interview_offpeak_usd"),
    )
    for label, key in rows_spec:
        out.append(f"| {label} | " + " | ".join(_fmt(per[a].get(key), key) for a in aliases) + " |")
    out.append(
        "| Errors by kind | " + " | ".join(", ".join(f"{k} {v}" for k, v in per[a]["errors"].items()) or "none" for a in aliases) + " |"
    )
    out += ["", "## The bar", "", "| Check | Rule | " + " | ".join(aliases) + " |", "|---|---|" + "---|" * len(aliases)]
    for i, (_cid, label, key, op, limit) in enumerate(BAR):
        cells = []
        for a in aliases:
            _l, res, value, _rule = judged[a][i]
            cells.append(f"{res} ({_fmt(value, key)})" if value is not None else "n/a")
        out.append(f"| {label} | {op} {limit} | " + " | ".join(cells) + " |")
    out.append("| **Verdict** | | " + " | ".join(f"**{verdicts[a]}**" for a in aliases) + " |")
    out += ["", "No recommendation: this is a dry run with fake answers." if dry_run else recommendation(verdicts), ""]
    return "\n".join(out), verdicts
