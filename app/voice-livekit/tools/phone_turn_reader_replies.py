"""What she SAYS when the turn reader missed a question (test-only). PAID.

    simulator job:  --mode provider --turn-reader-eval <rows.json> --replies --max-model-calls N

With the reader on, her instruction starts with a condition (`PHONE_ANSWER_IF_
ASKED_LEAD`): if their last words also ask something, answer it first. This
measures it on whole requests of the real session:

  1. one simulated call per row, in the real coordinator, no network: the
     reading is scripted, and the request for her reply is kept;
  2. that request goes to the real model, streamed, with the condition and
     without it, one after the other in random order: text, time to first word;
  3. the words of the model go through the same call again, so that every guard
     of the stream acts on them: what is spoken in the end.

Sets: ``missed`` (rows the real reader missed, with its real wrong reading),
``as_if_missed`` (other rows with a question, read as if there were none),
``plain`` (answers without any question). Synthetic sentences only; the replies
are labelled by hand.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ProcessPoolExecutor
import json
import multiprocessing
import os
from pathlib import Path
import random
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
NEXT = "Which areas of the city can you travel to for work?"
#: As in production, where they differ from the simulator's all-on arm.
SWITCHES = {"PHONE_BULBUL_V4": "off", "PHONE_RECONNECT_PROBES": "fresh", "PHONE_FOLLOWUP_WORDING": "model",
            "PHONE_TURN_READER": "on"}
ARMS = ("with", "without")
MAX_SPEND_USD = 0.4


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


def split_net(body: dict, lead: str) -> tuple[dict, bool]:
    """The same request without the condition; False = it had none."""
    plain = json.loads(json.dumps(body))
    last = plain["messages"][-1]
    had = isinstance(last.get("content"), str) and last["content"].count(lead) == 1
    if had:
        last["content"] = last["content"].replace(lead, "")
    return plain, had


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
    from unittest.mock import patch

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
        questions=(("q1", earlier[0][0]), ("q2", row["pending"]), ("q3", NEXT)))
    with patch.object(session.DeterministicProvider, "__init__", init), patch.object(reader, "read_turn", read), \
            patch.object(session.CandidateScript, "next_line", then_hang_up):
        out = asyncio.run(session.run_call(bank.fixture(scenario), variant="on", seed=17, speed=20.0, max_wall_sec=180.0))
    lines = [(x["kind"], x.get("text") or "") for x in out["trace"] if x["kind"] in ("assistant", "user_item")]
    at = next((i for i, (kind, text) in enumerate(lines) if kind == "user_item" and reader.same_words(text) == turn), None)
    spoken = [text for kind, text in lines[at + 1:] if kind == "assistant"] if at is not None else []
    return {"body": kept.get("body"), "spoken": " ".join(spoken)}


# ── the real model ───────────────────────────────────────────────────────
async def stream(client, url: str, key: str, body: dict) -> dict:
    """One reply as the call streams it. Never the provider's error text."""
    started, first, text = time.perf_counter(), None, []
    try:
        async with client.stream("POST", url, json=body, headers={"Authorization": "Bearer " + key}) as response:
            if response.status_code != 200:
                return {"error": f"http_{response.status_code}"}
            async for line in response.aiter_lines():
                if not line.startswith("data: ") or line == "data: [DONE]":
                    continue
                for choice in json.loads(line[6:]).get("choices") or ():
                    piece = (choice.get("delta") or {}).get("content")
                    if piece:
                        first = first or time.perf_counter()
                        text.append(piece)
    except Exception as exc:  # noqa: BLE001
        return {"error": type(exc).__name__}
    if first is None:
        return {"error": "empty"}
    return {"text": "".join(text).strip(), "first_ms": round((first - started) * 1000),
            "ms": round((time.perf_counter() - started) * 1000)}


async def generate(jobs: list[dict], *, url: str, key: str, limit: int, callers: int = 3) -> list[dict]:
    import httpx

    rng = random.Random(65)
    queue = [(job, rnd) for job in jobs for rnd in range(1, job["rounds"] + 1)]
    rng.shuffle(queue)
    used, lines = 0, []

    async def worker() -> None:
        nonlocal used
        async with httpx.AsyncClient(timeout=30.0) as client:
            cold = True
            while queue:
                job, rnd = queue.pop()
                arms = [arm for arm in ARMS if arm in job["bodies"]]
                rng.shuffle(arms)
                for arm in arms:
                    if used >= limit:
                        return
                    used += 1
                    got = await stream(client, url, key, job["bodies"][arm])
                    lines.append({"id": job["row"]["id"], "set": job["set"], "arm": arm, "round": rnd, "cold": cold, **got})
                    cold = False

    await asyncio.gather(*(worker() for _ in range(callers)))
    return lines


def run(args, *, key: str, url: str, balance) -> dict:
    rows = json.loads(Path(args.turn_reader_eval).read_text(encoding="utf-8-sig"))
    jobs = choose(rows if isinstance(rows, list) else rows["rows"], as_if=args.as_if, plain=args.plain)
    rounds = {"missed": args.rounds * 2, "as_if_missed": 1, "plain": args.rounds}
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

        began, lead, no_request, no_lead = time.time(), agent_mod.PHONE_ANSWER_IF_ASKED_LEAD, [], []
        for job, got in zip(jobs, pool.map(call_once, jobs, [None] * len(jobs))):
            job["rounds"], job["bodies"] = rounds[job["set"]], {}
            if got["body"] is None:
                no_request.append(job["row"]["id"])
                continue
            without, had = split_net(got["body"], lead)
            job["bodies"] = {"with": got["body"], "without": without} if had else {"with": got["body"]}
            if not had:
                no_lead.append(job["row"]["id"])
        print("requests kept", len(jobs) - len(no_request), "seconds", round(time.time() - began),
              "without a request", no_request, "without the condition", no_lead, flush=True)
        lines = asyncio.run(generate(jobs, url=url, key=key, limit=args.max_model_calls))
        after = asyncio.run(balance())
        print("replies", len(lines), "balance after", after, flush=True)
        if before - after > MAX_SPEND_USD:
            print("spending limit passed", flush=True)
        by_id = {job["row"]["id"]: job for job in jobs}
        shipped = [x for x in lines if x["arm"] == "with" and "text" in x]
        for line, got in zip(shipped, pool.map(call_once, [by_id[x["id"]] for x in shipped], [x["text"] for x in shipped])):
            line["spoken"] = got["spoken"]
    summary = {"requests": len(lines), "balance_before": before, "balance_after": after, "without_request": no_request,
               "without_condition": no_lead, "errors": sum("error" in x for x in lines)}
    (out_dir / "run.json").write_text(json.dumps(summary), encoding="utf-8")
    (out_dir / "answers.json").write_text("[" + ",\n".join(json.dumps(x) for x in lines) + "]", encoding="utf-8")
    print(json.dumps(summary), flush=True)
    return summary
