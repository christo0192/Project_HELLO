"""M036 S27 paid check: the real question-splitting and part-reading prompts on
the owner's real questions (owner approved 2026-12-08, cap 1 USD). Run by the
orchestrator; the build itself never calls a provider.

Three commands, run from ``app/voice-livekit``:

  questions  build the question list (no provider): the owner's 2026-12-07 plan,
             the default plan (from migration 0065), the reviewed template texts,
             and (``--call-db``) the other roles' templates in that call record.
  derive     the API's derivation: request bodies come from the API's own runner
             (``app/api/scripts/question-parts-eval.ts bodies``), answers are read
             by the API's own parser and gates (``... parse``). ``--runs`` times.
  read       the worker's part reading over the reply rows in
             ``tools/m036_auto_parts_eval_rows.json``: real request bytes
             (``phone_auto_parts.build_reading_body``) and parser
             (``parse_letters``), latency per request.

Spend: one ledger (default ``C:/tmp/m036/runs/auto-parts-spend.json``) holds every
run's estimate at conservative token prices; a request is sent only if the
ledger total plus that request's worst case stays below ``--cap-usd`` (default
0.90). The key is read ONLY from ``--env-file`` (``DEEPSEEK_API_KEY``) and is
never printed, logged, copied or written anywhere.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
VOICE = HERE.parent
ROOT = VOICE.parents[1]
sys.path.insert(0, str(VOICE))

import phone_auto_parts as ap  # noqa: E402
import phone_part_gates as gates  # noqa: E402

DEFAULT_LEDGER = Path("C:/tmp/m036/runs/auto-parts-spend.json")
DEFAULT_CAP_USD = 0.90
HARD_CAP_USD = 1.00
DEFAULT_URL = "https://api.deepseek.com/v1/chat/completions"
READ_MODEL = "deepseek-v4-flash"
#: Conservative USD per million tokens (input, output), above list prices so the
#: estimate over-counts.
PRICES = {"deepseek-v4-flash": (0.30, 1.20), "deepseek-v4-pro": (1.20, 4.80)}
FALLBACK_PRICE = (1.20, 4.80)
LIVE_TIMEOUT_MS = 1200

OWNER_FIXTURE = VOICE / "tests" / "fixtures" / "m036_call_1207_auto_parts.json"
GATES_FIXTURE = ROOT / "config" / "question-parts-gates.json"
ROWS = HERE / "m036_auto_parts_eval_rows.json"
DEFAULT_PLAN_SQL = ROOT / "app" / "supabase" / "migrations" / "0065_phone_speakable_parity.sql"
REVIEWED_TEST = VOICE / "tests" / "test_m036_general_followups.py"


class BudgetStop(Exception):
    pass


def read_env_file(path: str) -> dict:
    values = {}
    for raw in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            name, value = line.split("=", 1)
            values[name.strip()] = value.strip().strip('"').strip("'")
    return values


class Ledger:
    """Total spend across every run that uses the same ledger file."""

    def __init__(self, path: Path, cap: float, run_id: str) -> None:
        if not 0 < cap <= HARD_CAP_USD:
            raise SystemExit(f"--cap-usd must be > 0 and <= {HARD_CAP_USD}")
        self.path, self.cap, self.run_id = path, cap, run_id
        state = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        self.runs = dict(state.get("runs") or {})
        self.runs.setdefault(run_id, {"estimate_usd": 0.0, "requests": 0, "stopped_at_cap": False})
        self.save()

    def total(self) -> float:
        return sum(float(r.get("estimate_usd", 0.0)) for r in self.runs.values())

    def before(self, body: dict) -> None:
        price = PRICES.get(body.get("model"), FALLBACK_PRICE)
        prompt_tokens = len(json.dumps(body["messages"])) / 3.0
        worst = (prompt_tokens * price[0] + int(body.get("max_tokens") or 4000) * price[1]) / 1e6
        if self.total() + worst >= self.cap:
            self.runs[self.run_id]["stopped_at_cap"] = True
            self.save()
            raise BudgetStop(f"stop: {self.total():.4f} USD spent in total, cap {self.cap}")

    def after(self, body: dict, usage: dict) -> None:
        price = PRICES.get(body.get("model"), FALLBACK_PRICE)
        cost = (int(usage.get("prompt_tokens") or 0) * price[0]
                + int(usage.get("completion_tokens") or 0) * price[1]) / 1e6
        mine = self.runs[self.run_id]
        mine["estimate_usd"] = round(float(mine["estimate_usd"]) + cost, 6)
        mine["requests"] = int(mine["requests"]) + 1
        self.save()

    def save(self) -> None:
        state = {"cap_usd": self.cap, "runs": self.runs, "estimate_usd_total": round(self.total(), 6),
                 "prices_usd_per_mtok": PRICES}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(state, indent=1), encoding="utf-8")


class Client:
    """DeepSeek chat completions over ONE persistent HTTPS connection (as the
    worker's keep-alive transport), unless ``persistent`` is False. The key
    stays in this object only."""

    def __init__(self, env: dict, timeout_sec: float, persistent: bool = True) -> None:
        import urllib.parse
        self._key = env.get("DEEPSEEK_API_KEY") or ""
        if not self._key:
            raise SystemExit("--env-file has no DEEPSEEK_API_KEY")
        self.url = env.get("DEEPSEEK_BASE_URL") or DEFAULT_URL
        if "deepseek" not in self.url:
            raise SystemExit("only a DeepSeek endpoint is allowed")
        parsed = urllib.parse.urlsplit(self.url)
        self._host, self._path = parsed.hostname, parsed.path or "/"
        self.timeout, self.persistent = timeout_sec, persistent
        self._conn = None
        #: Milliseconds of every TCP + TLS connect (one when persistent and healthy).
        self.connect_ms: list[int] = []

    def _connect(self):
        import http.client
        started = time.monotonic()
        conn = http.client.HTTPSConnection(self._host, timeout=self.timeout)
        conn.connect()
        self.connect_ms.append(int((time.monotonic() - started) * 1000))
        return conn

    def post(self, body: dict) -> tuple[str | None, dict, int, str]:
        """(content or None, usage, milliseconds of the request alone, outcome)."""
        payload = json.dumps(body).encode("utf-8")
        headers = {"Authorization": "Bearer " + self._key, "Content-Type": "application/json",
                   "Connection": "keep-alive"}
        for attempt in (1, 2):
            try:
                if self._conn is None or not self.persistent:
                    self._conn = self._connect()
                started = time.monotonic()
                self._conn.request("POST", self._path, body=payload, headers=headers)
                response = self._conn.getresponse()
                raw = response.read()
                ms = int((time.monotonic() - started) * 1000)
            except Exception:  # noqa: BLE001 — never echo an error that might carry request data
                self._conn = None
                if attempt == 2:
                    return None, {}, 0, "error"
                continue
            if not self.persistent:
                self._conn.close()
                self._conn = None
            if response.status != 200:
                return None, {}, ms, f"http_{response.status}"
            data = json.loads(raw.decode("utf-8"))
            content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content")
            return content, data.get("usage") or {}, ms, "ok"
        return None, {}, 0, "error"


def _norm(text: str) -> str:
    return " ".join(gates.tokenize(text))


def cmd_questions(args) -> None:
    out: list[str] = []
    seen: set[str] = set()

    def add(text) -> None:
        if isinstance(text, str) and text.strip() and _norm(text) not in seen:
            seen.add(_norm(text))
            out.append(" ".join(text.split()))

    owner = json.loads(OWNER_FIXTURE.read_text(encoding="utf-8"))
    for row in owner["plan"]:
        add(row["text"])
    sql = DEFAULT_PLAN_SQL.read_text(encoding="utf-8")
    for match in re.finditer(r"'text',\s*'((?:[^']|'')*)'", sql):
        add(match.group(1).replace("''", "'"))
    tree = ast.parse(REVIEWED_TEST.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == "Q" for t in node.targets):
            for text in ast.literal_eval(node.value).values():
                add(text)
    if args.call_db:
        record = json.loads(Path(args.call_db).read_text(encoding="utf-8"))
        for role in record.get("roles") or []:
            for item in role.get("template") or []:
                add(item.get("question"))
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"questions: {len(out)} unique texts -> {args.out}")


def _node(args, *argv: str) -> None:
    """Run the API's offline helper (no network, no secret)."""
    api = ROOT / "app" / "api"
    cli = api / "node_modules" / "tsx" / "dist" / "cli.mjs"
    result = subprocess.run([args.node, str(cli), "scripts/question-parts-eval.ts", *argv], cwd=api,
                            capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit("question-parts-eval.ts failed: " + result.stderr.strip()[-300:])


def cmd_derive(args) -> None:
    questions = json.loads(Path(args.questions).read_text(encoding="utf-8"))
    ledger = Ledger(Path(args.ledger), args.cap_usd, "derive-" + time.strftime("%Y%m%dT%H%M%S"))
    client = Client(read_env_file(args.env_file), timeout_sec=120)
    work = Path(tempfile.mkdtemp(prefix="qp-eval-"))
    _node(args, "bodies", "--questions", args.questions, "--out", str(work / "bodies.json"))
    batches = json.loads((work / "bodies.json").read_text(encoding="utf-8"))
    runs: list[dict] = []
    try:
        for run in range(args.runs):
            rows: dict[str, dict] = {}
            for index, batch in enumerate(batches):
                ledger.before(batch["body"])
                content, usage, ms, outcome = client.post(batch["body"])
                ledger.after(batch["body"], usage)
                (work / "batch.json").write_text(json.dumps(batch["questions"]), encoding="utf-8")
                (work / "content.txt").write_text(content or "", encoding="utf-8")
                _node(args, "parse", "--questions", str(work / "batch.json"),
                      "--content", str(work / "content.txt"), "--out", str(work / "rows.json"))
                parsed = json.loads((work / "rows.json").read_text(encoding="utf-8"))
                for question, row, explain in zip(batch["questions"], parsed["rows"], parsed["explain"]):
                    rows[question] = {**row, "ms": ms, "outcome": outcome, "explain": explain}
                print(f"derive run {run + 1} batch {index + 1}/{len(batches)}: {outcome} {ms} ms")
            runs.append(rows)
    except BudgetStop as stop:
        print(str(stop))
    report = summarise_derive(questions, runs)
    report["spend_usd_total"] = round(ledger.total(), 6)
    Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"derive: {report['summary']} -> {args.out}")


def _labels(row: dict | None) -> tuple:
    if not row or row.get("status") != "ready":
        return (row or {}).get("status", "absent"), ()
    return "ready", tuple(p["label"] for p in row.get("parts") or [])


def summarise_derive(questions: list, runs: list) -> dict:
    per_question = []
    stable = passed = total = 0
    for question in questions:
        seen = [_labels(run.get(question)) for run in runs]
        statuses = [s for s, _ in seen]
        total += len(statuses)
        passed += sum(1 for s in statuses if s in ("ready", "single"))
        same = len(set(seen)) == 1 and len(seen) == len(runs) and bool(seen)
        stable += 1 if same else 0
        per_question.append({
            "question": question, "statuses": statuses,
            "labels_per_run": [list(labels) for _, labels in seen],
            "parts_per_run": [(run.get(question) or {}).get("parts") or [] for run in runs],
            # P2: what the model returned and the gate each part fails (recruiter
            # question text only, never candidate data; output file only).
            "returned_per_run": [(run.get(question) or {}).get("explain") for run in runs],
            "reasons": [(run.get(question) or {}).get("reason") for run in runs],
            "stable": same,
        })
    return {
        "summary": {"questions": len(questions), "runs": len(runs),
                    "gate_pass_rate": round(passed / total, 3) if total else None,
                    "stable_share": round(stable / len(questions), 3) if questions else None},
        "questions": per_question,
    }


def _parts_by_key(args) -> dict:
    """key -> (question text, parts, source): the derived parts of run 1 when
    ``--derived`` is given and they pass the worker's gates, else the
    hand-written parts of the shared gate fixture."""
    owner = json.loads(OWNER_FIXTURE.read_text(encoding="utf-8"))
    fixture = {c["question"]: c["parts"] for c in json.loads(GATES_FIXTURE.read_text(encoding="utf-8"))["accept"]}
    derived = {}
    if args.derived:
        for entry in json.loads(Path(args.derived).read_text(encoding="utf-8"))["questions"]:
            if entry["statuses"] and entry["statuses"][0] == "ready":
                derived[_norm(entry["question"])] = entry["parts_per_run"][0]
    out = {}
    for row in owner["plan"]:
        text = row["text"]
        source, raw = "fixture", fixture.get(text, [])
        if _norm(text) in derived:
            source, raw = "derived", derived[_norm(text)]
        ok, parts = gates.validate_parts(text, raw)
        out[row["key"]] = (text, parts if ok else (), source)
    return out


def _score(expected, got, parts):
    pairs = []
    if expected is None or got is None or len(expected.split()) != len(parts):
        return pairs
    exp = expected.split()
    for index, part in enumerate(parts):
        if part.when_part is not None and exp[part.when_part - 1] != ap.GIVEN:
            continue  # gated on a part that was not given: not scored
        pairs.append((exp[index], got[index]))
    return pairs


def cmd_read(args) -> None:
    rows = json.loads(ROWS.read_text(encoding="utf-8"))["rows"]
    parts_by_key = _parts_by_key(args)
    ledger = Ledger(Path(args.ledger), args.cap_usd, "read-" + time.strftime("%Y%m%dT%H%M%S"))
    client = Client(read_env_file(args.env_file), timeout_sec=10,
                    persistent=not args.new_connection_per_request)
    results, latencies, confusion = [], [], {}
    try:
        for repeat in range(args.repeats):
            for row in rows:
                text, parts, source = parts_by_key[row["key"]]
                if len(parts) < 2:
                    results.append({**row, "repeat": repeat, "skipped": "fewer than two parts"})
                    continue
                if args.unsure_only:
                    # Code-first: only the rows the code reader cannot tell
                    # would ever reach the reading (PHONE_AUTO_PARTS_READING=model).
                    decision = ap.code_reading(text, parts, row["reply"])
                    if decision.how != "unsure":
                        results.append({**row, "repeat": repeat, "skipped": "code " + decision.how,
                                        "code_letters": " ".join(decision.letters), "code_counts": decision.counts})
                        continue
                body = ap.build_reading_body(text, parts, row["reply"], args.model)
                ledger.before(body)
                content, usage, ms, outcome = client.post(body)
                ledger.after(body, usage)
                raw_letters = ap.parse_letters(content, len(parts))
                # Scored as the bot acts on it: after the P4 consistency rules.
                letters = ap.consistent_letters(parts, raw_letters) if raw_letters is not None else None
                if outcome == "ok":
                    latencies.append(ms)
                for pair in _score(row["expected"], letters, parts):
                    confusion[" -> ".join(pair)] = confusion.get(" -> ".join(pair), 0) + 1
                if row["expected"] is not None and letters is None:
                    confusion["unreadable"] = confusion.get("unreadable", 0) + 1
                results.append({**row, "repeat": repeat, "parts": source, "letters": " ".join(letters or ()),
                                "raw_letters": " ".join(raw_letters or ()),
                                "ms": ms, "outcome": outcome})
                print(f"read {row['key']} {row['kind']}: {' '.join(letters or ('-',))} {ms} ms")
    except BudgetStop as stop:
        print(str(stop))
    ordered = sorted(latencies)
    report = {
        "connection": {"persistent": client.persistent, "connect_ms": client.connect_ms,
                       "connects": len(client.connect_ms)},
        "latency_ms": {
            "n": len(ordered),
            "p50": statistics.median(ordered) if ordered else None,
            "p95": ordered[max(0, int(round(0.95 * len(ordered))) - 1)] if ordered else None,
            "share_over_live_cap": round(sum(1 for v in ordered if v > LIVE_TIMEOUT_MS) / len(ordered), 3)
            if ordered else None,
        },
        "confusion_expected_to_got": dict(sorted(confusion.items())),
        "rows": results,
        "spend_usd_total": round(ledger.total(), 6),
    }
    Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"read: latency {report['latency_ms']} -> {args.out}")


def main(argv=None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)
    q = sub.add_parser("questions")
    q.add_argument("--call-db")
    q.add_argument("--out", required=True)
    for name in ("derive", "read"):
        p = sub.add_parser(name)
        p.add_argument("--env-file", required=True)
        p.add_argument("--cap-usd", type=float, default=DEFAULT_CAP_USD)
        p.add_argument("--ledger", default=str(DEFAULT_LEDGER))
        p.add_argument("--out", required=True)
    d = sub.choices["derive"]
    d.add_argument("--questions", required=True)
    d.add_argument("--runs", type=int, default=3)
    d.add_argument("--node", default="node")
    r = sub.choices["read"]
    r.add_argument("--derived")
    r.add_argument("--repeats", type=int, default=2)
    r.add_argument("--model", default=READ_MODEL)
    r.add_argument("--unsure-only", action="store_true",
                   help="code-first: read only the rows the code reader cannot tell (no request for the rest)")
    r.add_argument("--new-connection-per-request", action="store_true",
                   help="for comparison only; the default is one persistent connection")
    args = parser.parse_args(argv)
    {"questions": cmd_questions, "derive": cmd_derive, "read": cmd_read}[args.command](args)


if __name__ == "__main__":
    main()
