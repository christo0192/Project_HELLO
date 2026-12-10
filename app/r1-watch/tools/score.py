"""Score replayed flags against labels (skeleton for the section-12 evaluation).

    python tools/score.py --flags flags.jsonl --labels labels.jsonl [--tolerance-s 5]

``labels.jsonl``: one labelled episode per line, ``{"rule_id", "started_ms", "ended_ms"}``. A flag
matches a label of the same rule when its start is within the tolerance of the label's start, or
the two intervals overlap. Each label matches at most one flag. Output: one JSON object with, per
rule, the label count, flag count, hits, misses, false flags, recall and precision, and the
detection delay of every hit (flag start minus label start, in seconds). Confidence intervals,
subgroups and per-honest-hour rates are a later task.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Iterable, Mapping, Sequence
from typing import Any


def _load(path: str) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


def _matches(flag: Mapping[str, Any], label: Mapping[str, Any], tol_ms: int) -> bool:
    fs, ls = flag["started_ms"], label["started_ms"]
    if abs(fs - ls) <= tol_ms:
        return True
    fe = flag.get("ended_ms") or fs
    le = label.get("ended_ms") or ls
    return fs <= le and ls <= fe


def score(flags: Iterable[Mapping[str, Any]], labels: Iterable[Mapping[str, Any]], tolerance_s: float = 5.0) -> dict[str, Any]:
    tol = int(tolerance_s * 1000)
    flags = list(flags)
    labels = list(labels)
    rules = sorted({f["rule_id"] for f in flags} | {lab["rule_id"] for lab in labels})
    out: dict[str, Any] = {"tolerance_s": tolerance_s, "rules": {}}
    for rule in rules:
        rule_flags = sorted((f for f in flags if f["rule_id"] == rule), key=lambda f: f["started_ms"])
        rule_labels = sorted((lab for lab in labels if lab["rule_id"] == rule), key=lambda lab: lab["started_ms"])
        used: set[int] = set()
        hits = 0
        delays: list[float] = []
        for label in rule_labels:
            for i, flag in enumerate(rule_flags):
                if i in used or not _matches(flag, label, tol):
                    continue
                used.add(i)
                hits += 1
                delays.append(round((flag["started_ms"] - label["started_ms"]) / 1000, 2))
                break
        out["rules"][rule] = {
            "labels": len(rule_labels),
            "flags": len(rule_flags),
            "hits": hits,
            "misses": len(rule_labels) - hits,
            "false_flags": len(rule_flags) - len(used),
            "recall": round(hits / len(rule_labels), 4) if rule_labels else None,
            "precision": round(len(used) / len(rule_flags), 4) if rule_flags else None,
            "delays_s": delays,
        }
    return out


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--flags", required=True)
    parser.add_argument("--labels", required=True)
    parser.add_argument("--tolerance-s", type=float, default=5.0)
    args = parser.parse_args(argv)
    print(json.dumps(score(_load(args.flags), _load(args.labels), args.tolerance_s), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
