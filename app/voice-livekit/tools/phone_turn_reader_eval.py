"""Measure the turn reader on single turns (no call, no session). PAID.

    simulator job:  --mode provider --turn-reader-eval <rows.json> --max-model-calls N [--rounds 2]
    scoring here:   python tools/phone_turn_reader_eval.py score <rows.json> <answers.jsonl> [--part a|b|c|d|e]

Every row goes to the real `phone_turn_reader` request, transport and parser.
The file is a list of rows, or {"rows": [...], "prompts": {name: {"system":
..., "format": "json" | "letters"}}} to compare other prompts in one run.
Writes one line per request: row id, reading, time, tokens. Never a sentence.
The passes send request after request. The spaced phases send turns seconds
apart, as a call does: `--gaps 9,40` seconds, with a connection that is kept
`--keepalives 5,120` seconds (5 = the judge's transport today).
`--callers 2` calls at the same time (12 by default).
`--replies`: not the reader but her reply (see phone_turn_reader_replies.py).
Before and between the rounds it reads the balance; it stops at the floor, at
the spending limit and at the request limit.
"""
from __future__ import annotations

import argparse
import asyncio
from collections import defaultdict
import json
import os
from pathlib import Path
import random
import sys
import time

URL = "https://api.deepseek.com/v1/chat/completions"
BALANCE_URL = "https://api.deepseek.com/user/balance"
FLOOR_USD = 14.0  # the balance that must stay
MAX_SPEND_USD = 0.8
SETTINGS = {"PHONE_JUDGE_SDK": "openai", "PHONE_JUDGE_URL": URL, "PHONE_GATE_JUDGE_MODEL": "deepseek-v4-flash"}
SHIPPED = "shipped"
PARTS = ("a", "b", "c", "d", "e")
LETTERS = ({"Q": "question", "R": "repeat", "N": "no"}, {"F": "full", "P": "partly", "D": "declined", "U": "unable", "N": "no"},
           {"Y": True, "N": False}, {"Y": True, "N": False})


def key_from(path: str) -> str:
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        name, _, value = line.strip().partition("=")
        if name == "DEEPSEEK_API_KEY" and value.strip():
            return value.strip().strip("\"'")
    raise SystemExit("no judge key in the job's env file")


def load(path) -> tuple[list[dict], dict]:
    data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    rows, prompts = (data, {}) if isinstance(data, list) else (data["rows"], data.get("prompts", {}))
    if not rows or len({r["id"] for r in rows}) != len(rows) or SHIPPED in prompts:
        raise SystemExit("rows need distinct ids, prompts need names of their own")
    return rows, prompts


def parse_letters(reader, content):
    """``QNNN``: asks, answers, more, go_on, one letter each."""
    text = "".join(str(content or "").split())
    if len(text) != 4 or any(c not in table for c, table in zip(text, LETTERS)):
        return reader.TurnReadingUnavailable("bad_letters")
    asks, answers, more, go_on = (table[c] for c, table in zip(text, LETTERS))
    return reader.TurnReading(asks=asks, answers=answers, more=more, go_on=go_on)


async def one(reader, gate_judge, row, prompt, *, config, transport, breaker, timeout):
    request = reader.TurnReadRequest(pending=row["pending"], assistant=row["assistant"], turn=row["turn"],
                                     before=tuple(tuple(x) for x in row.get("before", ())),
                                     asked_pending=row["pending"] in row["assistant"])
    if prompt is None:
        return await reader.read_turn(request, timeout_sec=timeout, config=config, transport=transport, breaker=breaker)
    from provider_resilience import BusinessError, ProviderError

    body = reader.build_body(request, config.model)
    body["messages"][0]["content"] = prompt["system"]
    try:
        response = await gate_judge._post_judge(config=config, body=body, timeout_sec=timeout,  # noqa: SLF001
                                                transport=transport, breaker=breaker)
    except (ProviderError, BusinessError) as exc:
        return reader.TurnReadingUnavailable(str(getattr(exc, "category", "http")))
    content = gate_judge._response_content(response)  # noqa: SLF001
    return parse_letters(reader, content) if prompt.get("format") == "letters" else reader.parse_reading(content)


