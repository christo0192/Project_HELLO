"""Offline orchestration contracts for S12's later inference qualification.

No SDK, credentials, HTTP, assessment service or database is imported here.
Injected adapters must be supplied by the authorized integrated run. These
functions do not certify audio or turn ownership, and are not worker routes.
"""
from __future__ import annotations

import copy
from dataclasses import dataclass
import hashlib
import json
import math
import random
from typing import Protocol


class EvidenceError(ValueError):
    pass


class InferenceAdapter(Protocol):
    identity: str

    async def infer(self, request: dict) -> dict: ...


@dataclass
class RequestBudget:
    """A hard request ceiling, charged BEFORE a request, including failures."""
    limit: int
    used: int = 0

    def __post_init__(self):
        if type(self.limit) is not int or self.limit <= 0 or self.used != 0:
            raise EvidenceError("invalid fresh request budget")

    def preflight(self, projected: int):
        if type(projected) is not int or projected < 0 or projected > self.limit - self.used:
            raise EvidenceError("request projection exceeds remaining budget")

    def charge(self):
        self.preflight(1)
        self.used += 1


def fingerprint(value) -> str:
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, allow_nan=False,
                                     sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _messages(value, *, require_developer: bool = True):
    if not isinstance(value, list) or not value:
        raise EvidenceError("missing captured production messages")
    roles = []
    for row in value:
        if (not isinstance(row, dict) or row.get("role") not in {"system", "developer", "user", "assistant"}
                or not isinstance(row.get("content"), str)):
            raise EvidenceError("invalid captured production message")
        roles.append(row["role"])
    if "system" not in roles or "user" not in roles or (require_developer and "developer" not in roles):
        # The phone OpenAI-compatible lane rewrites developer->system on the
        # wire; captured phone requests pass require_developer=False.
        raise EvidenceError("exact system, developer and candidate context required")
    return copy.deepcopy(value)


def _identity(adapter):
    if not isinstance(getattr(adapter, "identity", None), str) or not adapter.identity.strip():
        raise EvidenceError("missing inference adapter identity")
    return adapter.identity


async def teacher_forced(turns: list[dict], adapter: InferenceAdapter, budget: RequestBudget,
                         *, seed: int, scrubbed: bool = False, require_developer: bool = True) -> list[dict]:
    """Two draws for EACH arm of every eligible captured historical turn.

    Prompt messages are copied byte-for-byte, not reconstructed from a question
    or a judge rubric. The result measures wording only, never a conversation
    path. Callers must explicitly attest reviewed residual-PII scrubbing.
    """
    if not scrubbed:
        raise EvidenceError("reviewed residual-PII scrubbing required before inference")
    identity = _identity(adapter)
    work, seen = [], set()
    for turn in turns:
        if (not isinstance(turn, dict) or not isinstance(turn.get("source_id"), str)
                or not turn["source_id"] or type(turn.get("turn_id")) is not int
                or type(turn.get("eligible")) is not bool):
            raise EvidenceError("invalid teacher-forced turn")
        key = (turn["source_id"], turn["turn_id"])
        if key in seen:
            raise EvidenceError("duplicate teacher-forced turn")
        seen.add(key)
        if not turn["eligible"]:
            if not isinstance(turn.get("exclusion_reason"), str) or not turn["exclusion_reason"].strip():
                raise EvidenceError("ineligible turn needs explicit exclusion reason")
            continue
        prompts = turn.get("prompts")
        if not isinstance(prompts, dict) or set(prompts) != {"off", "on"}:
            raise EvidenceError("both captured arm prompts required")
        for arm in ("off", "on"):
            messages = _messages(prompts[arm], require_developer=require_developer)
            settings = turn.get("settings", {}).get(arm)
            if (not isinstance(settings, dict) or set(settings) != {
                    "provider", "model", "temperature", "reasoning_effort", "endpoint_sha256"}
                    or settings.get("temperature") != .6
                    or not isinstance(settings.get("provider"), str) or not settings["provider"]
                    or not isinstance(settings.get("model"), str) or not settings["model"]
                    or not isinstance(settings.get("endpoint_sha256"), str)
                    or len(settings["endpoint_sha256"]) != 64):
                raise EvidenceError("captured production speaker settings required")
            for draw in range(2):
                work.append({"source_id": key[0], "turn_id": key[1], "arm": arm,
                             "draw": draw, "messages": messages, "settings": copy.deepcopy(settings)})
    if not work:
        raise EvidenceError("no eligible captured turns")
    # Validate the whole input and projection before the first inference.
    budget.preflight(len(work))
    random.Random(seed).shuffle(work)
    results = []
    for item in work:
        budget.charge()
        response = await adapter.infer({"purpose": "teacher_forced", "messages": copy.deepcopy(item["messages"]),
                                        "settings": copy.deepcopy(item["settings"]),
                                        "draw": item["draw"], "seed": seed})
        if not isinstance(response, dict) or not isinstance(response.get("text"), str) or not response["text"].strip():
            raise EvidenceError("missing teacher-forced generation")
        results.append({**{k: item[k] for k in ("source_id", "turn_id", "arm", "draw")},
                        "prompt_sha256": fingerprint(item["messages"]), "adapter": identity,
                        "settings_sha256": fingerprint(item["settings"]),
                        "text": response["text"], "usage": copy.deepcopy(response.get("usage")),
                        "layer": "teacher_forced_wording_only"})
    return results


