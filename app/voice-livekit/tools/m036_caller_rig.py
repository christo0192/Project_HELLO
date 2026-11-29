"""M036 responsive caller on the audio rig: cards, call shape and hearing. Pure Python.

Test-only. The rig (``tools.m036_live_providers``) keeps its scripted caller
by default (``--caller scripted``). With ``--caller responsive`` every
scenario, invented or a scrubbed historical call, gets a deterministic facts
card built from ITS OWN lines (zero model requests; every quote is the line
itself, so it is traceable by construction and re-verified by
``verify_card``), and the caller answers what the bot was HEARD to say:
``RigHearing`` gates the text the TTS node received by the audio that really
played (a line that never played is unheard; a cut line keeps the share of
words that played).
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from tools import m036_caller_persona as persona
from tools.m036_caller_responsive import is_request_line
from tools import m036_phone_simulator as s12
from tools.m036_simulator_audit import tokens

BOT_TURN_BASE = 200_000
#: Style overrides of named invented behaviours (design 12.7).
STYLE_OVERRIDES = {"one_word": {"verbosity": "terse"}, "over_talker": {"verbosity": "talkative"},
                   "long_monologue": {"verbosity": "talkative"}, "hinglish": {"mix": "heavy"},
                   "interrupt_every_line": {"barge_rate": {"num": 1, "den": 1, "rate": 1.0}},
                   "constant_backchannels": {"backchannel_rate": {"num": 1, "den": 1, "rate": 1.0}}}


def rig_call(scenario: Any) -> s12.SourceCall:
    """The scenario as a recorded call: the plan question is the bot turn
    before the first line of each key, lines are candidate turns with the
    ids ``Scenario.source_call`` uses (so oracle rows and facts agree)."""
    questions = tuple(s12.Question(**q) for q in scenario.questions)
    text_of = {q.key: q.text for q in questions}
    turns = _spoken_order(scenario, text_of)
    facts = []
    for i, line in enumerate(scenario.lines):
        turn_id = line.source_turn or i + 1
        interrupted = getattr(line.behaviour, "barge_offset", None) is not None
        row = next(r for r in turns if r["speaker"] == "candidate" and r["i"] == turn_id)
        position = turns.index(row)
        follows = position > 0 and turns[position - 1]["speaker"] == "candidate"
        facts.append(s12.SourceFact(line.question_key, line.text, turn_id, False, interrupted, 0, follows))
    return s12.SourceCall(scenario.name, scenario.source_sha256 or scenario.digest(), questions, tuple(facts),
                          tuple(getattr(scenario, "limitations", ()) or ()), historical_turns=tuple(turns),
                          role_title=None)

def _spoken_order(scenario, text_of) -> list[dict]:
    rows, last_key, bot_index = [], object(), 0
    for i, line in enumerate(scenario.lines):
        if line.question_key != last_key and line.question_key is not None:
            bot_index += 1
            rows.append({"i": BOT_TURN_BASE + bot_index, "speaker": "bot", "gate": False,
                         "text": text_of.get(line.question_key, "")})
        rows.append({"i": line.source_turn or i + 1, "speaker": "candidate", "gate": False, "text": line.text})
        last_key = line.question_key
    return rows


def invented_card(scenario: Any) -> dict:
    """A deterministic, verified card from the scenario's own lines."""
    call = rig_call(scenario)
    keys = persona.slot_keys(call)
    slot_of_key = {v: k for k, v in keys.items() if k not in persona.SLOT_ALIASES}
    facts, answers, seen = [], {}, set()
    for fact in call.facts:
        if fact.question_key is None or not fact.text.strip() or is_request_line(fact.text):
            # A repeat or presence request is never a fact or an answer point
            # (review M-10): the persona would otherwise say it as an answer.
            continue
        quote = " ".join(fact.text.split()[:persona.MAX_QUOTE_WORDS])
        words = tokens(quote)
        if not words:
            continue
        slot = slot_of_key.get(fact.question_key)
        if slot and slot not in seen:
            seen.add(slot)
            facts.append({"id": f"F{len(facts) + 1}", "slot": slot, "value": quote,
                          "evidence": [{"turn": fact.turn_id, "quote": quote}]})
        answers.setdefault(fact.question_key, {"points": []})["points"].append(
            {"id": f"A{fact.turn_id}", "evidence": [{"turn": fact.turn_id, "quote": quote}]})
    style = persona.measure_style(call)
    style.update(STYLE_OVERRIDES.get(scenario.name, {}))
    card = {"schema": persona.CARD_SCHEMA, "source_id": call.source_id, "source_sha256": call.source_sha256,
            "extraction": {"status": "deterministic_rig", "model": None, "prompt_version": None},
            "facts": facts, "answers": answers, "asked": [],
            # The rig gate is the synthetic consent line (unchanged, design 12.10).
            "consent": {"value": "absent", "evidence": []},
            "callback": _terminal(call, scenario, ("call me back", "call back", "busy")),
            "withdrawal": _terminal(call, scenario, ("withdraw", "stop calling", "not interested"),
                                    field_name="withdrew"),
            "style": style}
    verified, _ = persona.verify_card(card, call)
    verified["style"] = style
    return verified


