"""``vlm`` and ``pb_vlm_confirm``: a vision AI behind the engine interface (design 4 and 12.6).

OFF in production by default. It runs only where a vision-AI client is configured (the optional
secret ``R1_WATCH_GEMINI_API_KEY``) and only in the evaluation paths: ``tools/replay.py`` and the
post-call pass. The live pipeline always runs the purpose-built engine for a rule set to ``vlm`` or
``pb_vlm_confirm`` (counted as a fallback): live vision-AI calls would block the call's analysis
thread, and design 4 allows the vision AI in production only where it wins section 12. Without a
client the engine reports ``not configured`` and every ``vlm`` rule falls back to ``pb`` (counted).

- Provider-neutral: ``VisionClient.complete(prompt, jpegs) -> ClientAnswer``. One concrete client,
  ``OpenAICompatClient``, speaks the OpenAI-compatible chat-completions style that Google's Gemini
  API offers (``https://generativelanguage.googleapis.com/v1beta/openai/``), with
  ``response_format: json_object`` and temperature 0. Standard library only (``urllib``), no
  redirects, a hard timeout. The key is never logged or returned in an error.
- Strict output: exactly the five keys of the schema below with the right types, or the answer is
  refused (``parse_errors``). Nothing is guessed from free text.
- Frames go as JPEG, at most 640 px on the long side and 150 KB each.
- Budget per call/job (``VlmBudget``): a cap on model calls and on input tokens; past it the engine
  answers nothing (``budget_skips``) and the rules fall back to ``pb``.
- Counters (``VlmCounters``): calls, failures, timeouts, parse errors, tokens in and out, budget
  skips, fallbacks. Health and the replay report carry them.

Schema (design 4): ``{"faces_visible": int, "candidate_face_visible": bool, "head":
"camera|left|right|up|down", "eyes": "camera|screen|away|down", "second_person": bool}``.

The rules never see a model's text: a verdict becomes a ``FaceSample`` through ``verdict_sample``
(documented mapping), so the SAME rule state machines run on vision-AI observations at one frame
every 2 s (``VlmTrack``). ``confirm`` asks about the three evidence stills of a purpose-built
episode and returns a flat ``vlm_verdict`` (contracts 3.3) whose ``agree`` says whether the vision
AI saw the same thing. A vision AI never judges identity: the same-person rules always run ``pb``.
"""

from __future__ import annotations

import base64
import io
import json
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

from ..media import DecodedFrame
from ..observations import Face, FaceSample, Observation
from ..rules import (
    EyesAwayRule,
    FaceAbsentRule,
    FacesMultipleRule,
    HeadTurnedRule,
    RuleEvent,
    StillFaceRule,
    TimedSample,
)

HEADS = ("camera", "left", "right", "up", "down")
EYES = ("camera", "screen", "away", "down")
KEYS = frozenset({"faces_visible", "candidate_face_visible", "head", "eyes", "second_person"})
MAX_SIDE = 640
MAX_JPEG = 150 * 1024
TIMEOUT_S = 10.0
MAX_TOKENS_OUT = 120
VLM_INTERVAL_MS = 2_000
VLM_RULES = ("face_absent", "faces_multiple", "still_face_in_view", "head_turned_while_speaking", "eyes_away_while_speaking")
NEVER_VLM = ("voice_mismatch", "face_mismatch", "identity_after_rejoin", "speech_without_lip_movement", "other_participant_speech")

PROMPT = (
    "You see one still frame from the candidate's webcam during a recorded job interview on a video "
    "call. Describe only what is visible. Answer with one JSON object and nothing else, with exactly "
    'these keys: "faces_visible" (integer: how many human faces are visible anywhere in the frame, '
    'including photos or screens), "candidate_face_visible" (true if the main person\'s face is '
    'visible), "head" (one of "camera", "left", "right", "up", "down": where the main person\'s head '
    'is turned), "eyes" (one of "camera", "screen", "away", "down": where the main person is looking; '
    '"screen" means at their own screen near the camera), "second_person" (true if a second real '
    "person, not a photo, is present). Do not identify anyone."
)


class VlmError(Exception):
    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


@dataclass(frozen=True)
class ClientAnswer:
    text: str
    tokens_in: int
    tokens_out: int


class VisionClient(Protocol):
    name: str

    def complete(self, prompt: str, jpegs: Sequence[bytes], *, timeout_s: float, max_tokens: int) -> ClientAnswer: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        return None


