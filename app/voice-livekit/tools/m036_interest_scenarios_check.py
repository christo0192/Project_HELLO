"""PASS / FAIL per interest-check scenario from a simulator run (A11).

    python tools/m036_interest_scenarios_check.py --out <run dir> [--mode deterministic|provider]
        [--source-dir tools/m036_interest_scenarios]

Reads every ``<out>/runs/*.json`` and the scenario sources' ``expect``:
* ``decisions``: the ``phone_interest:<category>`` lines the on arm must log
  (each at least once; ``production_log_counts`` holds counts, so order is not
  checked here, the coordinator tests check order);
* ``ending``: ``questions`` (a planned question was committed, no
  ``candidate.not_interested``), ``not_interested`` (the event was posted, no
  question committed, no ``assessment.completed``) or ``callback`` (the
  busy path logged, no ``candidate.not_interested``);
* ``s27``: ``phone_auto_parts:<category>`` lines that must appear.
The off arm (master off) must log no ``phone_interest`` decision at all.

0169 bot-type sources (``expect.bot_type`` present, tools/m036_bot_type_scenarios)
add: ``pitch`` (cold / warm / reactivation: the spoken opener is that type's),
``applied_only_in_pitch`` (at most one spoken line says they applied),
``no_history_claim`` (no reactivation line claims history beyond "in touch
earlier"), ``no_opener`` (no decision on any arm). For those sources the
``master-off-children-on`` arm is held to the off rule, and an openers-off arm
(``openers_off`` or ``rollback-phone-bot-type-openers``) is held to it for warm
and reactivation: today's call, no decision, no ``candidate.not_interested``.
In deterministic mode only scenarios marked ``deterministic`` are judged (the
others need the real judge); they print SKIP. Content-free output.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCES = HERE / "m036_interest_scenarios"
OPENERS_OFF_ARMS = ("openers_off", "rollback-phone-bot-type-openers")
_NOT_DECISIONS = ("asked", "waiting", "fallback_line", "skipped_no_role")


def _spoken_lines(run: dict) -> list[str]:
    return [" ".join(str(r.get("text") or "").split()) for r in run.get("tts_requests") or [] if isinstance(r, dict)]


def check_bot_type(run: dict, expect: dict) -> list[str] | None:
    """0169: the bot-type rules, or None when the source is not a bot-type one
    (every older source keeps exactly the checks below)."""
    if "bot_type" not in expect:
        return None
    import re  # noqa: PLC0415
    import sys  # noqa: PLC0415
    sys.path.insert(0, str(HERE.parent))
    import phone_interest  # noqa: PLC0415

    counts = run.get("production_log_counts") or {}
    api = run.get("api") or {}
    events = [e.get("event") for e in api.get("events") or [] if isinstance(e, dict)]
    interest = {k.split(":", 1)[1] for k in counts if k.startswith("phone_interest:")}
    decided = sorted(k for k in interest if k not in _NOT_DECISIONS)
    arm = run.get("variant")
    bot_type = expect.get("bot_type")
    today = arm in ("off", "master-off-children-on") or (
        arm in OPENERS_OFF_ARMS and bot_type in ("warm", "reactivation"))
    if today or expect.get("no_opener"):
        failures = []
        if decided:
            failures.append(f"{arm} arm logged interest decisions: " + ",".join(decided))
        if "candidate.not_interested" in events:
            failures.append(f"{arm} arm posted candidate.not_interested")
        return failures
    failures = check_run({**run, "variant": "on"}, {k: v for k, v in expect.items()
                                                    if k not in ("pitch", "applied_only_in_pitch", "no_history_claim")})
    # TTS requests are sentence fragments: read the whole spoken text, then its sentences.
    spoken = " ".join(_spoken_lines(run))
    sentences = re.split(r"(?<=[.?!])\s+", spoken)
    applied = re.compile(r"\bappl(?:y|ied|ying|ication)\b", re.I)
    pitch = expect.get("pitch")
    if pitch == "warm" and not applied.search(spoken):
        failures.append("no warm pitch spoken")
    if pitch == "reactivation" and not ("in touch" in spoken and "again" in spoken):
        failures.append("no reactivation pitch spoken")
    if pitch == "cold" and not ("taking this further" in spoken and "stood out" in spoken):
        failures.append("no cold pitch spoken")
    if pitch in ("cold", "reactivation") and applied.search(spoken):
        failures.append("a spoken line says they applied")
    if expect.get("applied_only_in_pitch") and len(applied.findall(spoken)) > 1:
        failures.append("more than one spoken line says they applied")
    if expect.get("no_history_claim"):
        history = [x for x in sentences if re.search(r"\b(?:again|earlier|in touch|before)\b", x, re.I)]
        if any(phone_interest.has_history_claim(x, "Program Advisor") for x in history):
            failures.append("a spoken line claims history beyond 'in touch earlier'")
    return failures


def check_run(run: dict, expect: dict) -> list[str]:
    """The failures for one run (empty = PASS)."""
    counts = run.get("production_log_counts") or {}
    api = run.get("api") or {}
    events = [e.get("event") for e in api.get("events") or [] if isinstance(e, dict)]
    committed = [b.get("question_key") for b in api.get("boundaries") or [] if isinstance(b, dict)]
    arm = run.get("variant")
    interest = {k.split(":", 1)[1]: v for k, v in counts.items() if k.startswith("phone_interest:")}
    failures: list[str] = []
    if arm == "off" and str(expect.get("ending", "")).startswith("consent_"):
        return failures  # the bundle off: today's consent line, nothing new to check
    if arm == "off":
        decided = {k for k in interest if k not in ("asked", "waiting", "fallback_line", "skipped_no_role")}
        if decided:
            failures.append("off arm logged interest decisions: " + ",".join(sorted(decided)))
        return failures
    for category in expect.get("decisions", []):
        if category not in interest:
            failures.append(f"missing decision {category}")
    ending = expect.get("ending")
    if ending == "not_interested":
        if "candidate.not_interested" not in events:
            failures.append("no candidate.not_interested event")
        if committed:
            failures.append("a planned question was committed")
        if "assessment.completed" in events:
            failures.append("an assessment was completed")
    elif ending == "questions":
        if not committed:
            failures.append("no planned question committed")
        if "candidate.not_interested" in events:
            failures.append("candidate.not_interested posted")
    elif ending == "callback":
        if "busy_callback" not in interest:
            failures.append("no busy path")
        if "candidate.not_interested" in events:
            failures.append("candidate.not_interested posted")
    elif ending in ("consent_callback", "consent_refused"):
        # Addendum 1 W2: the consent step decided; never a grant, never questions.
        if "disclosure.delivered" in events or committed:
            failures.append("consent was granted")
        refused = "disclosure.refused" in events
        if ending == "consent_refused" and not refused:
            failures.append("no disclosure.refused")
        if ending == "consent_callback" and refused:
            failures.append("a busy reply was recorded as a consent refusal")
    for category in expect.get("consent", []):
        if f"phone_consent_availability:{category}" not in counts:
            failures.append(f"missing consent {category}")
    if expect.get("no_source_claim"):
        # Addendum 3: nothing the bot said claims how the profile reached us.
        import sys  # noqa: PLC0415
        sys.path.insert(0, str(HERE.parent))
        import phone_interest  # noqa: PLC0415

        spoken = " ".join(str(r.get("text") or "") for r in run.get("tts_requests") or [] if isinstance(r, dict))
        if phone_interest.has_source_claim(spoken):
            failures.append("a spoken line claims how the profile reached us")
    if expect.get("return_check"):
        # Decision 5: the short return check was asked, never the full interest line.
        spoken = " ".join(str(r.get("text") or "") for r in run.get("tts_requests") or [] if isinstance(r, dict))
        spoken = " ".join(spoken.split())
        if "Is now a good time for a few minutes on the" not in spoken:
            failures.append("no return check spoken")
        if "taking this further" in spoken:
            failures.append("the full interest line was spoken on a callback leg")
    for category in expect.get("s27", []):
        if not any(k == f"phone_auto_parts:{category}" for k in counts):
            failures.append(f"missing S27 {category}")
    return failures


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", required=True)
    ap.add_argument("--mode", choices=("deterministic", "provider"), default="provider")
    ap.add_argument("--source-dir", default=str(SOURCES))
    args = ap.parse_args(argv)
    expects = {}
    for path in sorted(Path(args.source_dir).glob("*.json")):
        source = json.loads(path.read_text(encoding="utf-8"))
        expects[source["session_id"]] = source.get("expect") or {}
    failed = 0
    for path in sorted((Path(args.out) / "runs").glob("*.json")):
        run = json.loads(path.read_text(encoding="utf-8"))
        name, arm = run.get("source_id"), run.get("variant")
        expect = expects.get(name)
        if expect is None:
            continue
        held_to_today = arm in ("off", "master-off-children-on") or (
            arm in OPENERS_OFF_ARMS and expect.get("bot_type") in ("warm", "reactivation"))
        if (args.mode == "deterministic" and not expect.get("deterministic") and arm != "off"
                and not ("bot_type" in expect and held_to_today)):
            print(f"SKIP {name} {arm} (needs the real judge)")
            continue
        bot_type_problems = check_bot_type(run, expect)
        problems = check_run(run, expect) if bot_type_problems is None else bot_type_problems
        failed += bool(problems)
        print(f"{'FAIL' if problems else 'PASS'} {name} {arm}" + (f": {'; '.join(problems)}" if problems else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
