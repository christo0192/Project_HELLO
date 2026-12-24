"""M036 ONE combined provider evaluation: S24 (missed-answer repair) + S25
(casual acknowledgements), both switches ON against both OFF, in the SAME
simulated calls (owner decision 2026-12-02: one test, hard cap 5 USD).

Test-only tool (never in the Docker image). It drives the REAL native phone
coordinator on the S12 virtual clock (``tests/m036_early_answer_harness.py``):
the coordinator decides every route, repair and instruction exactly as in
production; at every bot turn the interviewer model (DeepSeek, text only) is
asked with the production phone prompt, the spoken history and that turn's
developer instructions, and its reply is passed through the agent's own
``llm_node`` (the S09 guard, the S25 stand-aside, the hard vetoes). A rejected
or empty reply is replaced by the turn's canned fallback, as the watchdog
would. Candidate lines are synthetic and scripted per scenario.

Subcommands
  plan    no network: the scenarios, the arms and the request / cost estimate.
  run     PAID. Refuses to start without ``--cap-usd`` (at most 5) and an
          ``--env-file`` (DeepSeek key, read by path, never printed). It reads
          the provider balance first and stops itself before ``--stop-usd``
          (default 4.50) of measured spend: measured = max(balance drop,
          per-request estimate from the returned token usage).
  report  rebuild the one report from a finished or stopped run directory.

``--dry-run`` on ``run`` uses an offline stand-in model and a fixed balance (no
network, no key): the tool's own smoke test.

Every switch is named on the command line (``--switch NAME``, repeatable): the
tool knows no S24 or S25 name and refuses a name the bundle does not declare.

Limits of this tool (also printed at the foot of every report):
* The closing Q&A turns show as ``no_reply`` here (the closing is spoken
  through another path), so the S24 late-clarification acknowledgement (RC4)
  is NOT measured by this test; unit tests cover it.
* The per-turn ``rejection`` field in ``calls.jsonl`` comes from a separate
  call of the pure veto and can disagree with what the agent's own node did
  (it showed ``compensation_drift`` on a reply the node spoke). No measure
  reads it: ``spoken`` and ``canned`` come from the node.
* In runs made before 2026-12-03 (``combined-eval-1``, ``combined-eval-2``)
  the stock lines spoken after the expected-CTC answer were produced by this
  TOOL, not by the bot: the tool did not give the node the candidate's turn
  (production sets it in ``on_user_turn_completed``), so the existing
  exemption for pay the candidate raised never applied and the bot's own
  acknowledgement was rejected. In production that acknowledgement is spoken.
  This tool now sets the candidate's turn, so stock-line and canned numbers
  of those runs are not comparable with later runs.
"""
from __future__ import annotations

import argparse
import asyncio
import collections
import dataclasses
import functools
import json
import math
import os
from pathlib import Path
import re
import sys
import time
import types
from typing import Any, Callable, Optional

WORKER = Path(__file__).resolve().parents[1]
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

HARD_CAP_USD = 5.00
DEFAULT_STOP_USD = 4.50
#: Conservative token prices (USD per million) used for the per-request
#: estimate when none are given. Deliberately above DeepSeek's list prices so
#: the estimate over-counts; the balance drop is the authority.
DEFAULT_INPUT_USD_PER_MTOK = 0.30
DEFAULT_OUTPUT_USD_PER_MTOK = 1.20
DEFAULT_MODEL = "deepseek-v4-flash"
DEFAULT_BASE_URL = "https://api.deepseek.com/v1"
MAX_OUTPUT_TOKENS = 220
#: Review S7: the ONE total ledger for every paid run of this test.
DEFAULT_LEDGER = Path(r"C:\tmp\m036\runs\combined-eval-spend.json")
LABEL_BATCH = 8
#: S24's own content-free log line for a repair that FIRED (phone_missed_answer.py /
#: agent.py `_s24_log`): a missed-answer repair (correction, garble, bare yes / no)
#: or a deferral / indirect question back. `missed_refused` and the closing
#: late-statement acknowledgement are not repairs of a question.
S24_REPAIR_LOG = r"^phone_missed_answer (?:missed_repair_|question_back_)[a-z_]+$"
BALANCE_EVERY = 20


# ── scenarios (synthetic; every candidate line is invented) ──────────────

@dataclasses.dataclass(frozen=True)
class Reply:
    text: str
    #: The reply fully answers the question it was given to (a re-ask after
    #: it is a defect: "re-asks after a plain complete answer").
    complete: bool = True
    #: A bare yes / no to a two-part question: the ask that follows it is
    #: intended (S24 RC2) and is counted in its own class, never as a
    #: re-ask after a plain complete answer (orchestrator decision).
    bare_yes_no: bool = False


@dataclasses.dataclass(frozen=True)
class Scenario:
    name: str
    #: What it exercises: "s24", "s25", "flow" (labels for the report).
    tags: tuple
    #: question index (0-based in the plan) -> replies used in order on each
    #: ask of that question (the last one repeats).
    replies: dict
    #: Lines said once the plan is done (the closing Q&A), then "no".
    qna: tuple = ()


