"""Score replayed flags against labelled staff calls (design section 12.3), and compare configurations.

    python tools/score.py --labels labels.csv [--meta calls.csv] [--tolerance-s 5]
        (--flags flags.jsonl | --runs runs.csv) [--json report.json] [--table]

Inputs (all plain text, no media):

- ``labels.csv``: one labelled behaviour per row: ``call_id,rule_id,started_ms,ended_ms`` (times on
  the same clock as the flags: Recall's absolute milliseconds). Extra columns are ignored.
- ``calls.csv`` (optional, the metadata): one row per call: ``call_id,duration_s`` and optionally
  ``honest_s`` (seconds of honest behaviour in the call; default: the duration minus the labelled
  spans), ``honest`` (``true`` for an honest control call), and any number of SUBGROUP columns
  (``glasses``, ``light``, ``device``, ``skin_tone``, ``resolution_bucket``...). Every column that is
  not one of those four is reported as a subgroup.
- flags: ``--flags flags.jsonl`` (one run of one call, call id ``call``), or ``--runs runs.csv`` with
  ``config,call_id,flags_path`` rows: every configuration over the same calls. ``tools/replay.py``
  writes the flags; its ``{"summary": ...}`` line is skipped.

Matching: a flag matches a label of the same rule in the same call when its start is within the
tolerance (default 5 s) of the label's start or the two intervals overlap; each label matches at
most one flag and each flag at most one label (earliest first).

Per configuration and rule:
- ``recall`` with its 95% Wilson interval (``recall_lo``, ``recall_hi``);
- ``false_flags``, ``false_per_honest_hour``, ``false_per_honest_interview`` (over the calls marked
  ``honest``; null when none are);
- detection delay of the hits (flag start minus label start, seconds): ``delay_p50_s``,
  ``delay_p95_s``;
- ``subgroups``: the same recall and false rate per value of every subgroup column, plus
  ``false_rate_ratio_max`` (the worst subgroup's false rate over the overall one: the fairness gate
  of section 12.4 wants it at most 2).

``--table`` prints one comparison table (markdown) of every configuration side by side, rule by
rule: the "same data through a vision AI" comparison of section 12.6.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

META_FIXED = ("call_id", "duration_s", "honest_s", "honest")


def wilson(hits: int, n: int, z: float = 1.96) -> tuple[float | None, float | None]:
    """The 95% Wilson score interval of a proportion."""
    if n <= 0:
        return None, None
    p = hits / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return round(max(0.0, centre - half), 4), round(min(1.0, centre + half), 4)


def percentile(values: Sequence[float], q: float) -> float | None:
    """Linear-interpolated percentile (q in 0..1); None for no values."""
    if not values:
        return None
    ordered = sorted(values)
    pos = q * (len(ordered) - 1)
    lo, hi = int(math.floor(pos)), int(math.ceil(pos))
    return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo), 3)


def _matches(flag: Mapping[str, Any], label: Mapping[str, Any], tol_ms: int) -> bool:
    fs, ls = int(flag["started_ms"]), int(label["started_ms"])
    if abs(fs - ls) <= tol_ms:
        return True
    fe = int(flag.get("ended_ms") or fs)
    le = int(label.get("ended_ms") or ls)
    return fs <= le and ls <= fe


def match_call(flags: list[Mapping[str, Any]], labels: list[Mapping[str, Any]], tol_ms: int) -> tuple[list[float], int, int]:
    """(delays of hits in s, misses, false flags) for ONE rule in ONE call."""
    flags = sorted(flags, key=lambda f: int(f["started_ms"]))
    labels = sorted(labels, key=lambda lab: int(lab["started_ms"]))
    used: set[int] = set()
    delays: list[float] = []
    misses = 0
    for label in labels:
        for i, flag in enumerate(flags):
            if i not in used and _matches(flag, label, tol_ms):
                used.add(i)
                delays.append(round((int(flag["started_ms"]) - int(label["started_ms"])) / 1000, 3))
                break
        else:
            misses += 1
    return delays, misses, len(flags) - len(used)


def score(flags: Iterable[Mapping[str, Any]], labels: Iterable[Mapping[str, Any]], tolerance_s: float = 5.0) -> dict[str, Any]:
    """One call, no metadata (the simple form; ``evaluate`` is the full one)."""
    calls = {"call": [dict(f, call_id="call") for f in flags]}
    labs = [dict(lab, call_id="call") for lab in labels]
    return evaluate(calls, labs, {}, tolerance_s)


def _honest_s(call: str, meta: Mapping[str, Mapping[str, str]], labels: list[Mapping[str, Any]]) -> float | None:
    row = meta.get(call)
    if row is None:
        return None
    if row.get("honest_s"):
        return float(row["honest_s"])
    if row.get("duration_s"):
        spans = sum(
            max(0, int(lab.get("ended_ms") or lab["started_ms"]) - int(lab["started_ms"])) for lab in labels if lab["call_id"] == call
        )
        return max(0.0, float(row["duration_s"]) - spans / 1000)
    return None


def _rule_block(
    rule: str,
    calls: Mapping[str, list[Mapping[str, Any]]],
    labels: list[Mapping[str, Any]],
    meta: Mapping[str, Mapping[str, str]],
    tol_ms: int,
    call_ids: Iterable[str],
) -> dict[str, Any]:
    delays: list[float] = []
    hits = misses = false = 0
    false_honest_calls = 0
    honest_calls = 0
    honest_s = 0.0
    honest_known = True
    for call in call_ids:
        f = [x for x in calls.get(call, []) if x["rule_id"] == rule]
        lab = [x for x in labels if x["call_id"] == call and x["rule_id"] == rule]
        d, m, fl = match_call(f, lab, tol_ms)
        delays += d
        hits += len(d)
        misses += m
        false += fl
        hs = _honest_s(call, meta, labels)
        if hs is None:
            honest_known = False
        else:
            honest_s += hs
        if str((meta.get(call) or {}).get("honest", "")).lower() == "true":
            honest_calls += 1
            false_honest_calls += fl
    n = hits + misses
    lo, hi = wilson(hits, n)
    return {
        "labels": n,
        "hits": hits,
        "misses": misses,
        "false_flags": false,
        "recall": round(hits / n, 4) if n else None,
        "recall_lo": lo,
        "recall_hi": hi,
        "honest_hours": round(honest_s / 3600, 3) if honest_known else None,
        "false_per_honest_hour": round(false / (honest_s / 3600), 3) if honest_known and honest_s > 0 else None,
        "honest_interviews": honest_calls,
        "false_per_honest_interview": round(false_honest_calls / honest_calls, 3) if honest_calls else None,
        "delay_p50_s": percentile(delays, 0.5),
        "delay_p95_s": percentile(delays, 0.95),
        "delays_s": delays,
    }


def evaluate(
    calls: Mapping[str, list[Mapping[str, Any]]],
    labels: list[Mapping[str, Any]],
    meta: Mapping[str, Mapping[str, str]],
    tolerance_s: float = 5.0,
) -> dict[str, Any]:
    """One configuration: ``calls`` maps call id -> its flags."""
    tol = int(tolerance_s * 1000)
    call_ids = sorted(set(calls) | {lab["call_id"] for lab in labels})
    rules = sorted({f["rule_id"] for fl in calls.values() for f in fl} | {lab["rule_id"] for lab in labels})
    subgroup_cols = sorted({k for row in meta.values() for k in row if k not in META_FIXED})
    out: dict[str, Any] = {"tolerance_s": tolerance_s, "calls": len(call_ids), "rules": {}}
    for rule in rules:
        block = _rule_block(rule, calls, labels, meta, tol, call_ids)
        groups: dict[str, Any] = {}
        ratio_max: float | None = None
        overall = block["false_per_honest_hour"]
        for col in subgroup_cols:
            for value in sorted({(meta.get(c) or {}).get(col, "") for c in call_ids} - {""}):
                ids = [c for c in call_ids if (meta.get(c) or {}).get(col) == value]
                sub = _rule_block(rule, calls, labels, meta, tol, ids)
                groups[f"{col}={value}"] = {
                    k: sub[k] for k in ("labels", "recall", "recall_lo", "recall_hi", "false_flags", "false_per_honest_hour")
                }
                rate = sub["false_per_honest_hour"]
                if overall and rate is not None:
                    ratio_max = max(ratio_max or 0.0, round(rate / overall, 3))
        block["subgroups"] = groups
        block["false_rate_ratio_max"] = ratio_max
        out["rules"][rule] = block
    return out


def compare_table(reports: Mapping[str, Mapping[str, Any]]) -> str:
    """Markdown: rules down, configurations across."""
    configs = list(reports)
    rules = sorted({r for rep in reports.values() for r in rep["rules"]})
    head = (
        "| rule | "
        + " | ".join(
            f"{c}: recall [95% CI] | {c}: false / honest h | {c}: false / honest interview | {c}: delay p50 / p95 s" for c in configs
        )
        + " |"
    )
    sep = "|---|" + "---|" * (4 * len(configs))
    lines = [head, sep]

    def fmt(v: Any) -> str:
        return "-" if v is None else str(v)

    for rule in rules:
        cells = [rule]
        for c in configs:
            b = reports[c]["rules"].get(rule)
            if b is None:
                cells += ["-", "-", "-", "-"]
                continue
            cells.append(f"{fmt(b['recall'])} [{fmt(b['recall_lo'])}, {fmt(b['recall_hi'])}] (n={b['labels']})")
            cells.append(fmt(b["false_per_honest_hour"]))
            cells.append(fmt(b["false_per_honest_interview"]))
            cells.append(f"{fmt(b['delay_p50_s'])} / {fmt(b['delay_p95_s'])}")
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines)


def load_flags(path: str) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as fh:
        rows = [json.loads(line) for line in fh if line.strip()]
    return [r for r in rows if "rule_id" in r]


def load_csv(path: str) -> list[dict[str, str]]:
    with open(path, encoding="utf-8", newline="") as fh:
        return [{k.strip(): (v or "").strip() for k, v in row.items() if k} for row in csv.DictReader(fh)]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--labels", required=True)
    parser.add_argument("--meta")
    parser.add_argument("--flags")
    parser.add_argument("--runs")
    parser.add_argument("--tolerance-s", type=float, default=5.0)
    parser.add_argument("--json")
    parser.add_argument("--table", action="store_true")
    args = parser.parse_args(argv)
    labels: list[dict[str, Any]] = []
    for row in load_csv(args.labels):
        labels.append(
            {
                "call_id": row.get("call_id") or "call",
                "rule_id": row["rule_id"],
                "started_ms": int(row["started_ms"]),
                "ended_ms": int(row.get("ended_ms") or row["started_ms"]),
            }
        )
    meta = {row["call_id"]: row for row in load_csv(args.meta)} if args.meta else {}
    configs: dict[str, dict[str, list[dict[str, Any]]]] = {}
    if args.runs:
        for row in load_csv(args.runs):
            configs.setdefault(row["config"], {})[row["call_id"]] = load_flags(row["flags_path"])
    elif args.flags:
        configs["run"] = {"call": load_flags(args.flags)}
        labels = [dict(lab, call_id="call") for lab in labels]
    else:
        parser.error("--flags or --runs is required")
    reports = {name: evaluate(calls, labels, meta, args.tolerance_s) for name, calls in configs.items()}
    if args.json:
        with open(args.json, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(reports, fh, indent=2)
    if args.table:
        print(compare_table(reports))
    if not args.json and not args.table:
        print(json.dumps(reports, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
