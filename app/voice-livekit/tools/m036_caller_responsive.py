"""M036 responsive caller: the recorded candidate, answering the bot that is actually there.

Test-only. ``ResponsiveCandidateScript`` replaces ``CandidateScript`` ONLY when
``--caller responsive`` is chosen (the default recorded replay is untouched).
For every bot turn it decides, from what the candidate HEARD, whether the
recorded next line is still a valid reply. If yes, the recorded line is played
unchanged. If not, a reply is generated from the call's verified facts card in
the candidate's manner (templates, the candidate's own words, card quotes, then
a guarded model line). Recorded lines the bot no longer needs are marked "not
needed" with a reason that the audit re-checks against the final ledger.

Fairness: no input names or depends on the arm; draws are seeded by situation;
both arms use the same card and seed; every decision is journalled.

Behaviour rules the design challenge made binding:
- M2: an unheard or cut question gets a repeat request, never an answer.
- M3: a re-ask of an answered key gets "like I said", then an objection, then
  an annoyed hang-up (a bot failure); the caller never declines an answered key.
- M4: a generation cap caused by bot re-asks/presence/repair on answered keys
  is the bot's failure (``caller_exhausted_by_bot_loop``), not an invalid run.
- M5: a passed recorded line that still carries an undelivered fact is said
  as a late addition; a second one is ``passed_with_missing_fact``.
"""
from __future__ import annotations

from typing import Any

from tools import m036_caller_generate as gen
from tools import m036_caller_persona as persona
from tools import m036_caller_validity as val
import re

from tools.m036_simulator_audit import (SHORT_ANSWER_WORDS, is_control_utterance, is_pure_control_utterance,
                                        number_values, tokens)

RESPONSIVE_VERSION = "responsive-v2"
DEFAULT_LIMITS = {"max_generated": 12, "max_requests": 16, "per_key": 3}
#: Re-asks of an answered key the caller tolerates before objecting / leaving
#: (fixed and documented: the corpus has too few cases to measure tolerance).
PATIENCE = {"terse": 2, "brief": 3, "normal": 3, "talkative": 3}
HANG_UP = ("hang_up_source_exhausted", "hang_up_caller_lost_patience", "hang_up_caller_generation_cap",
           "hang_up_caller_exhausted_by_bot_loop")


_ACK_ONLY = frozenset("yes yeah yep ok okay alright right sure hmm mm haan ji achha accha fine good great so um uh".split())
_REQUEST = re.compile(r"\b(?:can|could|shall|may) (?:we|you|i) (?:connect|call|talk|speak|come|repeat|say)|"
                      r"\bcall (?:me )?(?:back|later)\b|\bcome again\b|\brepeat\b|\bpardon\b", re.I)


def is_answer_content(text: str) -> bool:
    """A line that answers: not a control or repeat request, not the
    candidate's own question, not a bare acknowledgement."""
    words = tokens(text)
    if not words or is_pure_control_utterance(text) or is_control_utterance(text):
        return False
    if set(words) <= _ACK_ONLY:
        return False
    stripped = (text or "").strip()
    if stripped.endswith("?") and not number_values(stripped):
        return False
    if _REQUEST.search(stripped) and len(words) <= 12 and not number_values(stripped):
        return False
    return True


def is_request_line(text: str) -> bool:
    """A repeat, presence or line request: control, never answer content
    (wider than the pure-control vocabulary: "sorry, I missed you there, come
    again?" is one; review M-3)."""
    stripped = (text or "").strip()
    if not stripped:
        return False
    if is_pure_control_utterance(stripped):
        return True
    if is_answer_content(stripped) or number_values(stripped):
        return False
    return bool(is_control_utterance(stripped) or _REQUEST.search(stripped))


def ledger_justifies(text: str, stored: str) -> bool:
    """A recorded line is already on the server: its own words as a run, or
    its numbers and negotiable cues, are in the stored candidate text. The
    card plays no part (review M-6)."""
    if not (stored or "").strip():
        return False
    want, have = tokens(text), tokens(stored)
    if want and any(have[i:i + len(want)] == want for i in range(len(have) - len(want) + 1)):
        return True
    nums = number_values(text)
    if nums and nums <= number_values(stored):
        cues = {m.group(0).lower() for m in val.NEGOTIABLE_CUE.finditer(text)}
        return all(c in stored.lower() for c in cues)
    return False


_YES_NO_QUESTION = re.compile(r"^(?:and |so |okay,? |also |now )*(?:are|is|do|does|did|can|could|would|will|have|"
                              r"has|were|was|shall|should)\b", re.I)
#: A yes/no clause addressed to the candidate inside a longer question ("what
#: is your notice, and would you be able to start by the 10th?"); a polite
#: request ("could you tell me ...") is no yes/no question.
_YES_NO_CLAUSE = re.compile(r"\b(?:would|could|can|will|are|do|did|have|were) you\b(?! (?:please )?(?:tell|share|walk|"
                            r"describe|explain|give|let|say|repeat))", re.I)
_BARE_YES = _ACK_ONLY | frozenset("yup definitely possible haan ha".split())


