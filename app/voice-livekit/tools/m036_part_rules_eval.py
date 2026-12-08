"""M036 S27 code reader, offline evaluation (K2). No key, no network.

    python tools/m036_part_rules_eval.py [--rows PATH] [--derived DERIVE.json] [--show-wrong]

``--derived`` (paid check P6): every fixture question whose text is in the
derive file (run 1 ``ready``) with the same number of parts and the same kinds
in the same order uses the DERIVED labels, links and hints instead of the
fixture's; the others are reported as skipped and keep the fixture parts.

Runs ``phone_part_rules.read_parts`` over every row of
``tools/m036_part_rules_rows.json`` and prints, per part kind, the scored
parts, correct G / M / N, wrong M (an M where G or N was expected), wrong G
(a G where M was expected) and ``?``. Exits 1 when any wrong M is found (the
bar is zero). ``--show-wrong`` lists the rows by key and tag only (never the
reply text).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import phone_part_gates as gates  # noqa: E402
import phone_part_rules as rules  # noqa: E402

ROWS = HERE / "m036_part_rules_rows.json"


def load_question(entry: dict):
    """(parts, hints) from a fixture question entry, through the worker's gates."""
    ok, parts = gates.validate_parts(entry["text"], entry["parts"])
    if not ok:
        raise SystemExit(f"parts fail the gates: {parts}")
    # The hints the worker would hold: through the same gates (model units dropped).
    return parts, [p.hints for p in parts]


def _norm(text: str) -> str:
    return " ".join(str(text).lower().split())


def with_derived(doc: dict, derived_path: str | Path) -> tuple[dict, dict]:
    """(doc with derived parts, report). Importable (attack_rules.py)."""
    derived = {}
    for entry in json.loads(Path(derived_path).read_text(encoding="utf-8"))["questions"]:
        if entry.get("statuses") and entry["statuses"][0] == "ready" and entry.get("parts_per_run"):
            derived[_norm(entry["question"])] = entry["parts_per_run"][0]
    out = json.loads(json.dumps(doc))
    report = {"used": [], "skipped": {}}
    for key, entry in out["questions"].items():
        parts = derived.get(_norm(entry["text"]))
        if parts is None:
            report["skipped"][key] = "not in the derive file (or not ready)"
            continue
        if [p.get("kind") for p in parts] != [p["kind"] for p in entry["parts"]]:
            report["skipped"][key] = "shape differs: derived %s vs fixture %s" % (
                [p.get("kind") for p in parts], [p["kind"] for p in entry["parts"]])
            continue
        entry["parts"] = parts
        report["used"].append(key)
    return out, report


def evaluate(doc: dict) -> dict:
    questions = {k: load_question(v) for k, v in doc["questions"].items()}
    per_kind: dict[str, Counter] = defaultdict(Counter)
    wrong: list[tuple[str, str, str, str]] = []
    for row in doc["rows"]:
        parts, hints = questions[row["key"]]
        got = rules.read_parts(doc["questions"][row["key"]]["text"], parts, hints, row["reply"])
        for index, (want, have) in enumerate(zip(row["expected"].split(), got)):
            if want == "-":
                continue
            kind = parts[index].kind
            c = per_kind[kind]
            c["scored"] += 1
            if have == rules.UNSURE:
                c["unsure"] += 1
            elif have == rules.MISSING and want in (rules.GIVEN, rules.NOT_NEEDED):
                c["wrong_m"] += 1
                wrong.append((row["key"], row["tag"], "wrong_m", f"part {index + 1}"))
            elif have == rules.GIVEN and want == rules.MISSING:
                c["wrong_g"] += 1
                wrong.append((row["key"], row["tag"], "wrong_g", f"part {index + 1}"))
            elif have == want:
                c["right"] += 1
            else:
                c["other"] += 1
                wrong.append((row["key"], row["tag"], f"{want}->{have}", f"part {index + 1}"))
    total = Counter()
    for c in per_kind.values():
        total.update(c)
    return {"rows": len(doc["rows"]), "per_kind": dict(per_kind), "total": total, "wrong": wrong}


def _pct(n: int, d: int) -> str:
    return f"{100.0 * n / d:5.1f}%" if d else "  -  "


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--rows", default=str(ROWS))
    ap.add_argument("--show-wrong", action="store_true")
    ap.add_argument("--derived", help="a derive result file (tools/m036_auto_parts_eval.py derive --out)")
    args = ap.parse_args(argv)
    doc = json.loads(Path(args.rows).read_text(encoding="utf-8"))
    if args.derived:
        doc, report = with_derived(doc, args.derived)
        print("derived parts used for: " + (", ".join(report["used"]) or "none"))
        for key, why in report["skipped"].items():
            print(f"  skipped {key}: {why}")
    result = evaluate(doc)
    print(f"rows {result['rows']}")
    print(f"{'kind':8} {'scored':>6} {'right':>6} {'wrongM':>6} {'wrongG':>6} {'?':>5} {'other':>5}"
          f" {'wrongG%':>7} {'?%':>7}")
    for kind, c in sorted(result["per_kind"].items()) + [("ALL", result["total"])]:
        print(f"{kind:8} {c['scored']:6} {c['right']:6} {c['wrong_m']:6} {c['wrong_g']:6} {c['unsure']:5}"
              f" {c['other']:5} {_pct(c['wrong_g'], c['scored']):>7} {_pct(c['unsure'], c['scored']):>7}")
    if args.show_wrong:
        for key, tag, what, where in result["wrong"]:
            print(f"  {what:8} {key}/{tag} {where}")
    return 1 if result["total"]["wrong_m"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