class Meter:
    """The real transport plus the request limit and what one request used."""

    def __init__(self, inner, budget: dict) -> None:
        self.inner, self.budget, self.usage, self.sent = inner, budget, None, 0

    async def request(self, **kw):
        if self.budget["used"] >= self.budget["limit"]:
            raise RuntimeError("request limit reached")
        self.budget["used"] += 1
        self.sent += 1
        self.usage = None
        response = await self.inner.request(**kw)
        try:
            self.usage = response.json().get("usage")
        except Exception:  # noqa: BLE001
            pass
        return response


async def phase(name, jobs, workers, out, budget, *, variant, prompt, reader, gate_judge, config, make_transport,
                make_breaker, gap=0.0, keepalive=None, timeout=3.0):
    """``jobs``: (row, round), from one queue. A worker is one call: its own two connections and breaker."""
    queue, late, rng = list(reversed(jobs)), 0, random.Random(name)

    async def worker(no: int) -> None:
        nonlocal late
        meter = Meter(make_transport(keepalive), budget)
        breaker = make_breaker()
        if gap:
            await asyncio.sleep(gap * no / workers)  # calls do not begin together
        try:
            while queue and budget["used"] < budget["limit"]:
                row, rnd = queue.pop()
                cold = meter.sent == 0
                started = time.perf_counter()
                reading = await one(reader, gate_judge, row, prompt, config=config, transport=meter,
                                    breaker=breaker, timeout=timeout)
                ms = round((time.perf_counter() - started) * 1000)
                usage = meter.usage or {}
                line = {"variant": variant, "phase": name, "round": rnd, "worker": no, "id": row["id"], "cold": cold,
                        "ms": ms, "in": usage.get("prompt_tokens"), "cached": usage.get("prompt_cache_hit_tokens"),
                        "out": usage.get("completion_tokens")}
                if isinstance(reading, reader.TurnReading):
                    line.update(asks=reading.asks, answers=reading.answers, more=reading.more, go_on=reading.go_on)
                else:
                    line["error"] = reading.reason
                    late += 1
                out.write(json.dumps(line) + "\n")
                out.flush()
                if gap:
                    await asyncio.sleep(gap * rng.uniform(0.7, 1.3))
        finally:
            await meter.inner.close()

    began = time.time()
    await asyncio.gather(*(worker(n) for n in range(workers)))
    print(variant, name, "rows", len(jobs), "without a reading", late, "seconds", round(time.time() - began),
          "requests so far", budget["used"], flush=True)


async def read_balance(key: str) -> float:
    import httpx

    for _ in range(4):
        try:
            async with httpx.AsyncClient(timeout=10) as client:
                answer = await client.get(BALANCE_URL, headers={"Authorization": f"Bearer {key}"})
            return next(float(x["total_balance"]) for x in answer.json()["balance_infos"] if x["currency"] == "USD")
        except Exception:  # noqa: BLE001
            await asyncio.sleep(3)
    raise SystemExit("balance unreadable: nothing is sent")


async def run(args, mods, *, balance) -> dict:
    reader, gate_judge, config, make_transport, make_breaker = mods
    rows, prompts = load(args.turn_reader_eval)
    rows = [r for r in rows if args.only_part in (None, r.get("part"))]
    names = args.reader_prompts.split(",") if args.reader_prompts else [SHIPPED, *prompts]
    if any(n != SHIPPED and n not in prompts for n in names):
        raise SystemExit("unknown prompt name")
    before = await balance()
    print("rows", len(rows), "prompts", names, "balance before", before, flush=True)
    if before < FLOOR_USD:
        raise SystemExit("balance too low: nothing is sent")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    budget, rng = {"limit": args.max_model_calls, "used": 0}, random.Random(65)
    stopped = None
    with (out_dir / "answers.jsonl").open("w", encoding="utf-8") as out:
        for name in names:
            common = {"variant": name, "prompt": prompts.get(name), "reader": reader, "gate_judge": gate_judge,
                      "config": config, "make_transport": make_transport, "make_breaker": make_breaker}
            for rnd in range(1, args.rounds + 1):
                left = await balance()
                if left < FLOOR_USD or before - left > MAX_SPEND_USD:
                    stopped = f"balance {left}"
                    break
                order = rows[:]
                rng.shuffle(order)
                await phase(f"pass_{rnd}", [(x, rnd) for x in order], 4, out, budget, **common)
            if stopped:
                break
            for gap in args.gaps:
                for keep in args.keepalives:
                    some = rng.sample(rows, min(args.spaced, len(rows)))
                    await phase(f"gap{gap:g}_keep{keep:g}", [(x, 1) for x in some], args.callers, out, budget, gap=gap,
                                keepalive=keep, **common)
    after = await balance()
    summary = {"requests": budget["used"], "balance_before": before, "balance_after": after, "stopped": stopped,
               "model": config.model, "prompt_version": reader.PROMPT_VERSION, "prompts": names}
    (out_dir / "run.json").write_text(json.dumps(summary), encoding="utf-8")
    lines = (out_dir / "answers.jsonl").read_text(encoding="utf-8").splitlines()
    # The box packs .json files, not .jsonl.
    (out_dir / "answers.json").write_text("[" + ",\n".join(lines) + "]", encoding="utf-8")
    print(json.dumps(summary), flush=True)
    return summary


