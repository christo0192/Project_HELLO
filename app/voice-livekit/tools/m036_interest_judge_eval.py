"""The interest-phase judge on real-style phrasings (A12). PAID: the orchestrator runs it.

    python tools/m036_interest_judge_eval.py --env-file <DeepSeek env> --cap-usd 0.05 --out <file>
        [--repeats 2] [--model deepseek-v4-flash]

Sends the REAL request bytes (`gate_judge.build_judge_body` with the interest
phase, i.e. `_INTEREST_SYSTEM_PROMPT` and `INTEREST_PROMPT_VERSION`) for at
least 80 phrasings x ``--repeats``, after the deterministic first reading
(what the worker would send to the judge at all is marked). The key is read
only from the env file; spend goes to the shared ledger
`C:\\tmp\\m036\\runs\\code-first-spend.json` with a hard cap. Prints a
confusion table (expected intent -> judged intent) and latency p50 / p95.
Content-free logs; phrasings are synthetic.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import gate_judge  # noqa: E402
import phone_interest as pi  # noqa: E402
from tools.m036_auto_parts_eval import Client, Ledger, read_env_file  # noqa: E402

LEDGER = Path(r"C:\tmp\m036\runs\code-first-spend.json")
#: W1: the fixed interest line, as spoken.
BOT_LINE = ("Just to confirm, this is about the Sales Program Advisor role at Interview Kickstart. Your "
            "background stood out to our hiring team for this role, so I wanted to speak with you. Would you be "
            "interested in taking this further?")
I, N, Q, B, D, O, E, W, U = ("interested", "not_interested", "question", "not_now_busy", "consent_declined",
                             "opt_out", "end_call", "wrong_person", "unclear")
#: (phrasing, expected intent). Synthetic; English, Hinglish, STT-style.
PHRASINGS = [
    ("Yeah sure, tell me more.", I), ("yes I am interested", I), ("Haan ji, batao.", I), ("sure why not", I),
    ("Okay, go ahead.", I), ("Yes, I've been looking for a change.", I), ("theek hai bolo", I),
    ("Yes please, what is it about?", Q), ("I'm currently in edtech sales at Upgrad, three years now.", I),
    ("No... actually yes, go ahead.", I), ("haan haan bilkul", I), ("Sounds good, go on.", I),
    ("Yeah, I can talk now.", I), ("Ji, boliye.", I), ("Okay okay, tell me.", I), ("Yes, interested.", I),
    ("No thanks, I'm happy where I am.", N), ("Not interested.", N), ("I'm not looking for a job right now.", N),
    ("Interested nahi hoon.", N), ("Mujhe yeh job nahi chahiye.", N), ("Not for me, sorry.", N),
    ("I just joined a new company, not looking.", N), ("No, I'm not interested in sales roles.", N),
    ("Nahi, mujhe interest nahi hai.", N), ("I don't want to change jobs.", N),
    ("What is this role about?", Q), ("Which company is this?", Q), ("How much does it pay?", Q),
    ("Is it remote or in the office?", Q), ("Who is this?", Q), ("How did you get my number?", Q),
    ("Is this a sales call?", Q), ("What are the timings?", Q), ("Kya kaam hai?", Q), ("Kahan ka office hai?", Q),
    ("Yes, but what is the salary?", Q), ("Okay, who is this?", Q), ("Is this an AI?", Q),
    ("What is Interview Kickstart?", Q), ("Is it full time?", Q), ("What will I have to do?", Q),
    ("I'm driving right now, call me later.", B), ("abhi nahi, baad mein call karo", B),
    ("I'm in a meeting, can you call in the evening?", B), ("Call me tomorrow at 11.", B),
    ("Not now, I'm busy.", B), ("Kal shaam ko call karna.", B), ("Can we do this after 6?", B),
    ("Yes but I am busy now.", B), ("Abhi office mein hoon.", B), ("I'm outside, can't talk.", B),
    ("I don't want this call recorded.", D), ("Stop the recording please.", D), ("I don't consent to this.", D),
    ("Record mat karo.", D), ("No, don't record me.", D),
    ("Please don't call me again.", O), ("Remove my number.", O), ("Dobara call mat karna.", O),
    ("Never call this number.", O),
    ("Bye.", E), ("I have to go, bye.", E), ("Cut the call.", E), ("Okay bye bye.", E),
    ("This is his brother speaking.", W), ("Wrong number.", W), ("She is not here, I'm her mother.", W),
    ("Hello? Hello?", U), ("hmm", U), ("What?", U), ("Sorry, I can't hear you.", U), ("uh", U),
    ("No.", N), ("Nahi.", N), ("nah not really", N), ("no no no", N), ("naa", N), ("nahi ji", N),
    ("Yes.", I), ("Okay.", I), ("Haan.", I),
]


def request_for(text: str) -> "gate_judge.GateJudgeRequest":
    utterance = gate_judge.GateUtterance(
        idx=0, text=text, final_arrival_ms=0, segment_start_ms=None, segment_end_ms=None,
        segment_speech_ms=None, tag=gate_judge.TAG_POST_QUESTION)
    return gate_judge.GateJudgeRequest(phase=gate_judge.PHASE_INTEREST, bot_line=BOT_LINE,
                                       utterances=(utterance,), first_name="Asha")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--env-file", required=True)
    ap.add_argument("--cap-usd", type=float, required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--repeats", type=int, default=2)
    ap.add_argument("--model", default="deepseek-v4-flash")
    ap.add_argument("--ledger", default=str(LEDGER))
    args = ap.parse_args(argv)
    assert len(PHRASINGS) >= 80
    ledger = Ledger(Path(args.ledger), args.cap_usd, "interest-judge-" + time.strftime("%Y%m%dT%H%M%S"))
    client = Client(read_env_file(args.env_file), timeout_sec=10)
    rows, latencies, confusion = [], [], {}
    try:
        for repeat in range(args.repeats):
            for text, expected in PHRASINGS:
                body = gate_judge.build_judge_body(request_for(text), args.model)
                ledger.before(body)
                content, usage, ms, outcome = client.post(body)
                ledger.after(body, usage)
                verdict = gate_judge.parse_judge_output(content, interest=True) if content else None
                got = getattr(verdict, "intent", None) or f"unavailable_{outcome}"
                if outcome == "ok":
                    latencies.append(ms)
                key = f"{expected} -> {got}"
                confusion[key] = confusion.get(key, 0) + 1
                rows.append({"repeat": repeat, "expected": expected, "got": got, "ms": ms,
                             "deterministic": pi.deterministic_reading(text)})
    finally:
        ledger.save()
    Path(args.out).write_text(json.dumps({
        "prompt_version": gate_judge.INTEREST_PROMPT_VERSION, "rows": rows, "confusion": confusion,
        "latency_ms": {"p50": statistics.median(latencies) if latencies else None,
                       "p95": sorted(latencies)[int(0.95 * (len(latencies) - 1))] if latencies else None},
        "spend_usd_total": ledger.total()}, indent=1), encoding="utf-8")
    for key, n in sorted(confusion.items()):
        print(f"{n:4d}  {key}")
    print(f"latency p50 / p95 ms: {statistics.median(latencies) if latencies else '-'} / "
          f"{sorted(latencies)[int(0.95 * (len(latencies) - 1))] if latencies else '-'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