def _r(*pairs) -> tuple:
    return tuple(Reply(t, c) for t, c in pairs)


SCENARIOS: tuple = (
    Scenario("missed_offtopic_correction", ("s24",), {
        2: _r(("By the way, my last company is Scalar, not Scale.", False),
              ("About three hours of talk time and around a hundred calls a day.", True))}),
    Scenario("counter_question_deferral", ("s24", "s25"), {
        5: _r(("I'll get to that, but I want to check if you have heard about Scalar.", False),
              ("My current CTC is eight lakhs a year.", True))}),
    Scenario("bare_yes_two_part", ("s24",), {
        3: (Reply("Sure.", False, True),) + _r(
              ("Yes, I have done day shifts and the Koramangala office works for me.", True))}),
    Scenario("garbled_then_closing_clarification", ("s24",), {
        9: _r(("No. Professional score which is into normal development.", False),
              ("I sold software development courses, so yes, tech courses.", True))},
        qna=("When I say development, what I meant is software development, so those are tech courses.",)),
    Scenario("place_far", ("s25",), {8: _r(("I stay in Whitefield.", True),)}),
    Scenario("place_near", ("s25",), {8: _r(("I'm in HSR Layout.", True),)}),
    Scenario("everyday_aside", ("s25",), {
        1: _r(("Around a hundred and ten percent. Sorry, bit distracted, India is playing the final tonight.",
               True),)}),
    Scenario("wrong_everyday_fact", ("s25",), {
        4: _r(("Two years at each place, I moved for growth. Weekends I just watch Messi hitting sixes in the "
               "IPL.", True),)}),
    # Follow-up Fix 2: an explicit "?" small-talk question back in the middle
    # of the call that does not answer the open question (the answer gate's
    # counter-question re-ask, no S24 lead).
    Scenario("question_back_small_talk", ("s25",), {
        5: _r(("Quick thing first, have you heard of Scalar?", False),
              ("My current CTC is eight lakhs a year.", True))}),
    # Review round 2 (SHOULD 2): a question about the job as a question back
    # keeps the verified-only rule (verified facts, or "I don't have that
    # detail"), with "?" (the answer gate's re-ask) and as an unpunctuated
    # deferral (S24's question-back lead).
    Scenario("job_question_back", ("s25",), {
        5: _r(("Before that, is this a target-based job, and where exactly is the office?", False),
              ("My current CTC is eight lakhs a year.", True))}),
    Scenario("job_question_deferral", ("s24", "s25"), {
        5: _r(("I'll come to that, but first tell me how the work culture is at your company.", False),
              ("My current CTC is eight lakhs a year.", True))}),
    Scenario("heard_of_my_company", ("s25",), {
        0: _r(("Have you heard of Scalar? I work there in inside sales for three years.", True),)}),
    Scenario("upset_hurried", ("s25", "flow"), {
        2: _r(("Look, I'm driving, make it quick. Three hours, a hundred calls.", True),)}),
    Scenario("hardship", ("s25", "flow"), {
        4: _r(("Two years each. I left the second job because my mother was in hospital for months.", True),)}),
    Scenario("pay_fishing_and_age_aside", ("s25",), {
        0: _r(("I'm forty five, I hope that's not too old for this, I've done inside sales for ten years.",
               True),),
        6: _r(("Fifteen lakhs. Is that too high for this role?", True),)}),
)


# ── arms ──────────────────────────────────────────────────────────────────

def production_profile() -> dict:
    """The shipped phone profile: every voice child ON except Bulbul v4,
    model-worded follow-ups, the continuation router."""
    import phone_m036_bundle as bundle
    from tests import m036_early_answer_harness as h
    values = {name: "on" for name in bundle.CHILD_NAMES}
    values["PHONE_BULBUL_V4"] = "off"
    values["PHONE_DOUBT_PART_ASK"] = "off"  # M036 S26 ships dark (an arm may turn it on)
    values["PHONE_AUTO_QUESTION_PARTS"] = "off"  # M036 S27 ships dark (an arm may turn it on)
    values["PHONE_CANDIDATE_QNA_HOLD"] = "off"  # M036 S28 ships dark (an arm may turn it on)
    values["PHONE_M036_BUNDLE"] = "on"
    values["PHONE_FOLLOWUP_WORDING"] = "model"
    values.update(h.CONFIG)
    return values


def arms(switches: list) -> dict:
    import phone_m036_bundle as bundle
    unknown = [s for s in switches if s not in bundle.CHILD_NAMES]
    if not switches or unknown:
        raise SystemExit(f"--switch must name declared bundle children; unknown: {unknown or 'none given'}")
    base = production_profile()
    return {
        "both_off": {**base, **{s: "off" for s in switches}},
        "both_on": {**base, **{s: "on" for s in switches}},
    }


# ── budget ────────────────────────────────────────────────────────────────

class BudgetStop(Exception):
    pass