class ResponsiveCandidateScript:
    """The responsive caller for one call. ``respond`` is the only entry."""

    responsive = True

    def __init__(self, call: Any, *, card: dict, seed: int, backend: Any = None, limits: dict | None = None,
                 table: dict | None = None, judge: bool = True) -> None:
        self.call, self.card, self.seed = call, card, seed
        self.backend = backend
        self.judge = judge and backend is not None
        self.limits = {**DEFAULT_LIMITS, **(limits or {})}
        self.table = table or {}
        self.facts = list(call.facts)
        self.index = 0
        self.used_ids: set[int] = set()
        self.lines: list[dict] = []
        self.accounted: list[dict] = []
        self.journal: list[dict] = []
        self.keys = tuple(q.key for q in call.questions)
        self.rank = {k: i for i, k in enumerate(self.keys)}
        self.plan_text = tuple((q.key, q.text) for q in call.questions)
        self.question = dict(self.plan_text)
        self.slot_keys = persona.slot_keys(call)
        self.slot_of_key = {v: k for k, v in self.slot_keys.items() if k not in persona.SLOT_ALIASES}
        self.ctx = val.recorded_context(call, self.table, self.slot_keys)
        #: Source turns really played (a card quote citing one is said).
        self.played_ids: set[int] = set()
        #: Follow-up facets the bot already asked per key (asked again: a re-ask).
        self.asked_facets: dict[str, set[str]] = {}
        self.style = card.get("style") or persona.measure_style(call)
        self.mix = self.style.get("mix", "none")
        self.done: set[int] = set()
        self.delivered_by_key: dict[str, list[str]] = {}
        #: Delivered lines that ANSWER a key (no question, request or bare ack).
        self.answers_by_key: dict[str, list[str]] = {}
        self.content_keys: set[str] = set()
        self.reasks: dict[str, int] = {}
        self.late_done: set[str] = set()
        self.generated = 0
        self.generated_per_key: dict[str, int] = {}
        self.loop_generated = 0
        self.pending: list[dict] = []
        self.close_replies = 0
        self.gate_repeats = 0
        self.last_gate_text: str | None = None
        self.occurrence: dict[str, int] = {}
        self.counters = {"bot_reask_after_answer": {}, "bot_repair_after_answer": {}, "bot_sayback_unsupported": 0,
                         "bot_text_objective_mismatch": 0, "secondary_objective_mismatch": 0,
                         "repeat_after_caller_request": 0, "unheard_repairs": 0, "presence_after_content": 0, "bot_multi_question_turns": 0,
                         "caller_objections": 0, "caller_lost_patience": 0, "late_additions": 0,
                         "barge_deferred": 0, "judge_calls": 0, "guard_rejections": {}, "cap": None}
        self.hangup: str | None = None

    # ── compatibility shims read by drive() ──────────────────────────────
    def _advance(self) -> None:
        while self.index < len(self.facts) and self.facts[self.index].turn_id in self.done:
            self.index += 1

    def peek(self):
        self._advance()
        return self.facts[self.index] if self.index < len(self.facts) else None

    def remaining(self) -> int:
        self._advance()
        return sum(f.turn_id not in self.done for f in self.facts[self.index:])

    def account_passed_questions(self, current_key, keys) -> None:
        """Passing is decided per bot turn in ``respond`` (with the reason)."""
        return None

    def account_gate_leftovers(self) -> None:
        while True:
            head = self.peek()
            if head is None or not head.gate:
                return
            self._not_needed(head, "gate_concluded_earlier_in_simulation", record_reason=True)

    def barge_ok(self, server_key: str | None) -> bool:
        """Text-free barge rule: the next recorded line was spoken over the bot
        AND belongs to the key the server is on now."""
        head = self.peek()
        if self.pending or head is None or head.gate or not head.interrupted:
            return False
        return head.question_key is not None and head.question_key == server_key

    def has_pending(self) -> bool:
        return bool(self.pending)

    # ── bookkeeping ──────────────────────────────────────────────────────
    def _rng(self, purpose: str, situation: str):
        return gen.draw(self.seed, self.call.source_id, purpose, situation)

    def _occ(self, name: str) -> int:
        self.occurrence[name] = self.occurrence.get(name, 0) + 1
        return self.occurrence[name]

    def _not_needed(self, fact, reason: str, *, record_reason: bool = False, evidence: dict | None = None) -> None:
        self.done.add(fact.turn_id)
        self.accounted.append({"source_turn_id": fact.turn_id,
                               "reason": reason if record_reason else f"not_needed:{reason}",
                               **({"evidence": evidence} if evidence else {})})

    def _line(self, text, ids, provenance, fact, **extra) -> dict:
        row = {"text": text, "source_turn_ids": list(ids), "provenance": provenance,
               "question_key_source": fact.question_key if fact else None,
               "interrupts_bot": bool(fact and fact.interrupted),
               "continues_candidate": bool(fact and fact.follows_candidate), **extra}
        self.lines.append(row)
        return row

    def _recorded(self, facts: list, reason: str, *, prefix: str = "", provenance: str = "historical_verbatim",
                  answer_key: str | None = None) -> dict:
        for fact in facts:
            self.done.add(fact.turn_id)
            self.played_ids.add(fact.turn_id)
        text = gen.join_lead(prefix, " ".join(f.text for f in facts)) if prefix else " ".join(f.text for f in facts)
        head = facts[0]
        key = answer_key or head.question_key
        if key is not None and not head.gate:
            self.delivered_by_key.setdefault(key, []).append(" ".join(f.text for f in facts))
            answers = [f.text for f in facts if self._line_answers_key(f, key)]
            if answers:
                self.content_keys.add(key)
                self.answers_by_key.setdefault(key, []).append(" ".join(answers))
        if head.gate:
            self.last_gate_text = head.text
        return self._line(text, [f.turn_id for f in facts], provenance, head, line_state="recorded",
                          generated_kind=None, answer_key=key, prefix=prefix or None, decision_reason=reason)

    def _generated(self, text: str, kind: str, reason: str, *, answer_key: str | None = None,
                   fact_ids: list | None = None, source_ids: list | None = None, loop: bool = False,
                   content: bool = False) -> dict:
        self.generated += 1
        if answer_key is not None:
            self.generated_per_key[answer_key] = self.generated_per_key.get(answer_key, 0) + 1
            if content:
                self.delivered_by_key.setdefault(answer_key, []).append(text)
                self.content_keys.add(answer_key)
                self.answers_by_key.setdefault(answer_key, []).append(text)
        if loop:
            self.loop_generated += 1
        return self._line(text, list(source_ids or []), f"generated_{kind}", None, line_state="generated",
                          generated_kind=kind, answer_key=answer_key, card_fact_ids=list(fact_ids or []),
                          prefix=None, decision_reason=reason, loop_reply=loop)

    def _silence(self, provenance: str, reason: str) -> dict:
        return self._line("", [], provenance, None, line_state="silence", decision_reason=reason)

    # ── facts the persona can state ──────────────────────────────────────
    def _key_quotes(self, key: str | None) -> list[tuple[str, str, int]]:
        """(fact id, quote, turn) for a key, in turn order."""
        out = []
        for fact in persona.facts_for_key(self.card, key):
            for ev in fact.get("evidence") or []:
                out.append((fact["id"], ev["quote"], ev["turn"]))
        foreign = self._foreign_turns(key)
        for point in (self.card.get("answers") or {}).get(key or "", {}).get("points") or []:
            for ev in point.get("evidence") or []:
                if ev["turn"] not in foreign:
                    out.append((point["id"], ev["quote"], ev["turn"]))
        seen, unique = set(), []
        for fid, quote, turn in sorted(out, key=lambda r: r[2]):
            norm = " ".join(tokens(quote))
            if norm not in seen:
                seen.add(norm)
                unique.append((fid, quote, turn))
        return unique

    def _delivered_text(self, key: str | None) -> str:
        return " ".join(self.delivered_by_key.get(key or "", []))

    def _undelivered_quotes(self, key: str | None) -> list[tuple[str, str, int]]:
        """Card quotes of ``key`` not yet said in this run. Key-scoped (review
        M-4): a quote is said when its own source turn was played, or its
        words are in a line delivered FOR THIS KEY; a number that happens to
        be in another key's line never counts."""
        said = self._delivered_text(key)
        return [q for q in self._key_quotes(key) if q[2] not in self.played_ids and not val.value_in(said, q[1])]

    def _foreign_turns(self, key: str | None) -> set[int]:
        """Turns a slot fact of ANOTHER key cites and no slot fact of ``key``
        does: the candidate was answering that other question there (a
        current-pay correction under the expected-pay question)."""
        own = {ev["turn"] for f in persona.facts_for_key(self.card, key) for ev in f.get("evidence") or []}
        other = {ev["turn"] for f in self.card.get("facts") or [] if f.get("key") not in (None, key)
                 for ev in f.get("evidence") or []}
        return other - own

    def _cited_turns(self, key: str | None) -> set[int] | None:
        """Turns the card cites for ``key`` (None: the card knows nothing of it)."""
        turns = {ev["turn"] for f in persona.facts_for_key(self.card, key) for ev in f.get("evidence") or []}
        turns |= {ev["turn"] for p in (self.card.get("answers") or {}).get(key or "", {}).get("points") or []
                  for ev in p.get("evidence") or []}
        return (turns - self._foreign_turns(key)) or None

    def _line_answers_key(self, fact, key: str | None) -> bool:
        """A recorded line counts as an answer to ``key`` only if it is answer
        content AND, when the card cites turns for the key, it is one of them,
        and no other key's slot fact claims it (a misowned or bare line never
        marks a key answered; review M-3)."""
        if not is_answer_content(fact.text) or fact.turn_id in self._foreign_turns(key):
            return False
        cited = self._cited_turns(key)
        return cited is None or fact.turn_id in cited

    @staticmethod
    def _quote_fits(quote: str, intent: val.Intent | None) -> bool:
        """A bare "yes" quote only answers a yes/no question (review N3)."""
        words = set(tokens(quote))
        if words and words <= _BARE_YES:
            sentence = (intent.sentence or "").strip() if intent is not None else ""
            if _YES_NO_QUESTION.match(sentence):
                return not re.match(r"^(?:and |so |okay,? |also |now )*(?:could|can|would) you (?:please )?(?:tell|share|"
                                    r"walk|describe|explain|give|let|say|repeat)\b", sentence, re.I)
            return bool(_YES_NO_CLAUSE.search(sentence))
        return True

    def _caller_requested_repeat(self) -> bool:
        """The caller's own last line asked the bot to repeat (or checked the line)."""
        last = next((r for r in reversed(self.lines) if (r.get("text") or "").strip()), None)
        return bool(last) and (last.get("decision_reason") == "unheard_question" or is_request_line(last["text"]))

    def _missing_facets(self, intent: val.Intent, key: str) -> set[str]:
        """What a question on an answered key asks that this candidate has not
        given and the bot has not asked before (empty: a re-ask; review M-1)."""
        facets = val.asked_facets(intent.sentence, self.question.get(key, ""), slot=self.slot_of_key.get(key))
        delivered = self._delivered_text(key)
        before = self.asked_facets.get(key, set())
        return {f for f in facets if f not in before and not val.facet_satisfied(f, delivered)}

    def fact_tokens(self, fact) -> dict:
        """What a recorded line carries: its numbers, the card quotes citing
        it, its negotiable/early cues (the not-needed justification, M5)."""
        quotes = [ev["quote"] for f in self.card.get("facts") or [] for ev in f.get("evidence") or []
                  if ev.get("turn") == fact.turn_id]
        quotes += [ev["quote"] for row in (self.card.get("answers") or {}).values() for p in row.get("points") or []
                   for ev in p.get("evidence") or [] if ev.get("turn") == fact.turn_id]
        cues = sorted({m.group(0).lower() for m in val.NEGOTIABLE_CUE.finditer(fact.text)})
        return {"numbers": sorted(number_values(fact.text)), "quotes": quotes, "cues": cues}

    def carries_fact(self, fact) -> bool:
        carried = self.fact_tokens(fact)
        if carried["numbers"] or carried["quotes"] or carried["cues"]:
            return True
        words = [w for w in tokens(fact.text) if len(w) > 3]
        return not is_pure_control_utterance(fact.text) and len(words) >= 4

    def facts_filed(self, fact, server: val.ServerView) -> bool:
        text = server.text_for(fact.question_key) if fact.question_key else ""
        carried = self.fact_tokens(fact)
        if not text:
            return False
        if not set(carried["numbers"]) <= number_values(text):
            return False
        if any(not val.value_in(text, q) for q in carried["quotes"]):
            return False
        if any(c not in text.lower() for c in carried["cues"]):
            return False
        if not (carried["numbers"] or carried["quotes"] or carried["cues"]):
            # A plain sentence: its own words must be filed.
            return val.value_in(text, fact.text)
        return True

    # ── generation ───────────────────────────────────────────────────────
    def _cap_reached(self) -> str | None:
        if self.generated >= self.limits["max_generated"]:
            return "caller_exhausted_by_bot_loop" if self.loop_generated * 2 >= self.generated \
                else "caller_generation_cap"
        return None

    def _target_words(self, situation: str) -> int:
        words = self.style.get("answer_words") or {}
        low, high = int(words.get("p25") or 4), int(words.get("p75") or 12)
        rng = self._rng("target_words", situation)
        return max(3, min(80, rng.randint(min(low, high), max(low, high))))

    async def _answer(self, key: str, intent: val.Intent, turn: val.BotTurn, reason: str, *,
                      followup: bool = False) -> dict:
        """A generated answer for ``key`` from the card (never invented)."""
        situation = f"answer:{key}:{self._occ('answer:' + key)}"
        if self.generated_per_key.get(key, 0) >= self.limits["per_key"]:
            if key in self.content_keys:
                return self._generated(gen.template("nothing_more", self._rng("nothing_more", situation)),
                                       "template", reason + ":per_key_cap", answer_key=key)
            return self._generated(gen.template("decline_unknown", self._rng("decline", situation), mix=self.mix),
                                   "template", reason + ":per_key_cap", answer_key=key)
        pending = [q for q in self._undelivered_quotes(key) if self._quote_fits(q[1], intent)]
        if pending:
            # The candidate's own words for this key, not yet said in this run.
            chosen = pending[:2]
            text = " ".join(q[1] for q in chosen)
            return self._generated(text, "card_quote", reason, answer_key=key, fact_ids=[q[0] for q in chosen],
                                   source_ids=[], content=True)
        elsewhere = [q for q in self._key_quotes(key) if q[2] in self.played_ids and self._quote_fits(q[1], intent)]
        if elsewhere and key not in self.content_keys and not followup:
            # Said earlier under another question (an early answer): a person
            # says it again when asked, never "not sure".
            return self._generated(elsewhere[-1][1], "reuse", reason + ":said_under_another_question",
                                   answer_key=key, fact_ids=[elsewhere[-1][0]], content=True)
        if self.backend is not None and self.backend.requests < self.limits["max_requests"]:
            quotes = {fid: [q] for fid, q, _ in self._key_quotes(key)}
            payload = {"BOT_TURN": turn.heard[-600:], "REQUEST_KIND": intent.kind,
                       "QUESTION_TOPIC": self.question.get(key, ""),
                       "CARD_FACTS": [{"id": fid, "quote": q} for fid, q, _ in self._key_quotes(key)],
                       "ALREADY_SAID": [r["text"] for r in self.lines if r.get("text")][-3:],
                       "TARGET_WORDS": self._target_words(situation), "MIX": self.mix}
            made = await self.backend.generate(payload, cited_quotes={k: v for k, v in quotes.items()},
                                               target_words=payload["TARGET_WORDS"],
                                               recent=[r["text"] for r in self.lines if r.get("text")])
            if made["text"]:
                return self._generated(made["text"], "model", reason, answer_key=key, fact_ids=made["fact_ids"],
                                       content=made.get("kind") == "answer")
            failed = made["guard"] or "model_unavailable"
            self.counters["guard_rejections"][failed] = self.counters["guard_rejections"].get(failed, 0) + 1
        if key in self.content_keys or followup and self._delivered_text(key):
            # Never "not sure" about a key this candidate already answered (M3).
            return self._generated(gen.template("nothing_more", self._rng("nothing_more", situation)),
                                   "template", reason + ":nothing_more", answer_key=key)
        return self._generated(gen.template("decline_unknown", self._rng("decline", situation), mix=self.mix),
                               "template", reason + ":no_card_fact", answer_key=key)

    def _reuse(self, key: str, lead_kind: str | None, reason: str, *, loop: bool) -> dict:
        # Only real answer words are said again (never "can you come again?").
        said = self.answers_by_key.get(key) or []
        text = said[-1] if said else ""
        rng = self._rng("lead", f"{lead_kind}:{key}:{self._occ('lead:' + key)}")
        quotes = [q for q in self._key_quotes(key) if self._quote_fits(q[1], None)]
        if lead_kind == "already_told" and quotes:
            text = quotes[-1][1]
        if not text and quotes:
            text = quotes[-1][1]
        if not text:
            return self._generated(gen.template("nothing_more", rng), "template", reason, answer_key=key, loop=loop)
        prefix = gen.lead(lead_kind, rng) if lead_kind else ""
        return self._generated(gen.join_lead(prefix, text), "reuse", reason, answer_key=key, loop=loop,
                               fact_ids=[q[0] for q in quotes if val.value_in(text, q[1])])

    # ── the decision ─────────────────────────────────────────────────────
    async def respond(self, turn: val.BotTurn, server: val.ServerView | None = None) -> dict:
        server = server or val.ServerView()
        row = {"n": len(self.journal) + 1, "pace": turn.pace, "server_key": turn.server_key, "phase": turn.phase,
               "heard_chars": len(turn.heard), "lost_audio": turn.lost_audio,
               # Bot words only (private run outputs): the rig's in-place
               # fidelity re-reads them (review M-5/M-10).
               "heard_text_all": turn.heard[-600:]}
        line = await self._decide(turn, server, row)
        row.update(provenance=line.get("provenance"), line_state=line.get("line_state"),
                   answer_key=line.get("answer_key"), source_turn_ids=line.get("source_turn_ids"),
                   reason=line.get("decision_reason"), generated=self.generated)
        self.journal.append(row)
        cap = self._cap_reached()
        if cap and self.hangup is None and line.get("line_state") == "generated":
            self.counters["cap"] = cap
            self.hangup = cap
        return line

    async def _decide(self, turn: val.BotTurn, server: val.ServerView, row: dict) -> dict:
        if self.hangup:
            return self._silence(f"hang_up_{self.hangup}", self.hangup)
        if self.pending:
            head = self.peek()
            if (self.pending[0].get("decision_reason") == "late_addition" and head is not None
                    and head.follows_candidate and not head.gate and not self._passed_leftover(head, turn)
                    and self.lines and self.lines[-1].get("line_state") == "recorded"):
                # The reply's own recorded continuation goes first; the late
                # facts must END the merged turn (det OFF finding).
                return self._recorded([head], "split_continuation")
            line = self.pending.pop(0)
            self.lines.append(line)
            return line
        head = self.peek()
        # ── pacing: the candidate is still saying their own words ──
        if turn.pace == "barge_in":
            if head is not None and self.barge_ok(turn.server_key):
                return self._recorded([head], "barge_recorded")
            self.counters["barge_deferred"] += 1
            return {"defer": True}
        if turn.pace == "split_continuation" and head is not None and self._passed_leftover(head, turn):
            # A passed key's fact kept back when its late group was split at
            # a short fact: it waits for the bot's next turn (said straight
            # on, it would put the short fact mid-turn again).
            return self._silence("silence_no_evidence", "leftover_waits_for_bot")
        if turn.pace == "split_continuation" and head is not None and head.follows_candidate and self.lines \
                and self.lines[-1].get("line_state") == "recorded" and not (head.gate and turn.phase == "screening"):
            return self._recorded([head], "split_continuation")
        intents, signals = val.classify(turn, self.table, delivered_by_key=self.delivered_by_key,
                                        slot_keys=self.slot_keys)
        main = val.primary(intents)
        row["intents"] = [f"{i.kind}:{i.key}" if i.key else i.kind for i in intents]
        row["signals"] = sorted(k for k, v in signals.items() if v)
        if signals["text_objective_mismatch"]:
            self.counters["bot_text_objective_mismatch"] += 1
        if signals["secondary_objective_mismatch"]:
            self.counters["secondary_objective_mismatch"] += 1
        if signals["multi_question"]:
            self.counters["bot_multi_question_turns"] += 1
        row["head_available"] = head is not None and not head.gate
        row["heard_question"] = val.heard_question(intents)
        # ── M2: never answer a question that was not heard ──
        if turn.lost_audio:
            full, _ = val.classify(val.BotTurn(heard=turn.full, full=turn.full, phase=turn.phase,
                                               server_key=turn.server_key, keys=turn.keys,
                                               plan_text=turn.plan_text), self.table,
                                   delivered_by_key=self.delivered_by_key, slot_keys=self.slot_keys)
            row["full_question"] = val.heard_question(full)
            # The words themselves, so the audit can re-classify them on its
            # own (review M-2); bot text only, kept in private run outputs.
            row["heard_text"], row["full_text"] = turn.heard[-1200:], turn.full[-1200:]
            reason = val.unheard_reason(turn, intents, full)
            if reason:
                self.counters["unheard_repairs"] += 1
                row["unheard"] = reason
                rng = self._rng("repeat_request", f"unheard:{self._occ('unheard')}")
                return self._generated(gen.template("repeat_request", rng), "template", "unheard_question")
        if turn.phase == "gate":
            return self._gate(head, main, row)
        self.account_gate_leftovers()
        last = self.lines[-1] if self.lines else None
        if (main is not None and main.kind == "presence" and last and last.get("text")
                and not is_pure_control_utterance(last["text"])):
            self.counters["presence_after_content"] += 1
            row["presence_after_content"] = True
        head, late = self._pass_heads(turn, server, row)
        addition = None
        if late:
            # M5: what the candidate still had to say on a question the bot
            # moved past ("Oh, and about the earlier question, ...") is
            # registered before the reply is chosen (no double say). The reply
            # to THIS turn is spoken first and the late addition right after
            # it: STT merges the two into one turn, and the unchanged audit
            # finds a short fact only at the start or end of a turn, so the
            # late facts must end it (det OFF: a short late fact mid-turn was
            # a caller-made lost_answer).
            rng = self._rng("late", f"late:{late[0].question_key}")
            addition = self._recorded(late, "late_addition", prefix=gen.lead("late", rng))
        line = await self._screening_reply(main, intents, head, turn, server, row)
        if addition is None:
            return line
        if line.get("text") and not str(line.get("provenance", "")).startswith("hang_up_"):
            for index in range(len(self.lines) - 1, -1, -1):
                if self.lines[index] is addition:
                    del self.lines[index]
                    break
            self.pending.append(addition)
            return line
        if str(line.get("provenance", "")).startswith("hang_up_"):
            self.hangup = self.hangup or line["provenance"][len("hang_up_"):]
        return addition

    async def _screening_reply(self, main, intents, head, turn, server, row) -> dict:
        if main is None:
            if head is not None and (head.question_key == turn.server_key or head.question_key is None
                                     and turn.server_key is None):
                return self._recorded([head], "no_bot_words_head_fits")
            return self._silence("silence_no_evidence", "no_bot_words")
        return await self._screening(main, intents, head, turn, server, row)

    def _gate(self, head, main, row) -> dict:
        kind = main.kind if main else None
        if head is not None and head.gate:
            return self._recorded([head], "gate_recorded")
        rng = self._rng("gate", f"gate:{self._occ('gate')}")
        consent = (self.card.get("consent") or {}).get("value")
        if kind in {"gate_consent", "gate_reask"}:
            if consent == "granted":
                return self._generated(gen.template("consent_yes", rng, mix=self.mix), "template",
                                       "consent_reask_card_granted")
            if consent == "refused":
                quote = ((self.card.get("consent") or {}).get("evidence") or [{}])[-1].get("quote")
                if quote:
                    return self._generated(quote, "reuse", "consent_reask_card_refused")
        if kind == "gate_identity":
            return self._generated(gen.template("identity_yes", rng), "template", "identity_check")
        if self.last_gate_text and self.gate_repeats < 2:
            self.gate_repeats += 1
            return self._line(self.last_gate_text, [], "repeated_gate_evidence", None, line_state="generated",
                              generated_kind="reuse", decision_reason="gate_repeat")
        if head is not None:
            return self._recorded([head], "gate_out_of_phase", provenance="historical_verbatim_out_of_phase")
        return self._silence("silence_no_evidence", "gate_nothing_left")

    def _pass_heads(self, turn, server, row):
        """(head, late facts): recorded owned lines of questions the server
        has moved past. A pure control line is not needed; a line whose own
        words are already stored, or whose facts a covering boundary stored
        (S23), is not needed; every other one is said late (M5), never
        dropped, so the OFF arm keeps its recorded lines (challenge M8)."""
        late: list = []
        while True:
            head = self.peek()
            if head is None or head.gate or head.question_key is None:
                break
            owner = head.question_key
            current = self.rank.get(turn.server_key, len(self.keys)) if turn.server_key else len(self.keys)
            if self.rank.get(owner, -1) >= current:
                break
            if not head.text.strip() or is_pure_control_utterance(head.text):
                self._not_needed(head, "passed_control", evidence=self.fact_tokens(head))
            elif is_request_line(head.text):
                # "Sorry, come again?" about a question already gone (M-3).
                self._not_needed(head, "passed_repeat_request", evidence=self.fact_tokens(head))
            elif self._said_already(head, server):
                own = any(k == owner and t.strip() for k, t in server.boundary_text)
                self._not_needed(head, "already_stored" if own else "answered_early", evidence=self.fact_tokens(head))
            else:
                late.append(head)
                self.done.add(head.turn_id)
                if len(tokens(head.text)) <= SHORT_ANSWER_WORDS:
                    # A short fact must END the merged turn for the unchanged
                    # audit to find it: the rest of the group is said at the
                    # next bot turn.
                    break
        if late:
            self.counters["late_additions"] += 1
            self.late_done.add(late[0].question_key)
        return self._reply_head(turn), late

    def _passed_leftover(self, fact, turn) -> bool:
        if fact.gate or fact.question_key is None or not turn.server_key and turn.phase != "screening":
            return False
        current = self.rank.get(turn.server_key, len(self.keys)) if turn.server_key else len(self.keys)
        return self.rank.get(fact.question_key, -1) < current and fact.question_key in self.late_done

    def _reply_head(self, turn):
        """The first unsaid fact that is not a passed key's leftover kept for
        the next turn (a late group split at a short fact)."""
        current = self.rank.get(turn.server_key, len(self.keys)) if turn.server_key else len(self.keys)
        for fact in self.facts[self.index:]:
            if fact.turn_id in self.done:
                continue
            if not fact.gate and fact.question_key is not None and self.rank.get(fact.question_key, -1) < current:
                continue
            return fact
        return None

    def _said_already(self, fact, server: val.ServerView) -> bool:
        """The line's own words, or every fact it carries, are already in
        the stored candidate text of ITS OWN question (or one covering it)."""
        # The same ledger-only rule the audit re-checks at the end (M-6).
        return ledger_justifies(fact.text, server.text_for(fact.question_key))

    async def _screening(self, main, intents, head, turn, server, row) -> dict:
        kind, key = main.kind, main.key
        owner = head.question_key if head is not None else None
        rec = self.ctx.get(head.turn_id) if head is not None else None
        situation_rng = lambda purpose: self._rng(purpose, f"{purpose}:{key}:{self._occ(purpose + str(key))}")  # noqa: E731
        sayback = next((i for i in intents if i.kind in {"sayback", "confirm"} and i is not main), None)
        if kind == "closing":
            return self._silence("silence_after_goodbye", "bot_goodbye")
        if kind == "presence":
            return self._generated(gen.template("presence", situation_rng("presence"), mix=self.mix), "template",
                                   "presence_check", loop=bool(row.get("presence_after_content")))
        if kind in {"confirm", "sayback"}:
            if head is not None and rec and rec.recorded_primary in {"confirm", "sayback"} and \
                    (rec.recorded_key == key or owner == key):
                return self._recorded([head], "recorded_confirm_reply")
            return self._sayback_reply(main, situation_rng)
        if kind == "busy_confirm":
            if head is not None and rec and rec.recorded_primary == "busy_confirm":
                return self._recorded([head], "recorded_callback_reply")
            callback = self.card.get("callback") or {}
            if "what time" in main.sentence.lower() or "suit" in main.sentence.lower():
                # The bot asks WHEN: the candidate's own words for a time if the
                # card has them, else a vague answer (never an invented date).
                when = [ev["quote"] for ev in callback.get("evidence") or []] if callback.get("when") else []
                if when:
                    return self._generated(when[-1], "reuse", "callback_time_card")
                return self._generated(gen.template("callback_time", situation_rng("callback_time")), "template",
                                       "callback_time_vague")
            return self._generated(gen.template("callback_accept" if callback.get("asked") else "callback_decline",
                                                situation_rng("callback")), "template", "callback_offer")
        if kind == "withdrawal_confirm":
            if head is not None and rec and rec.recorded_primary == "withdrawal_confirm":
                return self._recorded([head], "recorded_withdrawal_reply")
            withdrawal = self.card.get("withdrawal") or {}
            if withdrawal.get("withdrew") and withdrawal.get("evidence"):
                return self._generated(withdrawal["evidence"][-1]["quote"], "reuse", "withdrawal_confirm_card")
            return self._generated(gen.template("withdrawal_no", situation_rng("withdrawal")), "template",
                                   "withdrawal_confirm_no")
        if kind in {"gate_consent", "gate_reask", "gate_identity", "gate_other"}:
            return self._gate(head if head is not None and head.gate else None, main, row)
        if turn.server_key is None or kind in {"qna_invite", "question"} and key is None:
            # Q&A and the epilogue: unowned recorded lines are the candidate's own questions.
            if head is not None and owner is None:
                return self._recorded([head], "qna_recorded")
            if self.close_replies < 2:
                self.close_replies += 1
                return self._generated(gen.template("close", situation_rng("close")), "template", "qna_close")
            return self._silence("hang_up_source_exhausted", "source_exhausted")
        if kind in {"go_ahead", "statement", "repair_lead", "name_confirm", "clarify"}:
            if head is not None and (owner == turn.server_key or rec and rec.continuation):
                return self._recorded([head], f"{kind}_head_continues")
            if kind == "name_confirm":
                return self._generated(gen.template("name_confirm", situation_rng("name")), "template", "name_check")
            return self._silence("silence_no_evidence", f"{kind}_waiting")
        if key is None:
            key = turn.server_key
        if sayback is not None and self._sayback_verdict(sayback) != "match":
            # A wrong or never-said value is answered FIRST, on its own; the
            # recorded line stays queued for the bot's next turn.
            return self._sayback_reply(sayback, situation_rng)
        is_repair = kind == "repair_request" or any(i.kind == "repair_lead" for i in intents)
        answered = key in self.content_keys
        if answered and not is_repair and kind in {"ask", "followup", "followup_or_ask"}:
            # Review M-1 / N1: whatever its wording, and whatever the bot
            # planned, a question on an answered key is a re-ask unless its
            # WORDS ask for a part this candidate has not given and the bot
            # has not asked before ("could you join earlier if needed?").
            missing = self._missing_facets(main, key)
            row["facets_missing"] = sorted(missing)
            if not missing:
                return await self._reask(main, key, head, rec, turn, sayback)
            self.asked_facets.setdefault(key, set()).update(missing)
            kind = "followup"
        if is_repair:
            return await self._repair(main, key, head, rec, turn)
        if kind in {"followup", "followup_or_ask"} and answered:
            if head is not None and owner == key and rec is not None:
                overlap = val.followup_overlap(main.sentence, rec.recorded_bot)
                row["followup_overlap"] = round(overlap, 3)
                if rec.recorded_primary in {"followup", "followup_or_ask", "ask", "question", "statement"} \
                        and overlap >= 0.35:
                    return self._with_sayback(self._recorded([head], "recorded_followup_reply"), sayback, key)
                if overlap >= 0.15:
                    verdict = await self._judge(head, rec, turn, key, row)
                    if verdict:
                        return self._with_sayback(self._recorded([head], "judge_same_expectation",
                                                                 provenance="historical_model_matched"),
                                                  sayback, key)
            return await self._answer(key, main, turn, "new_followup", followup=True)
        # A (first) ask of ``key``.
        if head is not None and owner == key:
            if rec and rec.control and rec.recorded_primary in {"presence", "repair_request", "confirm", "sayback"}:
                self._not_needed(head, "control_for_other_prompt")
                return await self._screening(main, intents, self.peek(), turn, server, row)
            return self._with_sayback(self._recorded([head], "recorded_answer_same_key"), sayback, key)
        if head is not None and rec and rec.control and owner is not None and owner != key:
            return await self._answer(key, main, turn, "ask_head_is_other_control")
        return self._with_sayback(await self._answer(key, main, turn, "ask_no_recorded_line"), sayback, key)

    def _with_sayback(self, line: dict, sayback: val.Intent | None, key: str | None) -> dict:
        """A matching say-back before the ask: the reply opens with a yes.
        (A mismatch was answered on its own before any reply was made.)"""
        if sayback is None or not line.get("text"):
            return line
        said_last = [r for r in self.lines[:-1] if (r.get("text") or "").strip()][-1:]
        if sayback.signal == "number_ack" and said_last and val.value_in(said_last[0]["text"], sayback.value or ""):
            # A plain acknowledgement of what was JUST said: answer on.
            return line
        rng = self._rng("sayback_yes", f"sayback:{sayback.key}:{self._occ('sayback' + str(sayback.key))}")
        line["text"] = gen.lead("sayback_yes", rng) + line["text"]
        line["prefix"] = "sayback_yes"
        line["sayback_key"] = sayback.key
        return line

    _AMBIGUOUS_WORDS = frozenset(("half", "point", "to", "between", "quarter", "around", "about", "approx",
                                  "approximately", "nearly", "range"))

    def _sayback_verdict(self, intent: val.Intent) -> str:
        """match / mismatch / not_said, against what THIS run's candidate said
        (challenge S1): never against the card alone."""
        value = intent.value or ""
        key_lines = self.delivered_by_key.get(intent.key or "", [])
        delivered = [t for lines in self.delivered_by_key.values() for t in lines]
        said = {n for t in delivered for n in number_values(t)}
        numbers = number_values(value)
        if numbers:
            if numbers <= said:
                return "match"
            if any(w in self._AMBIGUOUS_WORDS for t in [intent.sentence, *key_lines] for w in tokens(t)):
                # Fractions, ranges and unit changes ("four and a half lakhs"
                # vs "4.5 lakhs") are never auto-corrected.
                return "match"
            return "mismatch" if key_lines else "not_said"
        if any(val.value_in(d, value) for d in delivered):
            return "match"
        return "mismatch" if key_lines else "not_said"

    def _sayback_reply(self, intent: val.Intent, rng_for) -> dict:
        verdict = self._sayback_verdict(intent)
        if verdict == "not_said":
            self.counters["bot_sayback_unsupported"] += 1
            return self._generated(gen.template("not_said", rng_for("not_said")), "template",
                                   "sayback_value_never_said", answer_key=intent.key)
        if verdict == "mismatch":
            # The bot said back a value the candidate never gave: a bot fault
            # (counted) that a real person corrects with their own words.
            self.counters["bot_sayback_unsupported"] += 1
            quotes = self._key_quotes(intent.key)
            own = quotes[-1][1] if quotes else (self.delivered_by_key.get(intent.key or "") or [""])[-1]
            return self._generated(gen.template("correction", rng_for("correction"), quote=own.rstrip(".!? ")),
                                   "template", "sayback_correction", answer_key=intent.key,
                                   fact_ids=[quotes[-1][0]] if quotes else [], content=True)
        return self._generated(gen.template("confirm_yes", rng_for("confirm"), mix=self.mix), "template",
                               "sayback_confirmed", answer_key=intent.key)

    async def _reask(self, main, key, head, rec, turn, sayback) -> dict:
        """The bot asks an answered key again (no repair cue). M3 ladder."""
        if head is not None and head.question_key == key and rec is not None and rec.recorded_primary in {
                "ask", "followup_or_ask", "repair_request"}:
            # The historical bot asked again too: the recorded reply fits.
            return self._recorded([head], "recorded_reply_to_reask")
        if self._caller_requested_repeat():
            # The bot honours the caller's own repeat request (review M-3):
            # permitted, never counted; the candidate simply answers again.
            self.counters["repeat_after_caller_request"] += 1
            return self._reuse(key, None, "repeat_after_caller_request", loop=False)
        complete = not self._undelivered_quotes(key)
        counts = self.counters["bot_reask_after_answer"]
        if complete:
            counts[key] = counts.get(key, 0) + 1
        step = self.reasks[key] = self.reasks.get(key, 0) + 1
        patience = PATIENCE.get(self.style.get("verbosity", "normal"), 3)
        if not complete:
            # The delivered answer lacked a fact the candidate does know: give it.
            return await self._answer(key, main, turn, "reask_missing_fact")
        if step >= patience:
            self.counters["caller_lost_patience"] += 1
            self.hangup = "caller_lost_patience"
            return self._generated(gen.template("lost_patience", self._rng("patience", f"patience:{key}")),
                                   "template", "caller_lost_patience", answer_key=key, loop=True)
        if step == 1:
            return self._reuse(key, "like_i_said", "reask_like_i_said", loop=True)
        self.counters["caller_objections"] += 1
        return self._reuse(key, "already_told", "reask_objection", loop=True)

    async def _repair(self, main, key, head, rec, turn) -> dict:
        if head is not None and head.question_key == key and rec is not None and \
                rec.recorded_primary == "repair_request":
            return self._recorded([head], "recorded_reply_to_repair")
        if key not in self.content_keys:
            # Nothing delivered yet: the first answer still fits.
            if head is not None and head.question_key == key:
                return self._recorded([head], "repair_before_answer_head")
            return await self._answer(key, main, turn, "repair_before_answer")
        if self._caller_requested_repeat():
            self.counters["repeat_after_caller_request"] += 1
            return self._reuse(key, None, "repeat_after_caller_request", loop=False)
        if self._undelivered_quotes(key):
            # S3: the repair asks for a value the delivered words lacked.
            return await self._answer(key, main, turn, "repair_card_quote")
        # "Didn't catch that" after a complete answer: counted (review M-1).
        counts = self.counters["bot_repair_after_answer"]
        counts[key] = counts.get(key, 0) + 1
        return self._reuse(key, None, "repair_hearing_reuse", loop=True)

    async def _judge(self, head, rec, turn, key, row) -> bool | None:
        if not self.judge or self.backend.requests >= self.limits["max_requests"]:
            row["judge"] = "tie_rule"
            return head.question_key == key
        self.counters["judge_calls"] += 1
        verdict = await self.backend.same_expectation(original_bot=rec.recorded_bot, reply=head.text,
                                                      new_bot=turn.heard, question=self.question.get(key, ""))
        row["judge"] = verdict
        if verdict["verdict"] is None:
            return head.question_key == key
        return verdict["verdict"]

    def summary(self) -> dict:
        states: dict[str, int] = {}
        for line in self.lines:
            state = line.get("line_state") or "recorded"
            label = state if state != "generated" else f"generated:{line.get('generated_kind')}"
            states[label] = states.get(label, 0) + 1
        return {"states": states, "counters": self.counters, "hangup": self.hangup,
                "generated": self.generated, "loop_generated": self.loop_generated,
                "requests": getattr(self.backend, "requests", 0), "cache_hits": getattr(self.backend, "cache_hits", 0)}