class OpenAICompatClient:
    """Chat completions in the OpenAI-compatible style (Gemini: ``.../v1beta/openai/``)."""

    name = "gemini_openai_compat"

    def __init__(self, base_url: str, api_key: str, model: str, *, opener: Any = None) -> None:
        if not api_key:
            raise VlmError("not_configured")
        self._url = base_url.rstrip("/") + "/chat/completions"
        self._key = api_key
        self.model = model
        self._opener = opener or urllib.request.build_opener(_NoRedirect)

    def __repr__(self) -> str:
        return f"OpenAICompatClient(model={self.model!r})"

    def complete(self, prompt: str, jpegs: Sequence[bytes], *, timeout_s: float, max_tokens: int) -> ClientAnswer:
        content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
        for jpeg in jpegs:
            content.append({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}})
        body = {
            "model": self.model,
            "messages": [{"role": "user", "content": content}],
            "temperature": 0,
            "max_tokens": max_tokens,
            "response_format": {"type": "json_object"},
        }
        request = urllib.request.Request(
            self._url,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self._key}"},
            method="POST",
        )
        try:
            with self._opener.open(request, timeout=timeout_s) as resp:
                status = getattr(resp, "status", 200)
                raw = resp.read(512 * 1024)
        except urllib.error.HTTPError as exc:
            raise VlmError("rate_limited" if exc.code == 429 else ("server_error" if exc.code >= 500 else "refused")) from None
        except TimeoutError:
            raise VlmError("timeout") from None
        except (urllib.error.URLError, OSError) as exc:
            raise VlmError("timeout" if "timed out" in str(getattr(exc, "reason", "")) else "network_error") from None
        if not 200 <= status < 300:
            raise VlmError("refused")
        try:
            data = json.loads(raw)
            text = data["choices"][0]["message"]["content"]
            usage = data.get("usage") or {}
            return ClientAnswer(str(text), int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0))
        except (ValueError, KeyError, IndexError, TypeError):
            raise VlmError("bad_response") from None


def parse_verdict(text: str) -> dict[str, Any] | None:
    """Exactly the schema, or None. No fences, no extra keys, no coercion."""
    try:
        obj = json.loads(text.strip())
    except (ValueError, AttributeError):
        return None
    if not isinstance(obj, dict) or set(obj) != KEYS:
        return None
    faces = obj["faces_visible"]
    if isinstance(faces, bool) or not isinstance(faces, int) or not 0 <= faces <= 20:
        return None
    if not isinstance(obj["candidate_face_visible"], bool) or not isinstance(obj["second_person"], bool):
        return None
    if obj["head"] not in HEADS or obj["eyes"] not in EYES:
        return None
    return obj


def jpeg_for(frame: DecodedFrame, max_side: int = MAX_SIDE, max_bytes: int = MAX_JPEG) -> bytes | None:
    from PIL import Image

    side = max_side
    while side >= 160:
        rgb, _ = frame.image.to_rgb(side)
        img = Image.fromarray(rgb)
        for quality in (80, 65, 50):
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=quality)
            if buf.tell() <= max_bytes:
                return buf.getvalue()
        side = int(side * 0.75)
    return None


@dataclass
class VlmCounters:
    calls: int = 0
    failures: int = 0
    timeouts: int = 0
    parse_errors: int = 0
    tokens_in: int = 0
    tokens_out: int = 0
    budget_skips: int = 0
    fallbacks: int = 0
    not_configured: int = 0

    def as_dict(self) -> dict[str, int]:
        return {f"vlm_{k}": int(v) for k, v in self.__dict__.items()}


@dataclass
class VlmBudget:
    """Per call (live) or per job (post-call, replay): model calls and input tokens."""

    max_calls: int = 900
    max_tokens_in: int = 1_500_000
    calls: int = 0
    tokens_in: int = 0

    def allows(self) -> bool:
        return self.calls < self.max_calls and self.tokens_in < self.max_tokens_in


