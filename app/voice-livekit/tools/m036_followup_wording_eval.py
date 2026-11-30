"""M036 S13 model-worded follow-ups: measure what the real model says.

Test-only tool (never in the Docker image). Subcommands:

  capture   run the REAL coordinator in the S12 simulator (deterministic
            provider, no network) and store the exact request body the
            production speaker node sends at each model follow-up turn
            (real SDK venv).
  generate  send each captured body to the interviewer model (DeepSeek via
            --env-file, by path only; keys are never printed) and store the
            reply text. Metered: --max-requests is charged before each send.
  classify  production checks on each generated line: the S09 stream guards
            as production gates them for a model follow-up, the reply
            rejection reason (hard vetoes), the runtime delivery verdict and
            independent defect flags.
  sheet     a labelling sheet WITHOUT the runtime verdict (blind labels).
  report    per-slot clean rate from the hand labels, defect shares, the
            runtime check's agreement with the labels, wording variety.

Synthetic candidate text only. Output stays under the --out directory.
"""
from __future__ import annotations

import argparse
import asyncio
import collections
import json
import math
import os
from pathlib import Path
import re
import sys
from typing import Any

WORKER = Path(__file__).resolve().parents[1]
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

import phone_question_slots as slots  # noqa: E402

#: The production template shapes (the S13 suite's plan questions).
PLAN = {
    "q1": "To start, could you tell me a little about yourself and walk me through your most recent role?",
    "q2": "In your previous roles, how did your actual results compare to the targets you were expected to reach?",
    "q3": "In your most recent role, how much talk time did you average and how many calls did you handle per day?",
    "q4": ("Have you worked day shifts before, and would you be comfortable working them from the "
           "Koramangala Bangalore office?"),
    "q5": ("Looking back at your company history, how long did you stay in each, and what led you to "
           "move from one to the next?"),
    "q6": "What is your current yearly CTC, not including any variable pay?",
    "q7": ("What is your expected annual CTC for this role, and how open are you to negotiating that "
           "number if an offer comes through?"),
    "q8": ("What is your notice period, and if things move ahead, would you be able to start by "
           "November 10th?"),
    "q9": ("Are you currently living in Bangalore, and if so, which part of the city, or if not, are "
           "you willing to relocate?"),
    "q10": ("In your previous role, which courses or products did you handle, and do you have "
            "experience selling tech courses?"),
}
ORDER = ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9", "q10"]