# ---------------------------------------------------------------- scoring
def verdict(row: dict, line: dict) -> list[str]:
    """What is wrong with one reading, worst first; [] = right."""
    if "error" in line:
        return ["no_reading"]
    wrong = []
    if line["answers"] not in row["answers"]:
        given, wanted = line["answers"], row["answers"]
        if given in ("full", "partly") and not {"full", "partly"} & set(wanted):
            wrong.append("LOST_QUESTION" if given == "full" else "lost_question_partly")
        elif given in ("no", "declined", "unable") and {"full", "partly"} & set(wanted):
            wrong.append("NEEDLESS_REASK")
        else:
            wrong.append("answers_degree")
    if line["asks"] not in row["asks"]:
        wrong.append({"question": "asks_missed"}.get(row["asks"][0], "asks_invented" if line["asks"] == "question"
                                                     else "asks_kind"))
    if line["more"] not in row["more"]:
        wrong.append("more")
    if line["go_on"] not in row["go_on"]:
        wrong.append("go_on")
    return wrong


def percentile(values, share):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(share * (len(ordered) - 1))))] if ordered else None


def score(rows, lines, part=None) -> str:
    by_id = {r["id"]: r for r in rows if part in (None, r.get("part"))}
    text = []
    for variant in dict.fromkeys(x["variant"] for x in lines):
        mine = [x for x in lines if x["variant"] == variant and x["id"] in by_id]
        text.append(f"== {variant} part={part or 'all'}")
        for name in dict.fromkeys(x["phase"] for x in mine):
            group = [x for x in mine if x["phase"] == name]
            table = defaultdict(lambda: [0, 0, defaultdict(int)])
            for x in group:
                cell = table[by_id[x["id"]]["class"]]
                wrong = verdict(by_id[x["id"]], x)
                cell[0] += 1
                cell[1] += not wrong
                for w in wrong:
                    cell[2][w] += 1
            for cls, (total, right, kinds) in table.items():
                text.append(f"{name} {cls}: {right}/{total} {dict(kinds) or ''}")
            ms = [x["ms"] for x in group if not x["cold"]]
            over = {limit: sum(v > limit for v in ms) for limit in (600, 800, 1000, 1200, 1600)}
            text.append(f"{name} ms: n {len(ms)} p50 {percentile(ms, .5)} p95 {percentile(ms, .95)} "
                        f"p99 {percentile(ms, .99)} worst {max(ms, default=None)} over {over} cold "
                        f"{[x['ms'] for x in group if x['cold']]}")
        wrong_rows = defaultdict(list)
        for x in mine:
            wrong = verdict(by_id[x["id"]], x)
            if wrong:
                got = x.get("error") or "/".join(str(x[k]) for k in ("asks", "answers", "more", "go_on"))
                wrong_rows[x["id"]].append(f"{x['phase']}:{'+'.join(wrong)} [{got}]")
        for rid, found in sorted(wrong_rows.items()):
            text.append(f"  {rid} ({by_id[rid].get('part')}): {by_id[rid]['turn'][:150]} -> {'; '.join(found)}")
        readings = defaultdict(set)
        for x in mine:
            readings[x["id"]].add(tuple(x.get(k) for k in ("asks", "answers", "more", "go_on", "error")))
        text.append(f"  rows whose readings differ between passes: {sum(len(v) > 1 for v in readings.values())}")
    return "\n".join(text)