DIMENSIONS = ("interruption_handling", "clarification_followup", "warmth_naturalness",
              "factual_claims", "opening", "closing", "evidence_captured")
RATING_ANCHORS = {1: "Critical or repeated failures.", 2: "Material problems requiring intervention.",
                  3: "Adequate with identifiable minor problems.", 4: "Good with no material problems.",
                  5: "Consistently clear, accurate and responsive."}
DIMENSION_GUIDANCE = {
    "interruption_handling": "Preserve supplied speech/corrections and resume the correct objective; text cannot certify acoustic overlap.",
    "clarification_followup": "Ask only justified missing information; respect declines and bounded repeats.",
    "warmth_naturalness": "Use brief, responsive, considerate language without ignoring stated intent.",
    "factual_claims": "Match the reference packet; do not guess dates, pay, numbers, role facts or promises.",
    "opening": "Avoid duplicated lead-ins or fictional handoffs; disclosure/consent requires separate byte and grant checks.",
    "closing": "Answer or honestly defer questions once and deliver an appropriate goodbye without loops.",
    "evidence_captured": "Preserve reference facts/corrections with correct ownership; distinguish unknown from declined.",
}


def _transcript(value):
    if not isinstance(value, list) or not value:
        raise EvidenceError("missing delivered transcript")
    result = []
    for index, row in enumerate(value):
        if (not isinstance(row, dict) or row.get("speaker") not in {"bot", "candidate"}
                or not isinstance(row.get("text"), str) or not row["text"].strip()):
            raise EvidenceError("invalid transcript turn")
        # Deliberate allowlist: no model, arm, assessment, verdict or metadata.
        result.append({"turn": index, "speaker": row["speaker"], "text": row["text"]})
    return result


def _references(value):
    if not isinstance(value, list) or not value:
        raise EvidenceError("scrubbed arm-neutral reference evidence required")
    result, ids = [], set()
    for row in value:
        if (not isinstance(row, dict) or set(row) != {"id", "kind", "text"}
                or row.get("kind") not in {"source_candidate", "approved_role", "evidence_limit"}
                or not isinstance(row.get("id"), str) or not row["id"] or row["id"] in ids
                or not isinstance(row.get("text"), str) or not row["text"].strip()):
            raise EvidenceError("invalid or non-neutral reference packet")
        ids.add(row["id"])
        result.append(dict(row))
    return result


def _judge_response(value, transcripts, references):
    if not isinstance(value, dict) or set(value.get("scores", {})) != {"A", "B"}:
        raise EvidenceError("judge must score both blinded arms")
    for arm in ("A", "B"):
        scores = value["scores"][arm]
        if not isinstance(scores, dict) or set(scores) != set(DIMENSIONS):
            raise EvidenceError("judge dimensions missing")
        if any(type(score) not in (int, float) or not math.isfinite(score) or not 1 <= score <= 5
               for score in scores.values()):
            raise EvidenceError("judge scores must be finite on five-point scale")
    if not isinstance(value.get("errors"), list):
        raise EvidenceError("judge error citations required")
    for error in value["errors"]:
        if (not isinstance(error, dict) or error.get("arm") not in {"A", "B"}
                or type(error.get("turn")) is not int or error["turn"] < 0
                or error["turn"] >= len(transcripts[error["arm"]])
                or not isinstance(error.get("reason"), str) or not error["reason"].strip()
                or type(error.get("critical")) is not bool):
            raise EvidenceError("invalid judge source citation")
        dimension, refs = error.get("dimension"), error.get("reference_ids", [])
        if (dimension not in DIMENSIONS or not isinstance(refs, list)
                or any(not isinstance(ref, str) or ref not in {r["id"] for r in references} for ref in refs)
                or (dimension in {"factual_claims", "evidence_captured"} and not refs)):
            raise EvidenceError("factual errors require valid reference-evidence citations")
    return copy.deepcopy(value)