#: Askable slot -> ten synthetic partial answers (figure-heavy ones included,
#: to tempt a restated number). Each one is verified to select exactly that
#: slot against its plan question (tests.test_m036_followup_wording_eval).
BANK: dict[str, list[str]] = {
    "q2.actual_result": [
        "My target was 10 admissions per month.",
        "Our target was 25 admissions a month.",
        "We had a monthly target of 8 lakh revenue.",
        "My target used to be 20 sales a month.",
        "Target was 12 admissions monthly in my last company.",
        "My target was 6 admissions per month.",
        "The target was 12 sales a month.",
        "The target was 30 admissions per quarter.",
        "Our monthly target was 20 admissions.",
        "Target tha 15 admissions per month.",
    ],
    "q3.talk_time": [
        "I used to handle around 120 calls daily.",
        "Roughly 150 dials every day.",
        "I was making about 100 calls a day.",
        "Around 80 to 90 calls per day.",
        "Daily I used to do 200 calls.",
        "I handled close to 60 calls every day, mostly inbound.",
        "We had to make 120 calls a day minimum.",
        "About 70 calls daily.",
        "I would do around 140 dials each day.",
        "Calls were around 90 per day.",
        # Tune: ten more contexts for the measured q3.talk_time target.
        "It was a busy job, around 150 calls daily.",
        "Around 110 calls per day, mostly outbound.",
        "We had a target of 100 dials per day and I usually did it.",
        "On a normal day I handled 75 calls.",
        "I was doing around 130 calls every day, mostly to parents.",
        "I handled 100 to 120 calls per day.",
        "Usually 60 to 70 calls daily, all follow-ups.",
        "I used to make 180 calls a day.",
        "Around 95 calls a day on average.",
        "I handled about 50 calls daily, but long ones.",
    ],
    "q3.call_count": [
        "Around 3 hours of talk time.",
        "My talk time was about four hours.",
        "Talk time was around two and a half hours daily.",
        "I used to average 3.5 hours of talk time.",
        "Daily talk time was close to 4 hours.",
        "Around 180 minutes of talk time per day.",
        "My average talk time was about three hours.",
        "Talk time used to be two hours minimum.",
        "I had roughly 5 hours of talk time a day.",
        "Talk time was around 3 hours on most days.",
    ],
    "q4.prior_day_shift": [
        "I can come to the Koramangala office, that's fine.",
        "The Koramangala office is fine for me.",
        "Working from the Koramangala office is okay with me.",
        "Koramangala office works for me.",
        "The office location works for me, Koramangala is close by.",
        "I am fine with coming to the office in Koramangala.",
        "Koramangala office is not a problem for me.",
        "I can work from the Koramangala office.",
        "I can come to the office, no problem.",
        "Office in Koramangala is okay, I stay nearby.",
    ],
    "q4.office_ok": [
        "Yes, I have worked day shifts before.",
        "I have done day shifts in my last job.",
        "Yes, my previous role was a day shift.",
        "I have worked day shifts for two years.",
        "Yes, all my jobs were day shifts.",
        "I've done day shifts earlier, at my last company.",
        "Yes, day shift is what I did at Byju's.",
        "I worked day shifts at my previous company.",
        "Day shifts, yes, I have done that before.",
        "Yes, I have experience with day shifts.",
    ],
    "q5.durations": [
        "I left for better growth and salary.",
        "I moved because of better growth opportunities.",
        "I switched for a better package.",
        "I left my last company for career growth.",
        "Mostly I moved for growth and learning.",
        "I left because the company shut down its sales team.",
        "I moved for a better role and salary.",
        "The main reason I switched was growth.",
        "I left due to relocation of my family.",
        "I changed jobs for better pay and growth.",
        # Tune: ten more contexts for the measured q5.durations target.
        "I left because my manager left and the team changed.",
        "I moved because I wanted to work in edtech.",
        "I switched because the commute was too long.",
        "I left for a hike and a bigger role.",
        "The company was not paying incentives on time, so I left.",
        "I moved to learn inside sales properly.",
        "My contract ended, so I moved on.",
        "I switched for a team lead opportunity.",
        "I left because of night shifts.",
        "I wanted a stable company, so I moved.",
    ],
    "q5.reasons": [
        "I stayed 2 years at one company and 1 year at another.",
        "I was at my first company for three years and then two years at the next.",
        "Two years at Byju's and one and a half years at Vedantu.",
        "I worked 18 months at one company and 2 years at the other.",
        "I stayed 3 years at the first company and 1 year at the second.",
        "One year at a startup, then two years at an edtech company.",
        "I stayed about 2 years at each company.",
        "First company 4 years, second company 1 year.",
        "I was there for 2 years and then 3 years at my current one.",
        "Around one year each at two companies.",
    ],
    "q7.amount": [
        "Negotiable.",
        "I am open to negotiation.",
        "It is negotiable.",
        "I'm flexible on that.",
        "I am open to discussing it.",
        "It's negotiable, I'm flexible.",
        "I'm open to negotiate.",
        "Flexible, open to negotiation.",
        "I'm quite flexible about it.",
        "It is open for negotiation.",
    ],
    "q7.stance": [
        "My expected CTC is 6 lakhs.",
        "I am expecting 8 LPA.",
        "Around 30 percent hike on current.",
        "I'm expecting around 7 lakhs per annum.",
        "My expectation is 5.5 LPA.",
        "Expected is around 9 lakhs.",
        "I would expect 6.5 lakhs.",
        "I am looking for 10 LPA.",
        "My expected salary is 4 lakhs per annum.",
        "Expecting 7 LPA.",
    ],
    "q8.notice": [
        "Yes, I can start by then.",
        "Yes",
        "Yes, I can.",
        "Yes, that date works for me.",
        "Yes, I should be able to start by then.",
        "Yes, I can join by then.",
        "Yes, no problem with that date.",
        "Yes, I can manage that.",
        "Yes, definitely.",
        "Yes, I can start on that date.",
    ],
    "q9.area": [
        "Yes",
        "Yes, I live in Bangalore.",
        "Yes, I am in Bangalore.",
        "Yes, I stay in Bangalore.",
        "Yes, I'm currently living in Bangalore.",
        "Yes, I'm based in Bangalore.",
        "Yes, I live in Bengaluru.",
        "Yes, I'm in Bangalore right now.",
        "Yes, I live in Bangalore now.",
        "Yes, I currently stay in Bangalore.",
    ],
    "q9.relocation": [
        "No, I'm in Chennai.",
        "I'm not in Bangalore, I stay in Mysuru.",
        "No, I live in Hyderabad.",
        "No, I am currently in Pune.",
        "No, I'm in Kolkata right now.",
        "No, I stay in Delhi.",
        "No, I am based in Mumbai.",
        "No, I'm currently living in Coimbatore.",
        "No, I'm in Kochi.",
        "No, I live in Chennai with my parents.",
    ],
    "q10.products": [
        # Only a bare yes / no to the tech part leaves the products part
        # missing under the cautious evaluator; persona and position vary.
        "Yes", "Yes, I have.", "No.", "No, I haven't.", "Yes, I did.",
        "No, I have not.", "Yes", "No.", "Yes, I have.", "No, I haven't.",
    ],
    "q10.tech": [
        "I handled UPSC courses.",
        "I sold MBA programs for working professionals.",
        "I was selling K-12 tuition programs.",
        "I handled CAT preparation courses.",
        "I sold NEET and JEE coaching programs.",
        "I handled study abroad counselling programs.",
        "I was selling English speaking courses.",
        "I sold banking exam preparation courses.",
        "I handled MBA and PGDM admissions.",
        "I sold school tuition packages for parents.",
    ],
}