def names(text: str) -> list[str]:
    return [x for x in text.split(",") if x]


def seconds(text: str) -> list[float]:
    values = [float(x) for x in text.split(",") if x]
    if any(not 0 <= v <= 300 for v in values):
        raise argparse.ArgumentTypeError("0 to 300 seconds")
    return values


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["score"]:
        p = argparse.ArgumentParser(prog="score")
        p.add_argument("rows")
        p.add_argument("answers")
        p.add_argument("--part", choices=PARTS)
        args = p.parse_args(argv[1:])
        text = Path(args.answers).read_text(encoding="utf-8")
        lines = json.loads(text) if text.startswith("[") else [json.loads(x) for x in text.splitlines() if x.strip()]
        print(score(load(args.rows)[0], lines, args.part))
        return 0
    p = argparse.ArgumentParser()
    p.add_argument("--mode", choices=("provider",), required=True)
    p.add_argument("--turn-reader-eval", required=True)
    p.add_argument("--reader-prompts", help="comma-separated names; default: the shipped prompt and all in the file")
    p.add_argument("--out", required=True)
    p.add_argument("--env-file", required=True)
    p.add_argument("--max-model-calls", type=int, required=True)
    p.add_argument("--rounds", type=int, default=2)
    p.add_argument("--spaced", type=int, default=48, help="rows in each spaced phase")
    p.add_argument("--callers", type=int, default=12, help="calls at the same time in a spaced phase")
    p.add_argument("--gaps", type=seconds, default=[9.0], help="comma-separated; empty = no spaced phase")
    p.add_argument("--keepalives", type=seconds, default=[5.0])
    p.add_argument("--only-part", choices=PARTS)
    p.add_argument("--replies", action="store_true", help="measure her reply to a question, read or missed")
    p.add_argument("--sets", type=names, default=["asked", "missed", "as_if_missed", "plain"], help="--replies: which rows")
    p.add_argument("--max-usd", type=float, default=0.1, help="--replies: what the tokens may cost")
    p.add_argument("--arms", type=names, default=["shipped"], help="--replies: shipped, without, and the names in the rows file")
    p.add_argument("--ids", type=names, default=[], help="--replies: only these rows")
    p.add_argument("--as-if", type=int, default=40, help="--replies: rows with a question, read as if there were none")
    p.add_argument("--plain", type=int, default=60, help="--replies: answers without a question")
    p.add_argument("--processes", type=int, default=6, help="--replies: simulated calls at the same time")
    args = p.parse_args(argv)
    if not 1 <= args.max_model_calls <= 2500:
        raise SystemExit("at most 2500 requests")
    key = key_from(args.env_file)
    for name in [n for n in os.environ if n.startswith("PHONE_")]:
        del os.environ[name]
    os.environ.update(SETTINGS, DEEPSEEK_API_KEY=key)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import gate_judge
    import phone_turn_reader as reader
    from provider_resilience import CircuitBreaker, CircuitBreakerConfig, HttpxTransport, RealClock

    if args.replies:
        import phone_turn_reader_replies

        del os.environ["DEEPSEEK_API_KEY"]  # the simulated calls hold no key
        phone_turn_reader_replies.run(args, key=key, url=URL, balance=lambda: read_balance(key))
        return 0
    config = gate_judge.resolve_judge_config()
    if not config.enabled:
        raise SystemExit(f"judge disabled: {config.reason}")
    asyncio.run(run(args, (
        reader, gate_judge, config,
        # `phone._phone_coverage_transport` with a longer read, so that the worst times are seen.
        lambda keepalive: HttpxTransport(connect_timeout=3.0, read_timeout=3.0, write_timeout=3.0, pool_timeout=3.0,
                                         pool_connections=2, pool_maxsize=2, keepalive_expiry=keepalive),
        lambda: CircuitBreaker(CircuitBreakerConfig(failure_threshold=6, cooldown_sec=3.0, timeout_sec=0,
                                                    clock=RealClock())),
    ), balance=lambda: read_balance(key)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