def _terminal(call, scenario, cues, *, field_name="asked") -> dict:
    """A terminal line (callback / withdrawal) with its own words as evidence."""
    for fact, line in zip(call.facts, scenario.lines):
        low = line.text.lower()
        if getattr(line, "role", "") == "terminal" and any(c in low for c in cues):
            quote = " ".join(line.text.split()[:persona.MAX_QUOTE_WORDS])
            return {field_name: True, **({"when": None} if field_name == "asked" else {}),
                    "evidence": [{"turn": fact.turn_id, "quote": quote}]}
    return {field_name: False, **({"when": None} if field_name == "asked" else {}), "evidence": []}


class RigHearing:
    """What the caller heard: TTS-node text gated by the audio that played."""

    def __init__(self) -> None:
        self.speeches: list[dict] = []

    def start(self, at: float) -> dict:
        speech = {"t": at, "text": [], "synth_sec": 0.0, "first_audio": None}
        self.speeches.append(speech)
        return speech

    @staticmethod
    def add_text(speech: dict, chunk: str) -> None:
        speech["text"].append(chunk or "")

    @staticmethod
    def add_audio(speech: dict, seconds: float, at: float) -> None:
        if speech["first_audio"] is None:
            speech["first_audio"] = at
        speech["synth_sec"] += seconds

    def heard_since(self, since: float, segments: list[dict], *, rate: int, playing: dict | None = None) -> dict:
        """``segments``: played output segments (``start``, ``pcm``). Every
        speech started at or after ``since`` is matched to the segments that
        began during it; its words are kept in the share that played."""
        chosen = [s for s in self.speeches if s["t"] >= since]
        heard, full, lost = [], [], False
        for index, speech in enumerate(chosen):
            text = " ".join("".join(speech["text"]).split())
            if not text:
                continue
            full.append(text)
            begin = speech["first_audio"]
            end = chosen[index + 1]["first_audio"] if index + 1 < len(chosen) and chosen[index + 1]["first_audio"] \
                else float("inf")
            played = 0.0
            if begin is not None:
                for seg in segments:
                    if seg.get("start") is not None and begin - 0.05 <= seg["start"] < end:
                        played += len(seg.get("pcm") or b"") / (2 * rate)
                if playing and playing.get("start") is not None and begin - 0.05 <= playing["start"] < end:
                    played += playing.get("seconds", 0.0)
            # No synthesized audio at all (a TTS error) is nothing heard.
            share = 0.0 if speech["synth_sec"] <= 0 else min(1.0, played / speech["synth_sec"])
            words = text.split()
            keep = len(words) if share >= 0.97 else int(len(words) * share)
            if keep < len(words):
                lost = True
            if keep:
                heard.append(" ".join(words[:keep]))
        return {"heard": " ".join(heard), "full": " ".join(full), "lost": lost}


def rig_responsive_audit(script: Any, *, call: Any, boundaries: list[dict], trace: list[dict] | None = None) -> dict:
    """The responsive audit on a rig run (review M-10): the rig's own
    boundaries are the ledger (a boundary's candidate text is the persisted
    evidence; the rig has no separate transcript-item store), and the trace
    is the caller's spoken lines with the bot words heard before each."""
    from tools import m036_caller_audit as caudit
    ledger_boundaries, items = [], []
    for b in boundaries or []:
        turns = b.get("turns") or [{"speaker": "candidate", "text": b.get("answer_text", "")}]
        turns = [t for t in turns if t.get("speaker") != "candidate" or (t.get("text") or "").strip()]
        ledger_boundaries.append({"question_key": b.get("question_key"),
                                  "covered_question_keys": list(b.get("covered_question_keys") or ()),
                                  "turns": turns})
        items += [{"speaker": "candidate", "text": t.get("text", "")} for t in turns
                  if t.get("speaker") == "candidate"]
    if trace is None:
        trace = [{"kind": "candidate", "phase": "screening", **line} for line in script.lines
                 if (line.get("text") or "").strip()]
    return caudit.audit_responsive(call, trace=trace, ledger={"items": items, "boundaries": ledger_boundaries},
                                   lines=script.lines, accounted=script.accounted, journal=script.journal,
                                   summary=script.summary(), card=script.card, table=script.table)


def rig_cards(args) -> int:
    """CLI ``rig-cards``: write the deterministic card of every rig scenario."""
    from tools import m036_live_scenarios as scenarios
    root = Path(args.persona_dir).resolve()
    if s12._inside_repository(root):
        raise s12.CorpusError("rig cards stay outside the repository")
    out = root / "rig"
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    for scenario in scenarios.load(args.scenario_dir or "invented"):
        card = invented_card(scenario)
        (out / f"{scenario.name}.json").write_text(json.dumps(card, ensure_ascii=False, indent=1), encoding="utf-8")
        rows.append({"facts": len(card["facts"]), "dropped": card["verification"]["facts_dropped"]})
    print(json.dumps({"scenarios": len(rows), "facts": sum(r["facts"] for r in rows),
                      "dropped": sum(r["dropped"] for r in rows)}))
    return 0