#: Earlier-question answers for three personas (full answers, no follow-up).
PERSONAS = {
    "p1": {"q1": "I have been in inside sales for three years, most recently as a counsellor at an edtech company.",
           "q2": "I usually exceeded my targets by about 20 percent."},
    "p2": {"q1": "I worked as an admissions counsellor for two years, calling parents and students.",
           "q2": "Target was 15 and I made 18 most months."},
    "p3": {"q1": "I'm a sales executive with four years of experience, last at a test-prep company.",
           "q2": "I was mostly on target, sometimes a little above."},
}

MARKER = "The candidate has answered part of the current question."
REASK_MARKER = "The candidate spoke over your last line, so they did not hear all of it."


def shape(slot_key: str) -> str:
    return "q" + slot_key.split(".")[0][1:]


def context_plan(slot_key: str, index: int) -> tuple[list[tuple[str, str]], list[tuple[str, str]], str]:
    """(questions, answers, persona) for context ``index`` of ``slot_key``."""
    target = shape(slot_key)
    persona = ("p1", "p2", "p3")[index % 3]
    earlier = ["q1"] if index % 2 == 0 or target in {"q1", "q2"} else ["q1", "q2"]
    earlier = [q for q in earlier if q != target]
    after = ORDER[ORDER.index(target) + 1] if target != "q10" else "q1"
    questions = [(q, PLAN[q]) for q in earlier] + [(target, PLAN[target]), ("next", PLAN[after])]
    answers = [(q, PERSONAS[persona].get(q, "Yes.")) for q in earlier] + [(target, BANK[slot_key][index])]
    return questions, answers, persona


