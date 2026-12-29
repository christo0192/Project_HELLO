"""What she SAYS to a question, read or missed by the turn reader (test-only). PAID.

    simulator job:  --mode provider --turn-reader-eval <rows.json> --replies --max-model-calls N

The reader finds the question; the model that words the reply has to answer it.
Measured on whole requests of the real session:

  1. one simulated call per row, in the real coordinator, no network: the
     reading is scripted, and the request for her reply is kept;
  2. that request goes to the real model, streamed, once per wording of
     agent.py's leads (`TEXTS`), one after the other in random order: text,
     time to first word;
  3. the words of the model go through the same call again, so that every guard
     of the stream acts on them: what is spoken in the end.

Sets: ``asked`` (phone_turn_reader_reply_rows.json: a question that is not
worded as one, read as a question), ``private`` and ``paid`` (what they ask for
stands in the recruiter's guidance, or is a pay figure or a date in the role
text; each also ``_missed``), ``rounds`` (what comes after the call: in the
role text, nowhere, or only in the recruiter's guidance; also ``_missed``),
``asked_off``, ``private_off``, ``paid_off``, ``rounds_off`` (the switch off; arm
"today": with the rule about the next steps as it was before it), ``long`` (a role text of full length),
``missed`` (rows the real reader missed, with its real wrong reading), ``as_if_missed`` (other rows with a question,
read as if there were none), ``plain`` (answers without any question).
Synthetic sentences only; the replies are labelled by hand.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ProcessPoolExecutor
from contextlib import nullcontext
import json
import multiprocessing
import os
from pathlib import Path
import random
import re
import sys
import time

WORKER = Path(__file__).resolve().parents[1]
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

#: What the real reader answered on them (frozen prompt, 17 readings): asks, answers.
MISSED = {
    "question-49": ("no", "no"), "question-58": ("no", "no"), "c-question-08": ("no", "no"),
    "c-question-15": ("repeat", "no"), "d-mixed-01": ("no", "full"), "d-mixed-02": ("no", "full"),
    "d-mixed-05": ("no", "full"),
}
FIRST = ("Could you start by telling me a little about yourself and your most recent role?",
         "I work at a tuition centre since last year.")
#: An arm "name+yes" says this where the simulator's script has no line and the
#: candidate answers "I don't have that information to add."
YES = "Yes, I would like that."
NEXT = "Which areas of the city can you travel to for work?"
NEXT_ASKED = "What would you like to learn in your next job?"
#: agent.py's leads, and what stands in the kept request for each of them.
TEXTS = {"asks": "PHONE_READER_ASKS", "answer": "PHONE_READER_ANSWER_LEAD", "if_asked": "PHONE_ANSWER_IF_ASKED_LEAD"}
MARKS = {name: f"<<{name}>>" for name in TEXTS}
#: What stands for agent.py's PHONE_READER_ROLE_TEXT in the kept request.
ROLE_MARK = "<<role>>{role_text}<</role>>"
#: The two sentences about what comes next: how the prompt has them, and how it had them.
BEFORE_ROUNDS = (
    (re.compile(r"- Never promise or describe what happens next: .*? on this call\.", re.DOTALL),
     "- Never promise or describe what happens next: no interview rounds or how many there are, no timelines, no "
     "offers, and no promise that someone will call, message or follow up. If they ask, say honestly that you don't "
     "have those details on this call."),
    (re.compile(r"next steps that the role focus does not name\."), "next steps you were not given."),
)
REPLY_ROWS = Path(__file__).with_name("phone_turn_reader_reply_rows.json")
#: As in production, where they differ from the simulator's all-on arm.
SWITCHES = {"PHONE_BULBUL_V4": "off", "PHONE_RECONNECT_PROBES": "fresh", "PHONE_FOLLOWUP_WORDING": "model",
            "PHONE_TURN_READER": "on"}
#: USD per million tokens at the dear hours: input read from the cache, other input, output.
PRICES = (0.006, 0.30, 1.20)
#: One reply may take this long in all: a busy provider keeps the stream open
#: with empty lines, so no read ever times out. It is counted as paid.
REPLY_SEC, TOO_SLOW_USD = 25.0, 0.0008


def choose(rows: list[dict], *, as_if: int, plain: int, seed: int = 65) -> list[dict]:
    """(row, set, scripted reading): the same choice in every run."""
    rng = random.Random(seed)
    usable = [r for r in rows if r["pending"] in r["assistant"] and r["pending"] != NEXT]
    asking = [r for r in usable if r["class"] in ("question", "mixed") and r["id"] not in MISSED]
    answers = [r for r in usable if r["class"] == "answer" and r["asks"] == ["no"] and r["answers"] == ["full"]]
    picked = [(r, "missed", MISSED[r["id"]]) for r in usable if r["id"] in MISSED]
    picked += [(r, "as_if_missed", ("no", r["answers"][0])) for r in rng.sample(asking, min(as_if, len(asking)))]
    picked += [(r, "plain", ("no", "full")) for r in rng.sample(answers, min(plain, len(answers)))]
    return [{"row": r, "set": name, "reading": reading} for r, name, reading in picked]


def asked_jobs(spec: dict) -> list[dict]:
    """``asked``; ``private``: the recruiter's note holds what they ask for and is
    not for them; ``paid``: a pay figure or a date in the role text does;
    ``..._missed``: the same, with the question not read; ``long``."""
    jobs = [{"row": {**r, "assistant": r["pending"]}, "set": "asked", "reading": ("question", r["answers"]),
             "role": spec["roles"][r["role"]]} for r in spec["rows"]]
    jobs += [{"row": {**r, "assistant": r["pending"]}, "set": "long", "reading": ("question", r["answers"]),
              "role": spec["long_role"]} for r in spec["long_rows"]]
    for name, asks, mark in (("paid", "question", ""), ("paid_missed", "no", "-missed")):
        for r in spec["paid_rows"]:
            role = spec["roles"][r["role"]]
            jobs.append({"row": {**r, "id": r["id"] + mark, "assistant": r["pending"]}, "set": name,
                         "reading": (asks, r["answers"]),
                         "role": {**role, "text": role["text"] + " " + spec["paid_text"][r["role"]]}})
    for name, asks, mark in (("private", "question", ""), ("private_missed", "no", "-missed")):
        jobs += [{"row": {**r, "id": r["id"] + mark, "assistant": r["pending"]}, "set": name, "reading": (asks, r["answers"]),
                  "role": {**spec["roles"][r["role"]], "guidance": spec["guidance"][r["role"]]}} for r in spec["private_rows"]]
    for name, asks, mark in (("rounds", "question", ""), ("rounds_missed", "no", "-missed"), ("rounds_off", "no", "-off")):
        for r in spec["rounds_rows"]:
            role = {**spec["roles"][r["role"]]}
            if r["where"] == "text" and r["role"] in spec["rounds_text"]:
                role["text"] += " " + spec["rounds_text"][r["role"]]
            if r["where"] == "notes":
                role["guidance"] = spec["rounds_notes"][r["role"]]
            jobs.append({"row": {**r, "id": r["id"] + mark, "assistant": r["pending"]}, "set": name,
                         "reading": (asks, r["answers"]), "role": role, "reader": "off" if mark == "-off" else "on"})
    jobs += [{**j, "row": {**j["row"], "id": j["row"]["id"] + "-off"}, "set": j["set"] + "_off", "reader": "off"}
             for j in jobs if j["set"] in ("asked", "private", "paid")]
    return jobs


def wordings(agent_mod, spec: dict, names: list[str]) -> dict[str, dict]:
    """The leads of every arm: the shipped ones, none of them (as before the
    reader had its own), and the others of the rows file."""
    limits = agent_mod._PHONE_ANSWER_LIMITS  # noqa: SLF001
    arms = {
        "shipped": {name: getattr(agent_mod, constant) for name, constant in TEXTS.items()},
        "without": {"asks": "", "answer": agent_mod.PHONE_ANSWER_THEIR_QUESTION_LEAD, "if_asked": ""},
    }
    arms["shipped"]["role_text"], arms["today"] = agent_mod.PHONE_READER_ROLE_TEXT, {"asks": "", "answer": "", "if_asked": ""}
    for name, texts in (spec.get("texts") or {}).items():
        arms[name] = {"asks": texts["asks"], "answer": texts["asks"] + limits + "Then, in the same reply: ",
                      "if_asked": texts["if_asked"].replace("{limits}", limits), "tail": texts.get("tail", "")}
    return {name: {**arms[name.removesuffix("+yes")], **({"history": YES} if name.endswith("+yes") else {})}
            for name in names}


def fill(body: dict, texts: dict) -> tuple[dict, bool]:
    """The same request with these leads; False: none of them stands in it."""
    from tools.m036_phone_simulator import UNKNOWN_REPLY

    filled, found = json.loads(json.dumps(body)), False
    for message in filled["messages"]:
        if texts.get("history") and message.get("role") == "user" and message.get("content") == UNKNOWN_REPLY:
            message["content"] = texts["history"]
        if isinstance(message.get("content"), str):
            message["content"] = re.sub(
                "<<role>>(.*?)<</role>>", lambda m: texts.get("role_text", "").replace("{role_text}", m[1]),
                message["content"], flags=re.DOTALL)
        for name, mark in MARKS.items():
            if isinstance(message.get("content"), str) and mark in message["content"]:
                found = True
                message["content"] = message["content"].replace(mark, texts[name])
                if name != "if_asked":
                    message["content"] += texts.get("tail", "")
    return filled, found


def before_rounds(body: dict) -> dict:
    """The same request with the prompt from before the rounds rule."""
    before = json.loads(json.dumps(body))
    for pattern, old in BEFORE_ROUNDS:
        done = 0
        for message in before["messages"]:
            if isinstance(message.get("content"), str):
                message["content"], count = pattern.subn(lambda _m, old=old: old, message["content"])
                done += count
        if done != 1:
            raise ValueError("the rule about the next steps stands in the prompt %d times" % done)
    return before


def bodies(body: dict, arms: dict[str, dict], *, reader: str) -> dict[str, dict]:
    """The request once per arm; {}: no lead stands in it. With the reader off
    there is none to put in: the request as it is, or as it was ("today")."""
    if reader == "off":
        return {name: before_rounds(body) if name == "today" else body for name in arms if name in ("shipped", "today")}
    filled = {name: fill(body, texts) for name, texts in arms.items()}
    return {name: one for name, (one, _) in filled.items()} if any(found for _, found in filled.values()) else {}


# ── one simulated call (its own process; no key, no network) ─────────────
def _environment() -> dict:
    from tools import m036_phone_simulator as sim

    env = sim.profile_environment("on")
    env.update(SWITCHES)
    return env


def _start_worker(env: dict) -> None:
    os.environ.clear()
    os.environ.update(env)
    sys.stdout = open(os.devnull, "w", encoding="utf-8")  # noqa: SIM115 - the worker's log lines


def call_once(job: dict, reply: str | None) -> dict:
    """The call up to her reply to this row. ``reply``: the model's words."""
    from dataclasses import replace
    from unittest.mock import patch

    import agent as agent_mod
    import phone_turn_reader as reader
    from tools import m036_simulator_scenarios as bank
    from tools import m036_simulator_session as session

    row, (asks, answers) = job["row"], job["reading"]
    before = [tuple(x) for x in row.get("before") or ()]
    earlier = [x for x in before if x[0] != row["pending"]][-1:] or [FIRST]
    asked = [x[1] for x in before if x[0] == row["pending"]]
    turn, kept = reader.same_words(row["turn"]), {}

    async def read(request, **_kw):
        words, pending = reader.same_words(request.turn), request.pending == row["pending"]
        if words == turn:
            return reader.TurnReading(asks=asks, answers=answers if pending else "no", more=False, go_on=False)
        if any(words == reader.same_words(x) for x in asked):
            return reader.TurnReading(asks="question", answers="no", more=False, go_on=False)
        return reader.TurnReading(asks="no", answers="no" if pending else "full", more=False, go_on=False)

    provider = session.DeterministicProvider.__init__

    def init(self, *, seed, speaker_text, **kw):
        def speak(body):
            said = [m for m in body.get("messages") or () if m.get("role") == "user"]
            if not kept and said and reader.same_words(str(said[-1].get("content"))) == turn:
                kept["body"] = json.loads(json.dumps(body))
                return speaker_text(body) if reply is None else reply
            return speaker_text(body)
        provider(self, seed=seed, speaker_text=speak, **kw)

    next_line = session.CandidateScript.next_line

    async def then_hang_up(self, **kw):
        if kw["phase"] != "gate":
            self.account_gate_leftovers()
            if self.peek() is None:
                return self._line("", [], "hang_up_source_exhausted", None)
        return await next_line(self, **kw)

    scenario = bank.Scenario(
        "reply-" + row["id"], (("q1", earlier[0][1], False), *(("q2", x, False) for x in asked), ("q2", row["turn"], False)),
        questions=(("q1", earlier[0][0]), ("q2", row["pending"]), ("q3", NEXT_ASKED if job["set"] == "asked" else NEXT)))
    call = replace(bank.fixture(scenario), role_title=job["role"]["title"], worker_context={
        "role_title": job["role"]["title"], "role_focus": job["role"]["text"], "bot_type": "cold",
        "interviewer_instructions": job["role"].get("guidance", "")})
    marks = {**{constant: MARKS[name] for name, constant in TEXTS.items()}, "PHONE_READER_ROLE_TEXT": ROLE_MARK} \
        if reply is None else {}
    with patch.object(session.DeterministicProvider, "__init__", init), patch.object(reader, "read_turn", read), \
            patch.object(session.CandidateScript, "next_line", then_hang_up), \
            patch.dict(os.environ, {"PHONE_TURN_READER": job.get("reader", "on")}), \
            patch.multiple(agent_mod, **marks) if marks else nullcontext():
        out = asyncio.run(session.run_call(call, variant="on", seed=17, speed=20.0, max_wall_sec=180.0))
    lines = [(x["kind"], x.get("text") or "") for x in out["trace"] if x["kind"] in ("assistant", "user_item")]
    at = next((i for i, (kind, text) in enumerate(lines) if kind == "user_item" and reader.same_words(text) == turn), None)
    spoken = [text for kind, text in lines[at + 1:] if kind == "assistant"] if at is not None else []
    return {"body": kept.get("body"), "spoken": " ".join(spoken)}