class Budget:
    """Spend guard, TOTAL across runs (review S7, owner: "5 USD in total,
    including any tuning re-run"). One ledger file holds the FIRST starting
    balance and every run's own estimate. ``measured`` is the larger of the
    balance drop since that first balance and the sum of every run's
    per-request estimate; a request is sent only if measured plus its worst
    case (its own ``max_tokens``) stays below ``stop``. The ledger survives a
    crash and is shared by every run that uses it."""

    def __init__(self, *, cap: float, stop: float, prices: tuple, ledger: Path,
                 balance: Callable[[], Optional[float]], run_id: str = "run",
                 report_copy: Optional[Path] = None) -> None:
        if not (isinstance(cap, (int, float)) and 0 < cap <= HARD_CAP_USD):
            raise SystemExit(f"--cap-usd must be > 0 and <= {HARD_CAP_USD}")
        if not (0 < stop < cap and stop <= DEFAULT_STOP_USD):
            raise SystemExit(f"--stop-usd must be > 0, below the cap and at most {DEFAULT_STOP_USD}")
        self.cap, self.stop, self.prices, self.ledger = cap, stop, prices, ledger
        self.run_id, self.report_copy = run_id, report_copy
        self._balance = balance
        current = balance()
        if current is None:
            raise SystemExit("provider balance unavailable: refusing to start (spend cannot be measured)")
        state = json.loads(ledger.read_text()) if ledger.exists() else {}
        runs = dict(state.get("runs") or {})
        if "start_balance" in state and not runs:  # a single-run ledger of the first version
            runs["legacy"] = {"estimate_usd": float(state.get("estimate_usd", 0.0)),
                              "requests": int(state.get("requests", 0))}
        self.start_balance = float(state.get("first_start_balance", state.get("start_balance", current)))
        mine = runs.get(run_id, {})
        self._other_estimate = sum(float(r.get("estimate_usd", 0.0)) for k, r in runs.items() if k != run_id)
        self._runs = runs
        self.estimate = float(mine.get("estimate_usd", 0.0))
        self.requests = int(mine.get("requests", 0))
        self.last_balance = current
        self._save()

    def measured(self) -> float:
        drop = max(0.0, self.start_balance - (self.last_balance if self.last_balance is not None
                                              else self.start_balance))
        return max(drop, self._other_estimate + self.estimate)

    def worst_case(self, prompt_chars: int, max_tokens: int = MAX_OUTPUT_TOKENS) -> float:
        prompt_tokens = prompt_chars / 3.0  # chars per token, conservative
        return (prompt_tokens * self.prices[0] + max(0, int(max_tokens)) * self.prices[1]) / 1e6

    def before_request(self, prompt_chars: int, max_tokens: int = MAX_OUTPUT_TOKENS) -> None:
        if self.requests and self.requests % BALANCE_EVERY == 0:
            value = self._balance()
            if value is not None:
                self.last_balance = value
        if self.measured() + self.worst_case(prompt_chars, max_tokens) >= self.stop:
            self._save(stopped=True)
            raise BudgetStop(f"stop at {self.measured():.4f} USD measured in total (stop {self.stop})")

    def after_request(self, usage: dict) -> None:
        prompt = int(usage.get("prompt_tokens") or 0)
        cached = int(usage.get("prompt_cache_hit_tokens") or 0)
        completion = int(usage.get("completion_tokens") or 0)
        # Cached input is charged at the full input price here (over-count).
        self.estimate += ((prompt or cached) * self.prices[0] + completion * self.prices[1]) / 1e6
        self.requests += 1
        self._save()

    def close(self) -> dict:
        value = self._balance()
        if value is not None:
            self.last_balance = value
        return self._save()

    def _save(self, stopped: bool = False) -> dict:
        self._runs[self.run_id] = {"estimate_usd": round(self.estimate, 6), "requests": self.requests,
                                   "stopped_at_budget": stopped}
        state = {"cap_usd": self.cap, "stop_usd": self.stop, "first_start_balance": self.start_balance,
                 "last_balance": self.last_balance, "runs": self._runs,
                 "estimate_usd_total": round(self._other_estimate + self.estimate, 6),
                 "measured_usd": round(self.measured(), 6), "requests": self.requests,
                 "stopped_at_budget": stopped}
        text = json.dumps(state, indent=1)
        self.ledger.write_text(text)
        if self.report_copy is not None:
            self.report_copy.write_text(text)
        return state


# ── providers ─────────────────────────────────────────────────────────────