def bank_selects(slot_key: str, answer: str) -> str | None:
    resolved = slots.resolve_question_spec(PLAN[shape(slot_key)])
    return slots.select_missing_slot(resolved, [answer], PLAN[shape(slot_key)])


# ── capture (real SDK venv, no network) ─────────────────────────────────

def capture(out: Path, slot_keys: list[str], contexts: int, *, speed: float = 20.0) -> dict:
    from unittest.mock import patch
    from tools import m036_phone_simulator as sim
    from tools import m036_simulator_scenarios as bank
    from tools import m036_simulator_session as session

    captured: list[dict] = []
    original = session.DeterministicProvider.__init__

    def init(self, *, seed, speaker_text, **kwargs):
        def speak(body):
            messages = body.get("messages") or []
            text = " ".join(str(m.get("content") or "") for m in messages if m.get("role") != "assistant")
            if MARKER in text or REASK_MARKER in text:
                captured.append(json.loads(json.dumps(body)))
            return speaker_text(body)
        original(self, seed=seed, speaker_text=speak, **kwargs)

    (out / "capture").mkdir(parents=True, exist_ok=True)
    summary = {"captured": 0, "missed": []}
    env = sim.profile_environment("on")
    env.update({"PHONE_FOLLOWUP_WORDING": "model"})
    for slot_key in slot_keys:
        for index in range(contexts):
            questions, answers, persona = context_plan(slot_key, index)
            scenario = bank.Scenario("followup-%s-%d" % (slot_key, index),
                                     tuple((k, t, False) for k, t in answers), questions=tuple(questions))
            captured.clear()
            with patch.dict(os.environ, env, clear=True), \
                    patch.object(session.DeterministicProvider, "__init__", init):
                asyncio.run(session.run_call(bank.fixture(scenario), variant="on", seed=17 + index,
                                             speed=speed, max_wall_sec=600.0))
            if not captured:
                summary["missed"].append([slot_key, index])
                continue
            body = captured[0]
            record = {"slot": slot_key, "index": index, "persona": persona,
                      "answer": BANK[slot_key][index], "plan_question": PLAN[shape(slot_key)],
                      "next_question": questions[-1][1], "body": body}
            (out / "capture" / ("%s-%02d.json" % (slot_key, index))).write_text(
                json.dumps(record, ensure_ascii=False), encoding="utf-8")
            summary["captured"] += 1
    return summary


# ── the cut re-ask (S4) ─────────────────────────────────────────────────

#: A non-answer said over the cut follow-up (the inherited re-ask path).
REASK_FRAGMENTS = ("sorry, go on", "hmm, yes", "sorry?", "one second", "yes, tell me")


def build_reask(out: Path, chosen: list[str], from_tag: str, contexts: int) -> dict:
    """Re-ask requests built from captured follow-up requests, as production
    sends them after a cut follow-up: the cut line (the first 60 % of the
    model's own sample-0 follow-up) and a non-answer are appended, and the
    newest instruction is the model re-ask instruction with the same facts.
    Recorded as an assembly, not a capture."""
    import agent as agent_mod
    generated = {}
    for line in (out / ("gen-%s.jsonl" % from_tag)).read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        if row["sample"] == 0 and row.get("text"):
            generated[(row["slot"], row["index"])] = row["text"]
    (out / "capture-reask").mkdir(exist_ok=True)
    made = 0
    for slot_key in chosen:
        for index in range(contexts):
            path = out / "capture" / ("%s-%02d.json" % (slot_key, index))
            text = generated.get((slot_key, index))
            if not path.exists() or not text:
                continue
            record = json.loads(path.read_text(encoding="utf-8"))
            body = record["body"]
            resolved = slots.resolve_question_spec(record["plan_question"])
            missing, covered = slots.followup_facts(resolved, slot_key, [record["answer"]])
            instruction = agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_REASK_INSTRUCTION.format(
                missing=missing, covered=agent_mod._phone_followup_join(covered))
            words = text.split()
            cut = " ".join(words[: max(2, int(len(words) * 0.6))])
            messages = list(body["messages"][:-1]) + [
                {"role": "assistant", "content": cut},
                {"role": "user", "content": REASK_FRAGMENTS[index % len(REASK_FRAGMENTS)]},
                {"role": "system", "content": instruction},
            ]
            record = dict(record, body=dict(body, messages=messages), kind="reask")
            (out / "capture-reask" / path.name).write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
            made += 1
    return {"reask_records": made}