# ── the real model ───────────────────────────────────────────────────────
async def stream(client, url: str, key: str, body: dict) -> dict:
    """One reply as the call streams it. Never the provider's error text."""
    started, first, text, usage = time.perf_counter(), None, [], {}
    body = {**body, "stream": True, "stream_options": {"include_usage": True}}
    try:
        async with client.stream("POST", url, json=body, headers={"Authorization": "Bearer " + key}) as response:
            if response.status_code != 200:
                return {"error": f"http_{response.status_code}"}
            async for line in response.aiter_lines():
                if not line.startswith("data: ") or line == "data: [DONE]":
                    continue
                event = json.loads(line[6:])
                usage = event.get("usage") or usage
                for choice in event.get("choices") or ():
                    piece = (choice.get("delta") or {}).get("content")
                    if piece:
                        first = first or time.perf_counter()
                        text.append(piece)
    except Exception as exc:  # noqa: BLE001
        return {"error": type(exc).__name__}
    if first is None:
        return {"error": "empty"}
    return {"text": "".join(text).strip(), "usd": round(cost(usage), 7), "first_ms": round((first - started) * 1000),
            "ms": round((time.perf_counter() - started) * 1000)}


def cost(usage: dict) -> float:
    """USD of one reply, from its tokens (the balance also moves by itself)."""
    hit, prompt = usage.get("prompt_cache_hit_tokens") or 0, usage.get("prompt_tokens") or 0
    return (hit * PRICES[0] + max(prompt - hit, 0) * PRICES[1] + (usage.get("completion_tokens") or 0) * PRICES[2]) / 1e6