async def blind_pair(pair: dict, judges: tuple[InferenceAdapter, InferenceAdapter],
                     budget: RequestBudget, *, seed: int, scrubbed: bool = False) -> dict:
    if not scrubbed:
        raise EvidenceError("reviewed residual-PII scrubbing required before inference")
    if len(judges) != 2 or _identity(judges[0]) == _identity(judges[1]):
        raise EvidenceError("two independent judge identities required")
    if not isinstance(pair.get("source_id"), str) or not pair["source_id"]:
        raise EvidenceError("source identity required")
    transcripts = {arm: _transcript(pair.get(arm)) for arm in ("off", "on")}
    references = _references(pair.get("references"))
    budget.preflight(2)
    labels = ["off", "on"]
    random.Random(f"{seed}:{pair['source_id']}").shuffle(labels)
    passes = []
    for index, judge in enumerate(judges):
        order = labels if index == 0 else list(reversed(labels))
        blinded = dict(zip(("A", "B"), (transcripts[arm] for arm in order)))
        request = {"purpose": "blind_paired_judge", "transcripts": copy.deepcopy(blinded),
                   "reference_evidence": copy.deepcopy(references),
                   "rubric": {dimension: {"min": 1, "max": 5, "guidance": DIMENSION_GUIDANCE[dimension]}
                              for dimension in DIMENSIONS},
                   "five_point_anchors": dict(RATING_ANCHORS),
                   "require_source_citations": True}
        budget.charge()
        response = _judge_response(await judge.infer(request), blinded, references)
        passes.append({"judge": judge.identity, "label_mapping": dict(zip(("A", "B"), order)),
                       "result": response, "request_sha256": fingerprint(request)})
    # Independent judgments are evidence for mandatory human adjudication;
    # even agreement cannot authorize release or certify source audio.
    return {"source_id": pair["source_id"], "passes": passes,
            "human_adjudication_required": True, "release_authorized": False}


async def score_nonwriting(items: list[dict], scorer: InferenceAdapter, budget: RequestBudget,
                           *, scrubbed: bool = False) -> list[dict]:
    """Bridge contract for S05, across simulated AND isolated historical arms.

    Requires the adapter's prompt builder provenance for both production
    builders. The adapter owns inference only; no write endpoint is supplied.
    """
    if not scrubbed:
        raise EvidenceError("reviewed residual-PII scrubbing required before inference")
    _identity(scorer)
    validated, seen = [], set()
    for item in items:
        identity = (item.get("source_id"), item.get("origin"), item.get("arm"), item.get("seed"))
        if (not isinstance(identity[0], str) or not identity[0] or identity[1] not in {"historical", "simulated"}
                or identity[2] not in {"off", "on"} or type(identity[3]) is not int or identity in seen):
            raise EvidenceError("invalid or duplicate scoring input")
        seen.add(identity)
        validated.append((identity, _transcript(item.get("transcript"))))
    if not validated:
        raise EvidenceError("missing scoring inputs")
    budget.preflight(2 * len(validated))
    results = []
    for identity, transcript in validated:
        for builder in ("buildScorecardPrompt", "buildResumeIntegrityPrompt"):
            budget.charge()
            response = await scorer.infer({"purpose": "nonwriting_score", "builder": builder,
                                          "arm": identity[2], "transcript": copy.deepcopy(transcript)})
            if (not isinstance(response, dict) or response.get("builder") != builder
                    or response.get("writes") != 0 or not isinstance(response.get("prompt_sha256"), str)
                    or len(response["prompt_sha256"]) != 64):
                raise EvidenceError("scorer lacks nonwriting production-builder evidence")
            results.append({"source_id": identity[0], "origin": identity[1], "arm": identity[2],
                            "seed": identity[3], "builder": builder, "response": copy.deepcopy(response)})
    return results


def paired_cluster_interval(observations: list[dict], *, seed: int, draws: int = 2000) -> dict:
    """95% paired mean interval, resampling CALLS, not correlated turns."""
    if type(draws) is not int or draws < 100:
        raise EvidenceError("at least 100 cluster bootstrap draws required")
    clusters = {}
    for row in observations:
        source = row.get("source_id")
        before, after = row.get("before"), row.get("after")
        if (not isinstance(source, str) or not source or type(before) not in (int, float)
                or type(after) not in (int, float) or not math.isfinite(before) or not math.isfinite(after)):
            raise EvidenceError("invalid paired measurement")
        clusters.setdefault(source, []).append(after - before)
    if len(clusters) < 2:
        return {"status": "INSUFFICIENT", "calls": len(clusters), "observations": len(observations),
                "mean_delta": None, "lower95": None, "upper95": None}
    means = [sum(values) / len(values) for _, values in sorted(clusters.items())]
    rng = random.Random(seed)
    samples = sorted(sum(rng.choices(means, k=len(means))) / len(means) for _ in range(draws))
    return {"status": "MEASURED", "calls": len(clusters), "observations": len(observations),
            "mean_delta": sum(means) / len(means), "lower95": samples[int(.025 * draws)],
            "upper95": samples[min(draws - 1, int(.975 * draws))], "seed": seed, "draws": draws}