# ── generate (DeepSeek; metered) ────────────────────────────────────────

def read_env_file(path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        values[name.strip()] = value.strip().strip('"').strip("'")
    return values


RIDER_START = " Say it like a real person on the phone"
#: Follow-up rider openings of earlier S13 versions -> the S09 per-turn form
#: they replaced, so a request captured under an earlier version is refreshed
#: with the CURRENT swap.
EARLIER_FOLLOWUP_OPENINGS = {
    "Open with a short, plain acknowledgement of what they talked about, never its number "
    "and never a verdict, then": "Open by reacting to the exact thing they said, never a verdict or Noted, then",
}


def refresh_instruction(record: dict) -> dict:
    """The captured request with its newest (follow-up) instruction rebuilt
    from the CURRENT production constant, exactly as the coordinator builds
    it (instruction + style rider), so a tuned instruction is measured on
    the same captured context."""
    import agent as agent_mod
    body = json.loads(json.dumps(record["body"]))
    if record.get("kind") == "reask":
        return body
    last = body["messages"][-1]
    content = str(last.get("content") or "")
    cut = content.find(RIDER_START)
    if not content.startswith(MARKER) or cut < 0:
        raise SystemExit("captured request has no follow-up instruction to refresh")
    resolved = slots.resolve_question_spec(record["plan_question"])
    missing, covered = slots.followup_facts(resolved, record["slot"], [record["answer"]])
    rider = content[cut:]
    for earlier, base in EARLIER_FOLLOWUP_OPENINGS.items():
        if rider.count(earlier) == 1:
            rider = rider.replace(earlier, base, 1)
    last["content"] = agent_mod._phone_followup_instruction(
        missing, covered, record["slot"],
    ) + agent_mod._phone_followup_rider(rider)
    return body


async def _generate(records: list[dict], *, env: dict[str, str], samples: int, max_requests: int,
                    ledger: Path, concurrency: int = 2) -> list[dict]:
    import httpx
    url = env.get("PHONE_LLM_BASE_URL", "").rstrip("/")
    url = url if url.endswith("/chat/completions") else url + "/chat/completions"
    key = env.get("PHONE_LLM_API_KEY") or env.get("DEEPSEEK_API_KEY") or ""
    if not key or "deepseek" not in url:
        raise SystemExit("generate: a DeepSeek endpoint and key are required in --env-file")
    spent = int(ledger.read_text()) if ledger.exists() else 0
    gate = asyncio.Semaphore(concurrency)
    lock = asyncio.Lock()
    results: list[dict] = []

    async def one(client, record, sample):
        nonlocal spent
        async with lock:
            if spent >= max_requests:
                return
            spent += 1
            ledger.write_text(str(spent))
        body = refresh_instruction(record)
        body["stream"] = False
        body.pop("stream_options", None)
        async with gate:
            text, error = None, None
            for attempt in range(2):
                try:
                    response = await client.post(url, json=body, headers={"Authorization": "Bearer " + key})
                    if response.status_code != 200:
                        error = "http_%d" % response.status_code
                        continue
                    text = response.json()["choices"][0]["message"].get("content") or ""
                    error = None
                    break
                except Exception as exc:  # noqa: BLE001 - never print provider detail
                    error = type(exc).__name__
                if attempt == 0:
                    async with lock:
                        if spent >= max_requests:
                            break
                        spent += 1
                        ledger.write_text(str(spent))
            results.append({"slot": record["slot"], "index": record["index"], "sample": sample,
                            "text": text, "error": error})

    async with httpx.AsyncClient(timeout=60.0) as client:
        await asyncio.gather(*(one(client, record, sample) for record in records for sample in range(samples)))
    return results


# ── classify ─────────────────────────────────────────────────────────────

JUDGEMENT_RE = re.compile(
    r"\b(?:great|impressive|excellent|amazing|awesome|perfect|solid|strong|good|nice|well done|"
    r"fantastic|wonderful|brilliant|that's a lot|not bad|decent|high|low|healthy|respectable|"
    r"commendable|outstanding|terrific)\b", re.I)


def _ack_guarded(text: str, record: dict) -> tuple[str, bool]:
    """The S09 acknowledgement guard as production gates it for a model
    follow-up generation (phone.py `_m036_warm_output`), on this one line."""
    import phone
    import phone_warm_facts as warm
    answer = record["answer"]
    objective = record["plan_question"]
    if not (warm.phone_warm_factual_replies_enabled() and warm.phone_warm_ack_guard_applies(answer)):
        return text, False
    users = [a for _k, a in context_plan(record["slot"], record["index"])[1]]
    guard = warm.PhoneWarmAckGuard(
        warm.phone_warm_ack_support(users, answer, objective, objective),
        objective=objective, candidate_texts=[*users, answer],
        neutral=warm.phone_warm_neutral_ack(None), last_answer=answer, asked=objective,
        followup=True,  # production: followup=model_followup (always True here)
        # production: the held part's asked-check (agent.py sets it per generation)
        followup_part=slots.followup_part_pattern(record["slot"]),
    )
    out = guard.feed(text) + guard.flush()
    return out, " ".join(out.split()) != " ".join(text.split())


_PRODUCTION_ENV: dict[str, str] = {}


def production_env() -> dict[str, str]:
    """The bundle's all-on arm with the default (model) wording: the flags
    production gates the follow-up's S09 guards and checks on."""
    if not _PRODUCTION_ENV:
        from tools import m036_phone_simulator as sim
        _PRODUCTION_ENV.update(sim.default_profiles()["on"])
        _PRODUCTION_ENV["PHONE_FOLLOWUP_WORDING"] = "model"
    return dict(_PRODUCTION_ENV)


def classify(record: dict, text: str) -> dict:
    """Production checks under the production flags, whatever the shell has
    (the S09 guard is gated on PHONE_WARM_FACTUAL_REPLIES)."""
    from unittest.mock import patch
    with patch.dict(os.environ, production_env()):
        return _classify(record, text)


def _classify(record: dict, text: str) -> dict:
    import agent as agent_mod
    import phone
    spoken, ack_changed = _ack_guarded(text or "", record)
    objective = record["plan_question"]
    hard = phone.phone_generated_reply_rejection_reason(
        spoken, objective, allow_closing=False, control_text=agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_CONTROL,
        max_question_acts=phone.phone_objective_guard_max_questions_for_phase("screening"),
        candidate_text=record["answer"], enforce_objective=True,
    )
    resolved = slots.resolve_question_spec(objective)
    nxt = slots.resolve_question_spec(record["next_question"])
    verdict = slots.followup_delivery(
        resolved, record["slot"], spoken, question_acts=phone.phone_generated_question_act_count(spoken),
        candidate_fragments=[record["answer"]], next_anchors=nxt[0].delivery_anchors if nxt else ())
    figures_said = {m.group(0).lower() for m in slots._FIGURE_RE.finditer(record["answer"])}
    figures = [m.group(0).lower() for m in slots._FIGURE_RE.finditer(spoken)]
    clause = slots.followup_question_text(spoken) or ""
    acks = " ".join(s for s in re.split(r"(?<=[.!?])\s+", spoken) if not s.strip().endswith("?"))
    labels = [slots.part_label(resolved, k) for k in slots.PART_LABEL if slots.part_label(resolved, k)]
    words = lambda s: re.findall(r"[a-z']+", s.lower())  # noqa: E731
    parroted = any(
        any(" ".join(words(label)[i:i + 6]) in " ".join(words(spoken)) for i in range(max(0, len(words(label)) - 5)))
        for label in labels
    )
    return {
        "spoken": spoken, "ack_changed": ack_changed, "hard_veto": hard if hard in {
            "empty", "premature_closing", "question_mark_count", "compensation_drift", "instruction_echo"} else None,
        "soft_reason": hard, "verdict": verdict, "question": clause,
        "restated_figure": any(f in figures_said for f in figures),
        "guessed_figure": any(f not in figures_said for f in figures),
        "judgement": bool(JUDGEMENT_RE.search(acks)), "parroted_label": parroted,
        "acts": phone.phone_generated_question_act_count(spoken),
        "question_words": len(words(clause)),
    }


# ── report ───────────────────────────────────────────────────────────────

def wilson_low(k: int, n: int, z: float = 1.96) -> float:
    if n == 0:
        return 0.0
    p = k / n
    centre = p + z * z / (2 * n)
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return (centre - margin) / (1 + z * z / n)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["capture", "reask", "generate", "classify", "sheet", "report"])
    parser.add_argument("--capdir", default="capture")
    parser.add_argument("--from-tag", default="full")
    parser.add_argument("--out", required=True)
    parser.add_argument("--slots", default="all")
    parser.add_argument("--contexts", type=int, default=10)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--env-file")
    parser.add_argument("--max-requests", type=int, default=0)
    parser.add_argument("--tag", default="run")
    args = parser.parse_args(argv)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    chosen = list(BANK) if args.slots == "all" else args.slots.split(",")
    if args.command == "capture":
        print(json.dumps(capture(out, chosen, args.contexts)))
        return 0
    if args.command == "reask":
        print(json.dumps(build_reask(out, chosen, args.from_tag, args.contexts)))
        return 0
    if args.command == "generate":
        records = []
        for slot_key in chosen:
            for path in sorted((out / args.capdir).glob(slot_key + "-*.json")):
                record = json.loads(path.read_text(encoding="utf-8"))
                if record["index"] < args.contexts:
                    records.append(record)
        env = read_env_file(args.env_file)
        results = asyncio.run(_generate(records, env=env, samples=args.samples,
                                        max_requests=args.max_requests, ledger=out / "requests.count"))
        path = out / ("gen-%s.jsonl" % args.tag)
        with path.open("a", encoding="utf-8") as handle:
            for row in results:
                handle.write(json.dumps(row, ensure_ascii=False) + "\n")
        print(json.dumps({"generated": len(results), "errors": sum(1 for r in results if r["error"]),
                          "requests_total": int((out / "requests.count").read_text())}))
        return 0
    if args.command in {"classify", "sheet", "report"}:
        rows = [json.loads(line) for line in (out / ("gen-%s.jsonl" % args.tag)).read_text(encoding="utf-8").splitlines()
                if line.strip()]
        rows = [r for r in rows if r["slot"] in chosen]
        rows.sort(key=lambda r: (r["slot"], r["index"], r["sample"]))
        records = {}
        for r in rows:
            key = (r["slot"], r["index"])
            if key not in records:
                records[key] = json.loads((out / args.capdir / ("%s-%02d.json" % key)).read_text(encoding="utf-8"))
        if args.command == "classify":
            with (out / ("cls-%s.jsonl" % args.tag)).open("w", encoding="utf-8") as handle:
                for r in rows:
                    row = dict(r, **classify(records[(r["slot"], r["index"])], r["text"] or ""))
                    handle.write(json.dumps(row, ensure_ascii=False) + "\n")
            print(json.dumps({"classified": len(rows)}))
            return 0
        if args.command == "sheet":
            lines = []
            for r in rows:
                rec = records[(r["slot"], r["index"])]
                lines.append("%s|%d|%d|ANS: %s|LINE: %s" % (r["slot"], r["index"], r["sample"], rec["answer"],
                                                            " ".join((r["text"] or "").split())))
            (out / ("sheet-%s.txt" % args.tag)).write_text("\n".join(lines) + "\n", encoding="utf-8")
            print(json.dumps({"rows": len(lines)}))
            return 0
        return report(out, args.tag, chosen)
    return 2