class VlmEngine:
    name = "vlm"
    built = True

    def __init__(self, client: VisionClient | None, *, timeout_s: float = TIMEOUT_S, sleep: Callable[[float], None] = time.sleep) -> None:
        self.client = client
        self.timeout_s = timeout_s
        self.counters = VlmCounters()
        self._sleep = sleep
        self._lock = threading.Lock()

    @property
    def configured(self) -> bool:
        return self.client is not None

    def load(self) -> None:
        if self.client is None:
            raise RuntimeError("engine_not_configured")

    def warm_up(self) -> None:
        return None  # no call is spent on a warm-up; the first real frame is the check

    def judge(self, jpegs: Sequence[bytes], budget: VlmBudget) -> dict[str, Any] | None:
        """One verdict for the given frame(s) (one frame = one question), or None."""
        if self.client is None:
            with self._lock:
                self.counters.not_configured += 1
            return None
        if not budget.allows():
            with self._lock:
                self.counters.budget_skips += 1
            return None
        answer: ClientAnswer | None = None
        for attempt in range(2):
            budget.calls += 1
            with self._lock:
                self.counters.calls += 1
            try:
                answer = self.client.complete(PROMPT, list(jpegs), timeout_s=self.timeout_s, max_tokens=MAX_TOKENS_OUT)
                break
            except VlmError as exc:
                with self._lock:
                    self.counters.failures += 1
                    self.counters.timeouts += exc.word == "timeout"
                if exc.word not in ("rate_limited", "server_error", "timeout") or attempt == 1 or not budget.allows():
                    return None
                self._sleep(1.0)
        if answer is None:
            return None
        budget.tokens_in += answer.tokens_in
        with self._lock:
            self.counters.tokens_in += answer.tokens_in
            self.counters.tokens_out += answer.tokens_out
        verdict = parse_verdict(answer.text)
        if verdict is None:
            with self._lock:
                self.counters.parse_errors += 1
        return verdict

    def observe(self, sample: Any) -> list[Observation]:
        """Engine interface: ``sample`` = (DecodedFrame, VlmBudget)."""
        frame, budget = sample
        jpeg = jpeg_for(frame)
        verdict = self.judge([jpeg], budget) if jpeg is not None else None
        if verdict is None:
            return []
        return [Observation(frame.t_ms, "vlm_frame", verdict, None)]

    def confirm(self, rule_id: str, jpegs: Sequence[bytes], budget: VlmBudget) -> dict[str, Any]:
        """``pb_vlm_confirm``: the vision AI's view of an episode's stills, as a flat verdict."""
        if rule_id not in AGREE:
            return {"status": "unsupported"}
        if self.client is None:
            with self._lock:
                self.counters.not_configured += 1
                self.counters.fallbacks += 1
            return {"status": "not_configured"}
        verdicts = []
        for jpeg in list(jpegs)[:3]:
            v = self.judge([jpeg], budget)
            if v is not None:
                verdicts.append(v)
        if not verdicts:
            return {"status": "failed" if budget.allows() else "budget", "frames": len(list(jpegs)[:3]), "frames_ok": 0}
        seen = sum(1 for v in verdicts if AGREE[rule_id](v))
        return {
            "status": "ok",
            "agree": seen * 2 > len(verdicts),
            "frames": len(list(jpegs)[:3]),
            "frames_ok": len(verdicts),
            "frames_agree": seen,
            "faces_visible_max": max(int(v["faces_visible"]) for v in verdicts),
        }


#: Whether one verdict shows what the rule claims (pb_vlm_confirm).
AGREE: dict[str, Callable[[Mapping[str, Any]], bool]] = {
    "face_absent": lambda v: not v["candidate_face_visible"],
    "faces_multiple": lambda v: int(v["faces_visible"]) >= 2 or bool(v["second_person"]),
    "still_face_in_view": lambda v: int(v["faces_visible"]) >= 2,
    "head_turned_while_speaking": lambda v: v["head"] != "camera",
    "eyes_away_while_speaking": lambda v: v["eyes"] in ("away", "down"),
}


def verdict_sample(verdict: Mapping[str, Any], t_ms: int, width: int, height: int) -> FaceSample:
    """A verdict as the rules' input. Mapping (documented, fixed):

    - ``faces_visible`` faces (at least 1 when ``candidate_face_visible``; none when it is false and
      no other face is seen), confidence 0.9, height 0.3 of the frame, placed apart;
    - the main face: ``head`` left/right = yaw -/+45, up/down = pitch +/-40, camera = 0;
      ``eyes`` away = horizontal iris offset 0.5, down = vertical 0.5, camera/screen = 0;
      eye size 40 px and open eyes (the vision AI does not report blinks).
    """
    count = int(verdict["faces_visible"])
    if verdict["candidate_face_visible"]:
        count = max(1, count)
    if verdict["second_person"]:
        count = max(2, count)
    yaw = {"left": -45.0, "right": 45.0}.get(verdict["head"], 0.0)
    pitch = {"up": 40.0, "down": -40.0}.get(verdict["head"], 0.0)
    eye_h = 0.5 if verdict["eyes"] == "away" else 0.0
    eye_v = 0.5 if verdict["eyes"] == "down" else 0.0
    faces: list[Face] = []
    for i in range(min(count, 6)):
        main = i == 0 and bool(verdict["candidate_face_visible"])
        faces.append(
            Face(
                cx=0.5 if i == 0 else min(0.95, 0.15 + 0.15 * i),
                cy=0.45,
                w=0.22,
                h=0.3,
                conf=0.9,
                height_px=0.3 * height,
                yaw=yaw if main else 0.0,
                pitch=pitch if main else 0.0,
                roll=0.0,
                eye_h=eye_h if main else 0.0,
                eye_v=eye_v if main else 0.0,
                eye_px=40.0,
                ear=0.3,
                lip_open=None,
            )
        )
    return FaceSample(t_ms, tuple(faces), True, width, height)