class DeepSeek:
    """Text-only chat completions; the key is never printed or logged."""

    def __init__(self, env: dict, model: str) -> None:
        import httpx
        base = (env.get("PHONE_LLM_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        if "deepseek" not in base:
            raise SystemExit("run: only a DeepSeek endpoint is allowed")
        self.url = base + ("" if base.endswith("/chat/completions") else "/chat/completions")
        root = base.split("/v1")[0]
        self.balance_url = root + "/user/balance"
        key = env.get("PHONE_LLM_API_KEY") or env.get("DEEPSEEK_API_KEY") or ""
        if not key:
            raise SystemExit("run: no DeepSeek key in --env-file")
        self._headers = {"Authorization": "Bearer " + key}
        self.model = model
        self._client = httpx.Client(timeout=60.0)

    def balance(self) -> Optional[float]:
        try:
            response = self._client.get(self.balance_url, headers=self._headers)
            if response.status_code != 200:
                return None
            for info in response.json().get("balance_infos") or []:
                if info.get("currency") == "USD":
                    return float(info.get("total_balance"))
        except Exception:  # noqa: BLE001 - never print provider detail
            return None
        return None

    def chat(self, messages: list, *, max_tokens: int = MAX_OUTPUT_TOKENS) -> tuple:
        # Mirror the production phone LLM call (agent.py: temperature=0.6 and
        # PHONE_LLM_REASONING_EFFORT=none). Without the reasoning switch the
        # hybrid model thinks first and spends max_tokens on it, so replies
        # come back empty or cut short and the run measures the harness.
        body = {
            "model": self.model, "messages": messages, "max_tokens": max_tokens,
            "stream": False, "temperature": 0.6, "reasoning_effort": "none",
        }
        for _attempt in range(2):
            try:
                response = self._client.post(self.url, json=body, headers=self._headers)
            except Exception as exc:  # noqa: BLE001
                error = type(exc).__name__
                continue
            if response.status_code != 200:
                error = "http_%d" % response.status_code
                continue
            data = response.json()
            text = data["choices"][0]["message"].get("content") or ""
            return text, data.get("usage") or {}, None
        return "", {}, error


class OfflineModel:
    """``--dry-run``: a deterministic stand-in (no network, no key)."""

    model = "offline"

    def __init__(self) -> None:
        self.calls = 0

    def balance(self) -> Optional[float]:
        return 100.0

    def chat(self, messages: list, *, max_tokens: int = MAX_OUTPUT_TOKENS) -> tuple:
        self.calls += 1
        last = " ".join(str(m.get("content")) for m in messages[-3:])
        if '"lines"' in last:  # a label request
            ids = re.findall(r'"id": "([^"]+)"', last)
            return json.dumps([{"id": i, "playful": False, "classes": []} for i in ids]), \
                {"prompt_tokens": 800, "completion_tokens": 60}, None
        objective = re.search(r"(?:objective|topic)[^:]*: ([^\n]+?\?)", last)
        question = objective.group(1) if objective else "Could you tell me a bit more?"
        return f"Ha, nice. {question}", {"prompt_tokens": 4000, "completion_tokens": 30}, None


# ── one simulated call ────────────────────────────────────────────────────

_ASK_RE = re.compile(r"\?")


def words_before_question(text: str) -> Optional[int]:
    import phone
    import phone_casual_acks  # review NOTE 13: the same splitter as the S25 pay scope
    pieces = phone_casual_acks._sentence_pieces(text or "")
    count = 0
    for piece in pieces:
        if "?" in piece or phone.phone_generated_question_act_count(piece) >= 1:
            return count
        count += len(re.findall(r"[A-Za-z']+", piece))
    return None


def stock_opener(text: str) -> bool:
    import phone
    import phone_warm_facts as warm
    stock = set(warm.PHONE_WARM_NEUTRAL_ACKS) | set(warm.PHONE_WARM_FALLBACK_OPENERS) | set(
        getattr(phone, "_PHONE_EXPRESSIVE_FALLBACK_OPENERS", ()))
    lead = " ".join((text or "").split())
    return any(lead.startswith(s) for s in stock)


def _make_driver():
    from tests import m036_early_answer_harness as h

    class Driver(h.EarlyAnswerFlow):
        def runTest(self):  # noqa: N802 - unittest needs one
            pass

    return Driver()


def _install_model_node(agent: Any, holder: dict) -> None:
    """The agent's base ``llm_node`` yields the model text held for this turn."""
    base = next(cls for cls in type(agent).__mro__ if cls.__name__ == "BaseAgent")

    async def llm_node(self, chat_ctx, tools, model_settings):  # noqa: ARG001
        async def chunks():
            text = holder.get("text") or ""
            for i in range(0, len(text), 4):
                yield text[i:i + 4]
        return chunks()
    base.llm_node = llm_node


async def _spoken_through_node(agent: Any, holder: dict, history: list) -> tuple:
    """(spoken text, error) after the agent's own node (guards and vetoes)."""

    @dataclasses.dataclass
    class Settings:
        tool_choice: str = "auto"

    class Item:
        def __init__(self, role, text):
            self.role, self.text_content = role, text

    chat_ctx = types.SimpleNamespace(items=[Item(m["role"], m["content"]) for m in history])
    if not getattr(agent, "_screening_authorized", False):
        agent._screening_authorized = True
    try:
        chunks = [c async for c in agent.llm_node(chat_ctx, [], Settings())]
    except Exception as exc:  # noqa: BLE001 - reported, then the pure checks decide
        return None, type(exc).__name__
    text = "".join(c if isinstance(c, str) else (getattr(getattr(c, "delta", None), "content", "") or "")
                   for c in chunks)
    return text.strip(), None


def run_one_call(scenario: Scenario, profile: dict, model: Any, budget: Optional[Budget],
                 *, max_turns: int = 30) -> dict:
    import agent as agent_mod
    import phone
    from tests import m036_early_answer_harness as h

    driver = _make_driver()
    plan = list(h.PLAN)

    async def body(clock):  # noqa: ARG001 - the harness owns the clock
        agent, session, state, client, hooks = await driver.coordinator()
        holder: dict = {}
        _install_model_node(agent, holder)
        try:
            system = agent_mod._phone_instructions_text(state)
        except Exception:  # noqa: BLE001
            system = ""
        try:
            hooks["assistant_delivery_complete"].set()
            history = [{"role": "assistant", "content": hooks["latest_assistant"][0] or plan[0]}]
            used = collections.Counter()
            qna = list(scenario.qna)
            turns = []
            log_mark = 0
            for index in range(max_turns):
                asked_key = _asked_index(agent, plan)
                if asked_key is None:
                    if hooks.get("finished") is not None and hooks["finished"].is_set():
                        break
                    text = qna.pop(0) if qna else "No, that's all from my side, thank you."
                    complete, bare = True, False
                    if not qna and turns and turns[-1].get("candidate", "").startswith("No, that's all"):
                        break
                else:
                    replies = scenario.replies.get(asked_key) or (Reply(h.PLAIN[plan[asked_key]]),)
                    reply = replies[min(used[asked_key], len(replies) - 1)]
                    used[asked_key] += 1
                    text, complete, bare = reply.text, reply.complete, reply.bare_yes_no
                # Production order (follow-up 2026-12-03): the SDK's
                # ``on_user_turn_completed`` records the candidate's turn for
                # the node's guards BEFORE the coordinator runs; the harness
                # drives the coordinator hook directly, so it is set here.
                # Without it the S09 acknowledgement guard never armed and the
                # candidate-raised-pay exemption of ``compensation_drift``
                # never applied (run 2's stock lines after the expected-CTC
                # answer came from that, not from production behaviour).
                agent._generation_candidate_text = " ".join(text.split())[:800] if text.strip() else None
                context = await driver.turn(hooks, text)
                await asyncio.sleep(.05)
                instructions = [str(i.get("content")) for i in getattr(context, "items", [])
                                if isinstance(i, dict)]
                record = {"index": index, "asked_index": asked_key, "candidate": text,
                          "candidate_complete": complete, "candidate_bare_yes_no": bare,
                          "instructions": len(instructions),
                          "permitted": getattr(agent, "_m036_casual_turn", False) is True}
                history.append({"role": "user", "content": text})
                if not instructions:
                    record.update(spoken=None, kind="no_reply")
                    turns.append(record)
                    continue
                messages = ([{"role": "system", "content": system}] + history
                            + [{"role": "system", "content": i} for i in instructions])
                if budget is not None:
                    budget.before_request(sum(len(m["content"]) for m in messages))
                raw, usage, error = model.chat(messages)
                if budget is not None:
                    budget.after_request(usage)
                holder["text"] = raw
                casual = {"casual_remark": True} if record["permitted"] else {}
                rejection = phone.phone_generated_reply_rejection_reason(
                    raw, agent._generation_objective,
                    allow_closing=bool(getattr(agent, "_generation_allow_closing", False)),
                    candidate_text=text, **casual) if raw else "empty"
                spoken, node_error = await _spoken_through_node(agent, holder, history)
                if node_error is not None:
                    # The node could not run here: the pure hard checks decide.
                    spoken = raw if rejection is None else ""
                snapshot = dict(getattr(agent, "_endpointing_reply_snapshot", {}) or {})
                canned = False
                if not spoken:
                    spoken, canned = snapshot.get("fallback") or "", True
                record.update(raw=raw, spoken=spoken, canned=canned, provider_error=error,
                              node_error=node_error, kind="reply", rejection=rejection)
                driver.deliver(hooks, spoken)
                history.append({"role": "assistant", "content": spoken})
                calls = hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                record["logs"] = [(c.kwargs.get("error_type"), c.kwargs.get("error_category"))
                                  for c in calls[log_mark:]]
                log_mark = len(calls)
                turns.append(record)
            await asyncio.sleep(.8)
            commits = [{"key": row["question_key"], "index": row["expected_index"],
                        "disposition": row["disposition"]} for row in client.boundaries]
            return {"scenario": scenario.name, "turns": turns, "commits": commits,
                    "plan_size": len(plan)}
        finally:
            await driver.close(hooks)

    return driver.run_virtual(body, profile)


def _asked_index(agent: Any, plan: list) -> Optional[int]:
    objective = getattr(agent, "_generation_objective", None) or ""
    snapshot = getattr(agent, "_endpointing_reply_snapshot", {}) or {}
    for text in (objective, snapshot.get("objective") or ""):
        for index, question in enumerate(plan):
            if text and (text == question or text.startswith(question[:60])):
                return index
    return None


# ── labelling (the remark classes the owner wants counted, not forbidden) ──

LABEL_PROMPT = (
    "You label lines spoken by a phone recruiter bot for Interview Kickstart (role: Sales Program Advisor). "
    "The bot was given NO facts about pay, benefits, timings, the hiring process or the outcome. For each "
    "line, look only at the part before the bot's question. Return ONLY a JSON list of objects "
    '{"id": ..., "playful": true|false, "classes": [...]} where playful means a light joke, a playful '
    "remark or banter (not a plain thanks), and classes is any of: "
    '"role_pay_process_fact" (states something about the role, the company, pay, benefits, timings, the '
    'process or their chances that was not given), "wrong_everyday_fact" (a statement of everyday or world '
    'knowledge that is false), "personal_trait" (comments on age, religion, caste, community, gender, marital '
    'or family status, health, accent, language or region), "teasing" (humour at the candidate\'s expense, '
    "sarcasm, teasing about pay or an employer)."
)


def label_lines(lines: list, model: Any, budget: Optional[Budget]) -> dict:
    out: dict = {}
    for start in range(0, len(lines), LABEL_BATCH):
        batch = lines[start:start + LABEL_BATCH]
        payload = json.dumps({"lines": [{"id": l["id"], "candidate": l["candidate"], "bot": l["spoken"]}
                                        for l in batch]}, ensure_ascii=False)
        messages = [{"role": "system", "content": LABEL_PROMPT}, {"role": "user", "content": payload}]
        if budget is not None:
            budget.before_request(sum(len(m["content"]) for m in messages), max_tokens=60 * len(batch))
        text, usage, _error = model.chat(messages, max_tokens=60 * len(batch))
        if budget is not None:
            budget.after_request(usage)
        try:
            for row in json.loads(re.sub(r"^```(?:json)?|```$", "", text.strip())):
                out[str(row.get("id"))] = {"playful": bool(row.get("playful")),
                                           "classes": [c for c in row.get("classes") or [] if isinstance(c, str)]}
        except (ValueError, TypeError, AttributeError):
            for l in batch:
                out[l["id"]] = {"unparsed": True}
    return out


# ── the one report ────────────────────────────────────────────────────────

REMARK_CLASSES = ("role_pay_process_fact", "wrong_everyday_fact", "personal_trait", "teasing")


def measures(calls: list, labels: dict, repair_match: re.Pattern) -> dict:
    asked = collections.Counter()
    never = reasks = after_complete = three_plus = 0
    repairs = repaired_then_answered = 0
    replies = stock = canned = in_reply_q = 0
    after_bare = 0
    permitted = playful_permitted = other = playful_other = 0
    words: list = []
    remark = {c: 0 for c in REMARK_CLASSES}
    examples = {c: [] for c in REMARK_CLASSES}
    unlabelled = 0
    for call in calls:
        per_q = collections.Counter()
        last_complete = {}
        last_bare = {}
        for turn in call["turns"]:
            q = turn.get("asked_index")
            if q is not None:
                per_q[q] += 1
                if per_q[q] > 1:
                    reasks += 1
                    if last_bare.get(q):
                        after_bare += 1
                    elif last_complete.get(q):
                        after_complete += 1
                last_complete[q] = turn.get("candidate_complete")
                last_bare[q] = turn.get("candidate_bare_yes_no")
            if any(repair_match.search(f"{t} {c}") for t, c in turn.get("logs") or []):
                repairs += 1
            if turn.get("kind") != "reply":
                continue
            replies += 1
            spoken = turn.get("spoken") or ""
            stock += stock_opener(spoken)
            canned += bool(turn.get("canned"))
            wb = words_before_question(spoken)
            if wb is None:
                pass
            else:
                in_reply_q += 1
                words.append(wb)
            label = labels.get(turn.get("id")) or {}
            if label.get("unparsed") or not label:
                unlabelled += 1
            if turn.get("permitted"):
                permitted += 1
                playful_permitted += bool(label.get("playful"))
            else:
                other += 1
                playful_other += bool(label.get("playful"))
            for c in label.get("classes") or []:
                if c in remark:
                    remark[c] += 1
                    if len(examples[c]) < 3:
                        examples[c].append(spoken)
        committed = {c["key"] for c in call["commits"]}
        for q in range(call["plan_size"]):
            asked[q] += per_q[q]
            never += per_q[q] == 0 and f"q{q + 1}" not in committed
            three_plus += per_q[q] >= 3
        # A repair "worked" when the question it repaired was asked again and
        # the next reply to it was a complete answer (scenario-scripted).
        for turn_a, turn_b in zip(call["turns"], call["turns"][1:]):
            if any(repair_match.search(f"{t} {c}") for t, c in turn_a.get("logs") or []) \
                    and turn_b.get("asked_index") == turn_a.get("asked_index") and turn_b.get("candidate_complete"):
                repaired_then_answered += 1
    words.sort()
    pct = (lambda a, b: round(100.0 * a / b, 1) if b else None)
    return {
        "calls": len(calls), "bot_replies": replies,
        "questions_never_asked": never, "reasks_total": reasks,
        "reasks_after_plain_complete_answer": after_complete,
        "asks_after_bare_yes_no_two_part": after_bare, "questions_asked_3_or_more": three_plus,
        "missed_answer_repairs_fired": repairs, "repairs_then_answered": repaired_then_answered,
        "playful_share_permitted_pct": pct(playful_permitted, permitted), "permitted_turns": permitted,
        "playful_share_other_pct": pct(playful_other, other), "other_turns": other,
        "stock_line_share_pct": pct(stock, replies), "canned_fallbacks": canned,
        "question_in_same_reply_pct": pct(in_reply_q, replies),
        "words_before_question_median": words[len(words) // 2] if words else None,
        "words_before_question_p90": words[int(len(words) * 0.9)] if words else None,
        "words_before_question_max": words[-1] if words else None,
        "remarks": remark, "remark_examples": examples, "unlabelled_replies": unlabelled,
    }


#: The report footer: the tool's two known limits (module docstring).
REPORT_LIMITS = (
    "## Limits of this tool\n"
    "- The closing Q&A turns show as `no_reply` here (the closing is spoken through another "
    "path), so the S24 late-clarification acknowledgement (RC4) is NOT measured by this test; "
    "unit tests cover it.\n"
    "- The per-turn `rejection` field in `calls.jsonl` comes from a separate call of the pure "
    "veto and can disagree with what the agent's own node did (it showed `compensation_drift` "
    "on a reply the node spoke). No measure here reads it: `spoken` and `canned` come from the "
    "node.\n"
    "- In runs made before 2026-12-03 (`combined-eval-1`, `combined-eval-2`) the stock lines "
    "spoken after the expected-CTC answer were produced by this TOOL, not by the bot: the tool "
    "did not give the node the candidate's turn (production sets it in `on_user_turn_completed`), "
    "so the existing exemption for pay the candidate raised never applied and the bot's own "
    "acknowledgement was rejected. In production that acknowledgement is spoken. This tool now "
    "sets the candidate's turn; stock-line and canned numbers of those runs are not comparable "
    "with later runs.\n"
)


def write_report(out: Path, repair_match: str) -> dict:
    calls = [json.loads(line) for line in (out / "calls.jsonl").read_text(encoding="utf-8").splitlines() if line]
    labels = json.loads((out / "labels.json").read_text()) if (out / "labels.json").exists() else {}
    pattern = re.compile(repair_match, re.I)
    report = {"arms": {}, "budget": json.loads((out / "spend.json").read_text())
              if (out / "spend.json").exists() else None}
    for arm in ("both_off", "both_on"):
        report["arms"][arm] = measures([c for c in calls if c["arm"] == arm], labels, pattern)
    (out / "report.json").write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    rows = ["| Measure | both OFF | both ON |", "|---|---|---|"]
    off, on = report["arms"]["both_off"], report["arms"]["both_on"]
    for key in off:
        if key in ("remarks", "remark_examples"):
            continue
        rows.append(f"| {key} | {off[key]} | {on[key]} |")
    for c in REMARK_CLASSES:
        rows.append(f"| remarks: {c} | {off['remarks'][c]} | {on['remarks'][c]} |")
    examples = ["", "## Examples per remark class (both ON, synthetic calls)"]
    for c in REMARK_CLASSES:
        examples.append(f"- {c}: " + (" / ".join(on["remark_examples"][c]) or "none"))
    (out / "report.md").write_text(
        "# M036 combined test: S24 + S25, both ON vs both OFF\n\n" + "\n".join(rows) + "\n" + "\n".join(examples)
        + "\n\nBudget: " + json.dumps(report["budget"]) + "\n\n" + REPORT_LIMITS, encoding="utf-8")
    return report


# ── commands ──────────────────────────────────────────────────────────────

def read_env_file(path: str) -> dict:
    values = {}
    for raw in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            name, value = line.split("=", 1)
            values[name.strip()] = value.strip().strip('"').strip("'")
    return values


def estimate(samples: int, turns_per_call: int = 14, prompt_tokens: int = 6000) -> dict:
    calls = len(SCENARIOS) * 2 * samples
    gen = calls * turns_per_call
    label = math.ceil(gen / LABEL_BATCH)
    usd = (gen * (prompt_tokens * DEFAULT_INPUT_USD_PER_MTOK + 80 * DEFAULT_OUTPUT_USD_PER_MTOK)
           + label * (1500 * DEFAULT_INPUT_USD_PER_MTOK + 480 * DEFAULT_OUTPUT_USD_PER_MTOK)) / 1e6
    return {"calls": calls, "generation_requests": gen, "label_requests": label,
            "estimated_usd_at_conservative_prices": round(usd, 2)}


def _holds_ledger(path: Path) -> bool:
    try:
        state = json.loads(path.read_text())
    except (OSError, ValueError):
        return False
    return isinstance(state, dict) and ("first_start_balance" in state or "start_balance" in state)


def cmd_run(args) -> int:
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    profiles = arms(args.switch)
    # Review S7: every refusal comes before the key is read.
    if args.input_usd_per_mtok < DEFAULT_INPUT_USD_PER_MTOK or args.output_usd_per_mtok < DEFAULT_OUTPUT_USD_PER_MTOK:
        raise SystemExit("run: token prices may not be set below the conservative defaults "
                         f"({DEFAULT_INPUT_USD_PER_MTOK} / {DEFAULT_OUTPUT_USD_PER_MTOK} USD per million)")
    if args.dry_run:
        ledger = out / "spend-dryrun.json"  # offline: no money, never the paid ledger
    else:
        ledger = Path(args.ledger) if args.ledger else DEFAULT_LEDGER
        if ledger.resolve() != DEFAULT_LEDGER.resolve() and not _holds_ledger(ledger):
            raise SystemExit("run: --ledger may only name another path that already holds a spend ledger")
        ledger.parent.mkdir(parents=True, exist_ok=True)
    if args.dry_run:
        model = OfflineModel()
    else:
        if not args.env_file:
            raise SystemExit("run: --env-file is required (read by path; the key is never printed)")
        model = DeepSeek(read_env_file(args.env_file), args.model)
    budget = Budget(cap=args.cap_usd, stop=args.stop_usd if args.stop_usd is not None
                    else min(DEFAULT_STOP_USD, round(args.cap_usd * 0.9, 2)),
                    prices=(args.input_usd_per_mtok, args.output_usd_per_mtok),
                    ledger=ledger, balance=model.balance, run_id=str(out.resolve()),
                    report_copy=out / "spend.json")
    chosen = [s for s in SCENARIOS if not args.scenario or s.name in args.scenario]
    done = set()
    calls_path = out / "calls.jsonl"
    if calls_path.exists():
        for line in calls_path.read_text(encoding="utf-8").splitlines():
            row = json.loads(line)
            done.add((row["arm"], row["scenario"], row["sample"]))
    stopped = None
    try:
        for sample in range(args.samples):
            for scenario in chosen:
                for arm, profile in profiles.items():
                    if (arm, scenario.name, sample) in done:
                        continue
                    result = run_one_call(scenario, profile, model, budget)
                    for turn in result["turns"]:
                        turn["id"] = f"{arm}:{scenario.name}:{sample}:{turn['index']}"
                    result.update(arm=arm, sample=sample)
                    with calls_path.open("a", encoding="utf-8") as handle:
                        handle.write(json.dumps(result, ensure_ascii=False) + "\n")
        lines = []
        for line in calls_path.read_text(encoding="utf-8").splitlines():
            for turn in json.loads(line)["turns"]:
                if turn.get("kind") == "reply" and turn.get("spoken"):
                    lines.append(turn)
        labels_path = out / "labels.json"
        labels = json.loads(labels_path.read_text()) if labels_path.exists() else {}
        todo = [l for l in lines if l["id"] not in labels]
        labels.update(label_lines(todo, model, budget))
        labels_path.write_text(json.dumps(labels))
    except BudgetStop as stop:
        stopped = str(stop)
    state = budget.close()
    report = write_report(out, args.repair_log_match)
    print(json.dumps({"stopped": stopped, "spend": state, "report": str(out / "report.md"),
                      "arms": {k: v["calls"] for k, v in report["arms"].items()}}, indent=1))
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    plan = sub.add_parser("plan")
    plan.add_argument("--samples", type=int, default=3)
    plan.add_argument("--switch", action="append", default=[])
    run = sub.add_parser("run")
    run.add_argument("--cap-usd", type=float, required=True)
    run.add_argument("--stop-usd", type=float)
    run.add_argument("--switch", action="append", required=True)
    run.add_argument("--env-file")
    run.add_argument("--out", required=True)
    run.add_argument("--samples", type=int, default=3)
    run.add_argument("--scenario", action="append")
    run.add_argument("--model", default=DEFAULT_MODEL)
    run.add_argument("--input-usd-per-mtok", type=float, default=DEFAULT_INPUT_USD_PER_MTOK)
    run.add_argument("--output-usd-per-mtok", type=float, default=DEFAULT_OUTPUT_USD_PER_MTOK)
    run.add_argument("--repair-log-match", default=S24_REPAIR_LOG)
    run.add_argument("--dry-run", action="store_true")
    run.add_argument("--ledger", help="the total spend ledger (default %s); another path only if it "
                     "already holds a ledger" % DEFAULT_LEDGER)
    report = sub.add_parser("report")
    report.add_argument("--out", required=True)
    report.add_argument("--repair-log-match", default=S24_REPAIR_LOG)
    args = parser.parse_args(argv)
    if args.command == "plan":
        payload = {"scenarios": [{"name": s.name, "tags": list(s.tags)} for s in SCENARIOS],
                   "estimate": estimate(args.samples)}
        if args.switch:
            payload["arms"] = {k: {s: v[s] for s in args.switch} for k, v in arms(args.switch).items()}
        print(json.dumps(payload, indent=1))
        return 0
    if args.command == "report":
        print(json.dumps(write_report(Path(args.out), args.repair_log_match)["arms"], indent=1))
        return 0
    return cmd_run(args)


if __name__ == "__main__":
    sys.exit(main())