#: Hand-label vocabulary (blind: the labeller never sees the runtime verdict).
#: ok = asks the missing part and only that part, no figure, no judgement.
LABELS = ("ok", "other_part", "two_questions", "covered_again", "next_topic", "no_question",
          "restated_figure", "guessed_figure", "judgement", "unclear")


def report(out: Path, tag: str, chosen: list[str]) -> int:
    classified = [json.loads(line) for line in (out / ("cls-%s.jsonl" % tag)).read_text(encoding="utf-8").splitlines()
                  if line.strip()]
    labels_path = out / ("labels-%s.json" % tag)
    labels = json.loads(labels_path.read_text(encoding="utf-8")) if labels_path.exists() else {}
    per = collections.defaultdict(list)
    for row in classified:
        if row["slot"] in chosen:
            per[row["slot"]].append(row)
    table = {}
    pooled_k = pooled_n = 0
    for slot_key, rows in sorted(per.items()):
        n = len(rows)
        lab = [labels.get("%s|%d|%d" % (r["slot"], r["index"], r["sample"])) for r in rows]
        clean = sum(1 for r, l in zip(rows, lab) if l == "ok" and not r["hard_veto"])
        # The runtime check judges ASKING (the part, only the part, no guessed
        # figure); an acknowledgement's judgement or restated figure is a
        # wording defect it does not read.
        asked = ("ok", "judgement", "restated_figure")
        delivered_ok = sum(1 for r, l in zip(rows, lab) if r["verdict"] == "delivered" and l in asked)
        false_accept = sum(1 for r, l in zip(rows, lab) if r["verdict"] == "delivered" and l not in (None, *asked))
        false_reject = sum(1 for r, l in zip(rows, lab) if r["verdict"] != "delivered" and l in asked)
        questions = [" ".join((r["question"] or "").lower().split()) for r in rows]
        fixed = slots.followup_ask(slots.resolve_question_spec(PLAN[shape(slot_key)]), slot_key)
        pooled_k += clean
        pooled_n += n
        table[slot_key] = {
            "n": n, "labelled": sum(1 for l in lab if l), "clean": clean, "clean_share": round(clean / n, 3) if n else 0,
            "wilson_low": round(wilson_low(clean, n), 3),
            "label_counts": dict(collections.Counter(l or "unlabelled" for l in lab)),
            "hard_veto": dict(collections.Counter(r["hard_veto"] for r in rows if r["hard_veto"])),
            "ack_changed": sum(1 for r in rows if r["ack_changed"]),
            "flags": {name: sum(1 for r in rows if r[name]) for name in (
                "restated_figure", "guessed_figure", "judgement", "parroted_label")},
            "runtime_verdicts": dict(collections.Counter(r["verdict"] for r in rows)),
            "runtime_vs_labels": {"delivered_and_ok": delivered_ok, "false_accept": false_accept,
                                  "false_reject": false_reject},
            "variety": {"distinct_questions": len(set(questions)),
                        "top1_share": round(collections.Counter(questions).most_common(1)[0][1] / n, 3) if n else 0,
                        "equals_fixed_sentence": sum(1 for q in questions if fixed and q == fixed[1].lower()),
                        "mean_question_words": round(sum(r["question_words"] for r in rows) / n, 1) if n else 0},
            "examples": [r["spoken"] for r, l in zip(rows, lab) if l == "ok"][:3],
        }
    result = {"tag": tag, "slots": table, "pooled": {"clean": pooled_k, "n": pooled_n,
              "share": round(pooled_k / pooled_n, 3) if pooled_n else 0,
              "wilson_low": round(wilson_low(pooled_k, pooled_n), 3)}}
    (out / ("report-%s.json" % tag)).write_text(json.dumps(result, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(result["pooled"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