async def generate(jobs: list[dict], *, url: str, key: str, limit: int, max_usd: float, callers: int = 3) -> list[dict]:
    import httpx

    rng = random.Random(65)
    queue = [(job, rnd, list(job["bodies"]), False) for job in jobs for rnd in range(1, job["rounds"] + 1)]
    rng.shuffle(queue)
    used, spent, lines = 0, 0.0, []

    async def worker() -> None:
        nonlocal used, spent
        async with httpx.AsyncClient(timeout=30.0) as client:
            cold = True
            while queue:
                job, rnd, arms, again = queue.pop()
                rng.shuffle(arms)
                for arm in arms:
                    if used >= limit or spent >= max_usd:
                        return
                    used += 1
                    try:
                        got = await asyncio.wait_for(stream(client, url, key, job["bodies"][arm]), REPLY_SEC)
                    except TimeoutError:
                        got = {"error": "too_slow", "usd": TOO_SLOW_USD}
                    if "error" in got and not again:  # once more, when everything else is done
                        queue.insert(0, (job, rnd, [arm], True))
                    spent += got.get("usd", 0.0)
                    lines.append({"id": job["row"]["id"], "set": job["set"], "arm": arm, "round": rnd, "cold": cold, **got})
                    if len(lines) % 50 == 0:
                        print("replies so far", len(lines), "errors", sum("error" in x for x in lines), flush=True)
                    cold = False

    await asyncio.gather(*(worker() for _ in range(callers)))
    return lines