@dataclass
class VlmTrack:
    """The ``vlm`` engine for one person: one frame every 2 s to the vision AI, verdicts into the
    SAME rule state machines (face presence, count, still faces; head and eyes per answer)."""

    engine: VlmEngine
    rules: Mapping[str, Any]  # rule id -> RuleSettings (only those whose engine is ``vlm``)
    participant_id: int | None
    ids: Callable[[], str]
    budget: VlmBudget = field(default_factory=VlmBudget)
    interval_ms: int = VLM_INTERVAL_MS
    samples: list[TimedSample] = field(default_factory=list)
    _last: int | None = None
    _visual: dict[str, Any] = field(default_factory=dict)
    _last_seen: int | None = None

    def __post_init__(self) -> None:
        from ..postcall import scaled_count_thresholds

        role = lambda: "candidate"  # noqa: E731
        s = self.rules.get("still_face_in_view")
        if s is not None:
            self._visual["still_face_in_view"] = StillFaceRule(
                s.thresholds, self.participant_id, role, self.ids, interval_ms=self.interval_ms
            )
        s = self.rules.get("faces_multiple")
        if s is not None:
            still = self._visual.get("still_face_in_view")
            self._visual["faces_multiple"] = FacesMultipleRule(
                scaled_count_thresholds(s.thresholds, self.interval_ms),
                self.participant_id,
                role,
                self.ids,
                is_still=still.is_still if still is not None else None,
            )
        s = self.rules.get("face_absent")
        if s is not None:
            self._visual["face_absent"] = FaceAbsentRule(s.thresholds, self.participant_id, role, self.ids, interval_ms=self.interval_ms)
        for rule_id, cls in (("head_turned_while_speaking", HeadTurnedRule), ("eyes_away_while_speaking", EyesAwayRule)):
            s = self.rules.get(rule_id)
            if s is not None:
                self._visual[rule_id] = cls(s.thresholds, self.participant_id, role, self.ids)

    def due(self, t_ms: int) -> bool:
        return bool(self._visual) and (self._last is None or t_ms - self._last >= self.interval_ms)

    def on_frame(self, frame: DecodedFrame, excluded: str | None = None) -> list[RuleEvent]:
        if not self.due(frame.t_ms):
            return []
        self._last = frame.t_ms
        obs = self.engine.observe((frame, self.budget))
        if not obs:
            return []
        sample = verdict_sample(obs[0].values, frame.t_ms, frame.width, frame.height)
        ts = TimedSample(sample, len(sample.faces), excluded)
        self.samples.append(ts)
        self._last_seen = frame.t_ms
        events: list[RuleEvent] = []
        for rule_id in ("still_face_in_view", "faces_multiple", "face_absent"):
            rule = self._visual.get(rule_id)
            if rule is not None:
                events += rule.on_sample(ts)
        return events

    def tick(self, now: int) -> list[RuleEvent]:
        camera_on = self._last_seen is not None and now - self._last_seen <= 2 * self.interval_ms + 1000
        events: list[RuleEvent] = []
        for rule_id in ("face_absent", "faces_multiple"):
            rule = self._visual.get(rule_id)
            if rule is not None:
                events += rule.on_tick(now, camera_on)
        return events

    def on_answer(self, answer: Any) -> list[RuleEvent]:
        from ..rules import Baseline

        events: list[RuleEvent] = []
        neutral = Baseline()  # the vision AI judges direction absolutely: the baseline is straight ahead
        for rule_id in ("head_turned_while_speaking", "eyes_away_while_speaking"):
            rule = self._visual.get(rule_id)
            if rule is not None:
                events += rule.on_answer(answer, self.samples, neutral)
        return events

    def close(self, now: int) -> list[RuleEvent]:
        events: list[RuleEvent] = []
        for rule in self._visual.values():
            events += rule.close(now)
        return events


def build_engine(api_key: str, model: str, base_url: str) -> VlmEngine:
    """The configured engine, or an unconfigured one when the optional key is absent."""
    if not api_key:
        return VlmEngine(None)
    return VlmEngine(OpenAICompatClient(base_url, api_key, model))


class FakeVisionClient:
    """Tests and dry runs: answers from a function of the JPEG bytes (no network, no key)."""

    name = "fake"

    def __init__(self, answer: Callable[[bytes], str], tokens: int = 300) -> None:
        self._answer = answer
        self.tokens = tokens
        self.calls = 0
        self.fail_next: list[VlmError] = []

    def complete(self, prompt: str, jpegs: Sequence[bytes], *, timeout_s: float, max_tokens: int) -> ClientAnswer:
        self.calls += 1
        if self.fail_next:
            raise self.fail_next.pop(0)
        return ClientAnswer(self._answer(jpegs[0]), self.tokens * len(jpegs), 30)
