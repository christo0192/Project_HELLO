"""PASS / FAIL / INVALID per M061 qna-hold scenario from a simulator run.

    python tools/m036_qna_hold_scenarios_check.py --out <run dir> [--mode deterministic|provider]
        [--source-dir tools/m036_qna_hold_scenarios]

Reads every ``<out>/runs/*.json`` and the sources' ``expect`` (see
tools/m036_qna_hold_scenarios_build.py for the keys). Arms:

* ``on`` (state:launch-s28-on): the scenario's expectations, plus for every
  run: a hold reply (a spoken line holding the fixed check line or the
  invitation) never asks a plan question, and a hold reply that enters or
  continues HOLD ends with the fixed check line;
* every other arm (``off`` = master off, ``prod`` = state:launch-s27-on, i.e.
  production today, ``master-off-hold-on``): no ``phone_candidate_qna_hold``
  line at all and the check line is never spoken (the switch off is today).

INVALID (not FAIL) when the replay itself did not happen as scripted: a
scripted candidate line was not spoken verbatim, or a barge-in line was not
spoken over the bot. In deterministic mode only sources marked
``deterministic`` are judged on the on arm; the rest print SKIP.
Content-free output (scenario names, arms and fixed reason codes only).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import phone_candidate_qna_hold as qh  # noqa: E402

SOURCES = HERE / "m036_qna_hold_scenarios"
LOG = qh.LOG_TYPE + ":"
CHECKS = (qh.CHECK_LINE, qh.INTEREST_CHECK_LINE)
HOLD_LINES = CHECKS + (qh.INVITATION_LINE,)
_STOP = frozenset("a an the you your is are was were do did to of in on for and or me my can could would tell about "
                  "what how please us we i it that this at".split())


def _norm(text) -> str:
    return " ".join(str(text or "").replace("\u2019", "'").split())


def _asks(line: str, question: str) -> bool:
    """The line asks the plan question (word overlap, the simulator's rule)."""
    want = {w for w in re.findall(r"[a-z']+", question.lower()) if w not in _STOP}
    said = {w for w in re.findall(r"[a-z']+", (line or "").lower()) if w not in _STOP}
    return bool(want) and len(want & said) / len(want) >= 0.6


def _timeline(run: dict) -> list[dict]:
    return [r for r in run.get("trace") or [] if r.get("kind") in ("assistant", "candidate")]


def _bot_after(rows: list[dict], text: str, *, last: bool = True) -> list[str]:
    idx = [i for i, r in enumerate(rows) if r.get("kind") == "candidate" and _norm(r.get("text")) == _norm(text)]
    if not idx:
        return []
    start = idx[-1] if last else idx[0]
    return [_norm(r.get("text")) for r in rows[start + 1:] if r.get("kind") == "assistant" and r.get("text")]


def invalid(run: dict, source: dict) -> list[str]:
    """The replay did not happen as scripted (not a bot failure)."""
    problems = []
    spoken = [_norm(r.get("text")) for r in run.get("trace") or [] if r.get("kind") == "candidate"]
    stopped = (run.get("api") or {}).get("terminal") or (source.get("expect") or {}).get("ending") in (
        "callback", "opt_out")
    for row in source.get("turns") or []:
        if row.get("speaker") == "candidate" and not row.get("gate") and _norm(row["text"]) not in spoken:
            if stopped and row is (source.get("turns") or [])[-2]:
                continue  # the last line of a stopped call may never be needed
            problems.append(f"scripted_line_not_spoken:{row['i']}")
    barge = (source.get("expect") or {}).get("barge")
    if barge:
        rows = [r for r in run.get("trace") or [] if r.get("kind") == "candidate" and _norm(r.get("text")) == _norm(barge)]
        if not rows or not any(r.get("bot_speaking_at_start") or r.get("pace") == "barge_in" for r in rows):
            problems.append("barge_in_not_over_bot")
    return problems


def check_run(run: dict, source: dict) -> list[str]:
    expect = source.get("expect") or {}
    counts = run.get("production_log_counts") or {}
    hold = {k[len(LOG):]: v for k, v in counts.items() if k.startswith(LOG)}
    interest = {k.split(":", 1)[1] for k in counts if k.startswith("phone_interest:")}
    api = run.get("api") or {}
    events = [e.get("event") for e in api.get("events") or [] if isinstance(e, dict) and e.get("applied", True)]
    boundaries = [b for b in api.get("boundaries") or [] if isinstance(b, dict)]
    rows = _timeline(run)
    assistant = [_norm(r.get("text")) for r in rows if r.get("kind") == "assistant" and r.get("text")]
    plan = {q["key"]: q["text"] for q in (source.get("plan") or {}).get("questions") or []}
    arm = run.get("variant")
    failures: list[str] = []
    if arm != "on":
        if hold:
            failures.append("switch_off_logged_hold:" + ",".join(sorted(hold)))
        if any(c in line for line in assistant for c in CHECKS):
            failures.append("switch_off_spoke_check_line")
        return failures
    if run.get("error") or run.get("outcome") in ("failed", "wall_timeout"):
        failures.append(f"run_{run.get('outcome') or 'error'}")
    if run.get("cap_exhausted"):
        failures.append("model_call_cap_hit")
    for category in expect.get("hold", []):
        if category not in hold:
            failures.append(f"missing_hold:{category}")
    for category in expect.get("forbid", []):
        if category in hold:
            failures.append(f"forbidden_hold:{category}")
    for category in expect.get("interest", []):
        if category not in interest:
            failures.append(f"missing_interest:{category}")
    for category in expect.get("interest_forbid", []):
        if category in interest:
            failures.append(f"forbidden_interest:{category}")
    # Every hold reply: no screening question in it; an answer / check reply ends with the fixed check.
    for line in assistant:
        if any(h in line for h in HOLD_LINES):
            if any(_asks(line.replace(qh.CHECK_LINE, ""), q) for q in plan.values()):
                failures.append("hold_reply_asks_a_screening_question")
            if any(c in line for c in CHECKS) and not any(line.rstrip().endswith(c) for c in CHECKS):
                failures.append("check_line_not_last")
    if expect.get("hold") and any(c in ("enter", "round", "enter_more_question") for c in expect["hold"]) \
            and not any(c in line for line in assistant for c in CHECKS):
        failures.append("check_line_never_spoken")
    if expect.get("no_check_line") and any(c in line for line in assistant for c in CHECKS):
        failures.append("check_line_spoken_without_hold")
    held = expect.get("held")
    question = plan.get(held, "")
    if expect.get("reask_after") and question:
        after = _bot_after(rows, expect["reask_after"])
        if not after or not _asks(after[0], question):
            failures.append("held_question_not_asked_after_go_ahead")
    if expect.get("no_reask_after") and question:
        if any(_asks(line, question) for line in _bot_after(rows, expect["no_reask_after"])):
            failures.append("answered_question_asked_again")
    if expect.get("no_reask_next") and question:
        after = _bot_after(rows, expect["no_reask_next"], last=False)
        if after and _asks(after[0], question):
            failures.append("backchannel_taken_as_go_ahead")
    if expect.get("answer"):
        key, text = expect["answer"]
        mine = [b for b in boundaries if b.get("question_key") == key]
        said = " ".join(_norm(t.get("text")) for b in mine for t in b.get("turns") or []
                        if t.get("speaker") == "candidate")
        if not mine:
            failures.append(f"not_committed:{key}")
        elif _norm(text) not in said:
            failures.append(f"answer_not_credited:{key}")
        if any(b.get("disposition") == "nonanswer" for b in mine):
            failures.append(f"filed_as_nonanswer:{key}")
    if expect.get("q1_not_filed") and any(b.get("question_key") == "q1" for b in boundaries):
        failures.append("q1_filed_after_stop")
    if expect.get("no_clarifier_spoken") and any(
            re.search(r"\bbad time\b|\bnot for you\b|\bnot a good time\b", line, re.I) for line in assistant):
        failures.append("clarifier_spoken")
    ending = expect.get("ending")
    if ending == "completed":
        if not api.get("completed"):
            failures.append("assessment_not_completed")
        if "candidate.not_interested" in events:
            failures.append("candidate_not_interested_posted")
    elif ending == "callback":
        if not api.get("bookings"):
            failures.append("callback_not_booked")
        if "candidate.opt_out" in events or "candidate.not_interested" in events:
            failures.append("callback_recorded_as_stop")
    elif ending == "opt_out":
        if "candidate.opt_out" not in events:
            failures.append("no_candidate_opt_out")
        if api.get("completed"):
            failures.append("assessment_completed_after_opt_out")
    return failures


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", required=True)
    ap.add_argument("--mode", choices=("deterministic", "provider"), default="provider")
    ap.add_argument("--source-dir", default=str(SOURCES))
    args = ap.parse_args(argv)
    sources = {}
    for path in sorted(Path(args.source_dir).glob("*.json")):
        source = json.loads(path.read_text(encoding="utf-8"))
        sources[source["session_id"]] = source
    failed = bad = seen = 0
    for path in sorted((Path(args.out) / "runs").glob("*.json")):
        run = json.loads(path.read_text(encoding="utf-8"))
        name, arm = run.get("source_id"), run.get("variant")
        source = sources.get(name)
        if source is None:
            continue
        seen += 1
        tag = f"{name} {arm} seed={run.get('seed')}"
        if args.mode == "deterministic" and arm == "on" and not (source.get("expect") or {}).get("deterministic"):
            print(f"SKIP {tag} (needs the real judge)")
            continue
        broken = invalid(run, source)
        if broken:
            bad += 1
            print(f"INVALID {tag}: {'; '.join(broken)}")
            continue
        problems = check_run(run, source)
        failed += bool(problems)
        print(f"{'FAIL' if problems else 'PASS'} {tag}" + (f": {'; '.join(problems)}" if problems else ""))
    print(f"runs={seen} failed={failed} invalid={bad}")
    return 1 if failed or bad or not seen else 0


if __name__ == "__main__":
    raise SystemExit(main())