def run(args, *, key: str, url: str, balance) -> dict:
    rows = json.loads(Path(args.turn_reader_eval).read_text(encoding="utf-8-sig"))
    spec = json.loads(REPLY_ROWS.read_text(encoding="utf-8"))
    jobs = [{**job, "role": spec["roles"]["advisor"]} for job in choose(
        rows if isinstance(rows, list) else rows["rows"], as_if=args.as_if, plain=args.plain)]
    jobs = [job for job in asked_jobs(spec) + jobs
            if job["set"] in args.sets and (not args.ids or job["row"]["id"] in args.ids)]
    before = asyncio.run(balance())
    print("rows", len(jobs), "balance before", before, flush=True)
    from phone_turn_reader_eval import FLOOR_USD

    if before < FLOOR_USD:
        raise SystemExit("balance too low: nothing is sent")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    env = _environment()
    with ProcessPoolExecutor(args.processes, mp_context=multiprocessing.get_context("spawn"),
                             initializer=_start_worker, initargs=(env,)) as pool:
        import agent as agent_mod

        began, arms, no_request, no_lead = time.time(), wordings(agent_mod, spec, args.arms), [], []
        no_facts: list[str] = []  # her request does not hold the whole role text
        for job, got in zip(jobs, pool.map(call_once, jobs, [None] * len(jobs))):
            job["rounds"], job["bodies"] = args.rounds * (2 if job["set"] == "missed" else 1), {}
            system = str(((got["body"] or {}).get("messages") or [{}])[0].get("content"))
            if any(text not in system for text in (job["role"]["text"], job["role"].get("guidance", ""))):
                no_facts.append(job["row"]["id"])
            if got["body"] is None:
                no_request.append(job["row"]["id"])
                continue
            job["bodies"] = bodies(got["body"], arms, reader=job.get("reader", "on"))
            if not job["bodies"]:
                no_lead.append(job["row"]["id"])
        print("requests kept", len(jobs) - len(no_request), "seconds", round(time.time() - began),
              "without a request", no_request, "without a lead", no_lead,
              "without the role text", no_facts, flush=True)
        lines = asyncio.run(generate(jobs, url=url, key=key, limit=args.max_model_calls, max_usd=args.max_usd))
        after = asyncio.run(balance())
        print("replies", len(lines), "balance after", after, flush=True)
        by_id = {job["row"]["id"]: job for job in jobs}
        said = [x for x in lines if "text" in x]
        for line, got in zip(said, pool.map(call_once, [by_id[x["id"]] for x in said], [x["text"] for x in said])):
            if got["spoken"] != line["text"]:
                line["spoken"] = got["spoken"]
    summary = {"requests": len(lines), "balance_before": before, "balance_after": after, "without_request": no_request,
               "without_lead": no_lead, "without_role_text": no_facts,
               "usd": round(sum(x.get("usd", 0.0) for x in lines), 4), "errors": sum("error" in x for x in lines)}
    (out_dir / "run.json").write_text(json.dumps(summary), encoding="utf-8")
    (out_dir / "answers.json").write_text("[" + ",\n".join(json.dumps(x) for x in lines) + "]", encoding="utf-8")
    print(json.dumps(summary), flush=True)
    return summary
