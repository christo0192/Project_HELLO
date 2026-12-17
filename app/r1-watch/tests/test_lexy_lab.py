"""Lexy lab (tools/lexy_lab): the pure parts, with no camera, no network and no cv2.

The rule driver runs the REAL ``FaceAbsentRule`` over synthetic streams; the bake-off runs end to
end with the built-in fake model in a temp folder, in a subprocess that must not import cv2,
sounddevice or MediaPipe, and must not print or store the API key it was given.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import ROOT
from lexy_lab import ask, bakeoff, common, models, modes, scene
from lexy_lab.presence import BACK_LINE, LabConfig, PresenceLab

from r1_watch.observations import Face

FACE = Face(cx=0.5, cy=0.45, w=0.25, h=0.35, conf=0.95, height_px=120.0)
#: a stand-in key, built from parts so no key-shaped literal is in the repository
CANARY = "-".join(["lab", "canary", "never", "printed"])


def run_stream(lab: PresenceLab, absent: list[tuple[int, int]], end_ms: int, frame_ms: int = 200, rule_sees: bool | None = None) -> list:
    """Ground truth on every frame; the rule on its own grid. ``rule_sees`` overrides the rule's view."""
    actions = []
    for t in range(0, end_ms, frame_ms):
        present = not any(a <= t < b for a, b in absent)
        actions += lab.on_truth(t, 1 if present else 0)
        if lab.rule_due(t):
            sees = present if rule_sees is None else rule_sees
            actions += lab.on_rule_sample(t, [FACE] if sees else [])
        actions += lab.tick(t)
    actions += lab.finish(end_ms)
    return actions


# ── the rule driver ─────────────────────────────────────────────────────────


@pytest.mark.parametrize(("leave_ms", "frame_ms"), [(10_000, 200), (10_100, 20), (10_040, 20)])
def test_trigger_comes_1_4_to_1_6_s_after_the_face_leaves(leave_ms: int, frame_ms: int) -> None:
    lab = PresenceLab(LabConfig())
    run_stream(lab, [(leave_ms, 30_000)], 20_000, frame_ms)
    assert len(lab.episodes) == 1
    ep = lab.episodes[0]
    assert ep.gt_leave_ms == leave_ms
    assert 1_400 <= ep.delay_ms <= 1_600
    assert ep.voice_ms(lab.cfg.voice_extra_ms) == ep.delay_ms + 500


def test_no_face_since_the_start_is_not_measured() -> None:
    lab = PresenceLab(LabConfig())
    run_stream(lab, [(0, 5_000)], 8_000)
    ep = lab.episodes[0]
    assert ep.no_face_yet and not ep.truth_saw_face and ep.delay_ms is None
    assert lab.summary()["verdict"].startswith("NO DATA")


def test_a_one_second_glance_never_triggers_and_is_no_miss() -> None:
    lab = PresenceLab(LabConfig())
    run_stream(lab, [(10_000, 11_000)], 20_000)
    assert lab.episodes == [] and lab.auto_misses == []
    assert lab.summary()["verdict"].startswith("NO DATA")


def test_repeat_schedule_end_detection_and_verdict() -> None:
    lab = PresenceLab(LabConfig())
    actions = run_stream(lab, [(10_000, 35_000)], 40_000, frame_ms=100)
    ep = lab.episodes[0]
    assert ep.trigger_ms == 11_400
    assert [line["t_ms"] for line in ep.lines] == [11_900, 21_900, 31_900]
    assert [line["kind"] for line in ep.lines] == ["first", "repeat", "repeat"]
    assert all(line["tense"] == "present" for line in ep.lines)
    assert len({line["text"] for line in ep.lines}) == 3  # rotated, never the same line twice in a row
    assert ep.gt_back_ms == 35_000 and ep.end_fire_ms == 35_600 and ep.end_delay_ms == 600
    assert ep.rule_end_ms == 35_000 and ep.ended_by == "face_back"
    back = [a for a in actions if a.kind == "back"]
    assert back and back[0].text == BACK_LINE
    s = lab.summary()
    assert s["episodes"] == 1 and s["voice_median_ms"] == 1_900 and s["flicker"] == 0
    assert s["verdict"].startswith("PASS")


def test_face_back_before_her_voice_gets_one_past_tense_line_and_no_thanks() -> None:
    lab = PresenceLab(LabConfig())
    actions = run_stream(lab, [(10_000, 11_800)], 20_000, frame_ms=100)
    ep = lab.episodes[0]
    assert [(line["tense"], line["kind"]) for line in ep.lines] == [("past", "first")]
    assert [a.text for a in actions if a.kind == "back"] == [""]


def test_flicker_counts_an_episode_that_restarts_within_3_s() -> None:
    lab = PresenceLab(LabConfig())
    run_stream(lab, [(10_000, 13_000), (14_000, 17_000), (30_000, 33_000)], 40_000)
    assert len(lab.episodes) == 3
    assert lab.flicker_count() == 1


def test_possible_miss_false_marks_and_a_failing_verdict() -> None:
    lab = PresenceLab(LabConfig())
    # the raw picture is empty for 4 s but the rule's picture still shows a face: nothing fires
    run_stream(lab, [(10_000, 14_000)], 20_000, rule_sees=True)
    assert lab.episodes == [] and len(lab.auto_misses) == 1
    lab2 = PresenceLab(LabConfig())
    run_stream(lab2, [(10_000, 15_000)], 20_000)
    lab2.mark_false(20_000)
    lab2.mark_miss(20_000)
    s = lab2.summary()
    assert s["false_triggers_marked"] == 1 and s["misses_marked"] == 1
    assert s["verdict"].startswith("NO DATA")  # the only episode was marked false
    lab3 = PresenceLab(LabConfig(legs_ms=2_000))
    run_stream(lab3, [(10_000, 20_000)], 25_000)
    assert lab3.summary()["verdict"].startswith("FAIL")


# ── the scene note ──────────────────────────────────────────────────────────

GOOD = {
    "faces": "1",
    "main_face_visible": "yes",
    "glasses": "yes",
    "facial_hair": "none",
    "top_colour": "blue",
    "top_type": "t_shirt",
    "background_kind": "room",
    "objects": ["phone"],
    "lighting": "good",
    "other_people": "no",
    "smiling": "yes",
    "hair": "short",
    "accessories": ["watch"],
    "overall_look": "smart_casual",
    "confidence": "high",
}


def test_the_note_has_the_compliment_fields_closed_and_reported_not_scored() -> None:
    note, why = scene.validate_note(json.dumps({**GOOD, "accessories": ["watch", "earrings"], "smiling": True}))
    assert why == "ok" and note is not None and note["accessories"] == ["earrings", "watch"] and note["smiling"] == "yes"
    empty, _ = scene.validate_note(json.dumps({**GOOD, "accessories": []}))
    assert empty is not None and empty["accessories"] == ["none"]
    for bad, why in (
        ({"hair": "curly blond"}, "bad_hair"),
        ({"overall_look": "sexy"}, "bad_overall_look"),
        ({"accessories": ["watch", "none"]}, "bad_accessories"),
        ({"accessories": ["tattoo"]}, "bad_accessories"),
        ({"smiling": "a bit"}, "bad_smiling"),
    ):
        assert scene.validate_note(json.dumps({**GOOD, **bad})) == (None, why)
    # the new values are allowed words in a note; the same words as free text still count
    assert scene.forbidden_mentions(json.dumps({**GOOD, "hair": "long", "accessories": ["earrings", "necklace"]})) == []
    assert "hair" in scene.forbidden_mentions('{"faces": "1"} long hair and earrings')
    assert set(scene.REPORTED) == {"smiling", "hair", "accessories", "overall_look"} and not set(scene.REPORTED) & set(scene.SCORED)
    for word in ("smiling", "accessories", "overall_look", "ethnicity", "religion", "weight"):
        assert word in scene.PROMPT


def test_the_bakeoff_csv_reports_the_new_fields(tmp_path: Path) -> None:
    row = bakeoff.score_row("m", _frame(LABELS_ONE), 1, _ok(GOOD, 500))
    bakeoff.write_csv([row], tmp_path / "r.csv")
    head, line = (tmp_path / "r.csv").read_text(encoding="utf-8").splitlines()[:2]
    cols = dict(zip(head.split(","), line.split(","), strict=False))
    assert cols["pred_hair"] == "short" and cols["pred_accessories"] == "watch" and "mark_hair" not in cols


def test_a_valid_note_passes_and_closed_normalisations_apply() -> None:
    note, why = scene.validate_note(json.dumps(GOOD))
    assert why == "ok" and note is not None and note["glasses"] == "yes"
    note, _ = scene.validate_note(json.dumps({**GOOD, "faces": 4, "glasses": True, "other_people": False}))
    assert note is not None and note["faces"] == "3+" and note["glasses"] == "yes" and note["other_people"] == "no"
    assert scene.forbidden_mentions(json.dumps(GOOD)) == []


@pytest.mark.parametrize(
    ("text", "why"),
    [
        ("The candidate wears glasses and a blue shirt.", "not_json"),
        ("```json\n" + json.dumps(GOOD) + "\n```", "not_json"),
        ("[1, 2]", "not_object"),
        (json.dumps({**GOOD, "description": "a man at a desk"}), "extra_keys"),
        (json.dumps({k: v for k, v in GOOD.items() if k != "lighting"}), "missing_keys"),
        (json.dumps({**GOOD, "top_colour": "navy blue"}), "bad_top_colour"),
        (json.dumps({**GOOD, "glasses": "yes, thin frames"}), "bad_glasses"),
        (json.dumps({**GOOD, "faces": "one"}), "bad_faces"),
        (json.dumps({**GOOD, "faces": True}), "bad_faces"),
        (json.dumps({**GOOD, "objects": ["phone", "phone"]}), "bad_objects"),
        (json.dumps({**GOOD, "objects": ["necklace"]}), "bad_objects"),
        (json.dumps({**GOOD, "objects": "phone"}), "bad_objects"),
    ],
)
def test_free_text_and_out_of_list_values_are_refused(text: str, why: str) -> None:
    assert scene.validate_note(text) == (None, why)


def test_forbidden_mentions_are_found_outside_the_allowed_values() -> None:
    assert "woman" in scene.forbidden_mentions("A young woman with long hair, smiling.")
    assert scene.forbidden_mentions(json.dumps({**GOOD, "age": "about 30"})) == ["age"]
    assert scene.forbidden_mentions('{"facial_hair": "beard"} the facial hair is a beard') == []
    assert scene.forbidden_mentions(json.dumps({**GOOD, "objects": ["earrings"]})) == ["earrings"]
    for word in ("skin", "gender", "body", "headwear", "jewellery", "emotion", "hair"):
        assert word in scene.PROMPT


# ── the bake-off arithmetic and the bar ─────────────────────────────────────

LABELS_ONE = modes.labels_from_card(
    {
        "people": "1",
        "glasses": "yes",
        "facial_hair": "none",
        "top_colour": "blue",
        "top_type": "t_shirt",
        "background_kind": "room",
        "lighting": "good",
        "objects": ["phone"],
    }
)


def _frame(labels: dict, name: str = "f.jpg") -> bakeoff.LabelledFrame:
    return bakeoff.LabelledFrame("scene", Path(name), labels)


def _ok(note: dict, ms: int, tin: int = 1000, tout: int = 100) -> models.CallResult:
    return models.CallResult(True, json.dumps(note), ms, tin, tout)


def test_scoring_arithmetic() -> None:
    f = _frame(LABELS_ONE)
    rows = [
        bakeoff.score_row("m", f, 1, _ok(GOOD, 500)),
        bakeoff.score_row("m", f, 2, _ok({**GOOD, "glasses": "no"}, 700)),  # confident and wrong
        bakeoff.score_row("m", f, 3, _ok({**GOOD, "glasses": "unsure", "confidence": "low"}, 900)),  # not wrong
        bakeoff.score_row("m", f, 1, models.CallResult(True, "a person at a desk", 1100, 1000, 100)),  # invalid JSON
        bakeoff.score_row("m", f, 2, models.CallResult(False, latency_ms=4000, error="timeout")),
    ]
    m = bakeoff.metrics(rows, models.PROVIDERS["deepseek"])
    assert m["calls"] == 5 and m["answered"] == 4 and m["valid"] == 3
    assert m["error_rate"] == pytest.approx(0.2)
    assert m["valid_json_rate"] == pytest.approx(0.75)
    assert m["acc_glasses"] == pytest.approx(1 / 3)
    assert m["acc_people"] == 1.0 and m["acc_main_face_visible"] == 1.0 and m["acc_objects"] == 1.0
    assert m["confident_wrong_rate"] == pytest.approx(1 / 27)  # 3 valid notes x 9 labelled fields
    assert m["wrong_rate"] == pytest.approx(1 / 27)
    assert m["latency_p50_s"] == pytest.approx(0.8) and m["latency_p95_s"] == pytest.approx(1.1)
    verdict, checks = bakeoff.judge(m)
    assert verdict == "FAIL"
    assert dict((label, res) for label, res, _v, _r in checks)["Glasses accuracy"] == "FAIL"


def test_the_bar_pass_incomplete_and_the_recommendation() -> None:
    two = modes.labels_from_card(
        {
            **{k: LABELS_ONE[k] for k in LABELS_ONE},
            "people": "2",
            "glasses": "no",
            "facial_hair": "beard",
            "top_colour": "red",
            "top_type": "other",
            "background_kind": "window",
            "lighting": "dim",
            "objects": [],
        }
    )
    away = modes.labels_from_card({"people": "0", "background_kind": "plain_wall", "lighting": "good", "objects": []})
    good_two = {
        **GOOD,
        "faces": "2",
        "glasses": "no",
        "facial_hair": "beard",
        "top_colour": "red",
        "top_type": "other",
        "background_kind": "window",
        "lighting": "dim",
        "objects": [],
        "other_people": "yes",
    }
    good_away = {**GOOD, "faces": "0", "main_face_visible": "no", "background_kind": "plain_wall", "objects": [], "glasses": "unsure"}
    rows = []
    for i in range(40):
        rows.append(bakeoff.score_row("m", _frame(LABELS_ONE), i, _ok(GOOD, 600)))
        rows.append(bakeoff.score_row("m", _frame(two), i, _ok(good_two, 700)))
        rows.append(bakeoff.score_row("m", _frame(away), i, _ok(good_away, 800)))
    m = bakeoff.metrics(rows, models.PROVIDERS["gemini"])
    assert m["acc_people"] == 1.0 and m["acc_main_face_visible"] == 1.0 and m["n_people"] == 80
    assert bakeoff.judge(m)[0] == "PASS"
    only_away = [r for r in rows if r.marks.get("main_face_visible") and r.note and r.note["faces"] == "0"]
    assert bakeoff.judge(bakeoff.metrics(only_away, models.PROVIDERS["gemini"]))[0] == "INCOMPLETE"
    rec = bakeoff.recommendation
    assert rec({"deepseek": "PASS", "gemini": "PASS"}).startswith("Recommendation: DeepSeek")
    assert rec({"deepseek": "FAIL", "gemini": "PASS"}).startswith("Recommendation: Gemini")
    assert rec({"deepseek": "FAIL", "gemini": "FAIL"}).startswith("Recommendation: neither")
    assert rec({"deepseek": "INCOMPLETE", "gemini": "FAIL"}).startswith("Recommendation: none yet")


def test_cost_arithmetic() -> None:
    ds, gm = models.PROVIDERS["deepseek"], models.PROVIDERS["gemini"]
    assert ds.cost(1000, 100) == pytest.approx(0.00042)
    assert ds.cost(1000, 100, offpeak=True) == pytest.approx(0.00021)
    assert gm.cost(1000, 100) == pytest.approx(0.0004)
    rows = [bakeoff.score_row("deepseek", _frame(LABELS_ONE), 1, _ok(GOOD, 600, 1000, 100))]
    m = bakeoff.metrics(rows, ds)
    assert m["cost_per_call_usd"] == pytest.approx(0.00042)
    assert m["cost_per_interview_usd"] == pytest.approx(0.084)
    assert m["cost_per_interview_offpeak_usd"] == pytest.approx(0.042)


# ── the "can you see me?" preview ───────────────────────────────────────────


def test_facts_block_is_undated_and_closed() -> None:
    note = {"glasses": "yes", "top_colour": "unsure", "background_kind": "room", "confidence": "high"}
    assert (
        ask.facts_block("present", 1, "on", "n12", note)
        == "[camera check: face=present; faces=1; video=on; note=n12: glasses=yes, background=room]"
    )
    assert ask.facts_block("absent", 0, "on", "n12", note) == "[camera check: face=absent; faces=0; video=on]"
    assert ask.facts_block("unknown", None, "stalled") == "[camera check: face=unknown; video=stalled]"
    assert ask.facts_block("present", 1, "on", "n3", {**note, "confidence": "low"}).endswith("note=n3: unsure]")


@pytest.mark.parametrize(
    ("reply", "presence", "replaced"),
    [
        ("Yes, I can see you clearly.", "absent", "sees_while_absent"),
        ("Sorry, I can't see you right now.", "present", "not_sees_while_present"),
        ("Your camera is off, I think.", "present", "not_sees_while_present"),
        ("Yes, I can see you.", "unknown", "claim_while_unknown"),
        ("We're on audio only today.", "present", "audio_only"),
        ("I see, that makes sense. As you can see, I can see why you asked.", "absent", None),
        ("Yes, I can see you on camera.", "present", None),
        ("I can’t see you at the moment. Could you move back into view?", "absent", None),
        ("See you next week!", "unknown", None),
    ],
)
def test_reply_check_replaces_only_contradictions(reply: str, presence: str, replaced: str | None) -> None:
    final, reason = ask.check_reply(reply, presence)
    assert reason == replaced
    assert final == (reply if replaced is None else ask.TRUE_LINES[presence])


# ── capture labels ──────────────────────────────────────────────────────────


def test_scene_card_and_labels() -> None:
    answers = iter(["Desk, glasses & blue!", "1", "maybe", "1", "none", "blue", "t_shirt", "room", "good", "phone, phone"])
    card = modes.ask_card(lambda _prompt: next(answers))
    assert card["scene"] == "desk-glasses-blue" and card["people"] == "1" and card["glasses"] == "yes" and card["objects"] == ["phone"]
    labels = modes.labels_from_card(card)
    assert labels["main_face_visible"] == "yes" and labels["other_people"] == "no" and labels["faces"] == "1"
    away = modes.labels_from_card({"people": "0", "background_kind": "room", "lighting": "dim"})
    assert away["glasses"] == "unsure" and away["main_face_visible"] == "no"


# ── keys ────────────────────────────────────────────────────────────────────


def test_keys_come_from_the_environment_only_by_name() -> None:
    env = {"R1_WATCH_DEEPSEEK_API_KEY": CANARY, "GEMINI_API_KEY": "  "}
    assert common.key_for("deepseek", env) == CANARY and common.key_for("gemini", env) is None
    assert common.key_names_set(env) == ["R1_WATCH_DEEPSEEK_API_KEY"]
    assert common.key_for("deepseek", {"DEEPSEEK_API_KEY": "a" * 8, "R1_WATCH_DEEPSEEK_API_KEY": CANARY}) == "a" * 8
    assert common.redact(f"bad key {CANARY}", [CANARY]) == "bad key [key]"


class _Resp:
    def __init__(self, status: int, body: dict | bytes) -> None:
        self.status = status
        self._raw = body if isinstance(body, bytes) else json.dumps(body).encode()

    async def read(self) -> bytes:
        return self._raw

    async def __aenter__(self) -> _Resp:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None


class _Session:
    def __init__(self, resp: _Resp) -> None:
        self.resp = resp
        self.seen: dict = {}

    def post(self, url: str, *, json: dict, headers: dict, timeout: object, allow_redirects: bool) -> _Resp:  # noqa: A002
        self.seen = {"url": url, "json": json, "headers": headers, "allow_redirects": allow_redirects}
        return self.resp


def test_the_key_goes_only_into_the_header_and_never_into_an_error() -> None:
    session = _Session(_Resp(401, b'{"error": "invalid key ' + CANARY.encode() + b'"}'))
    callers, problems = models.real_callers(["deepseek", "gemini"], session, {"DEEPSEEK_API_KEY": CANARY})
    assert list(callers) == ["deepseek"] and "GEMINI_API_KEY" in problems[0] and CANARY not in problems[0]
    caller = callers["deepseek"]
    assert CANARY not in repr(caller)
    msgs = models.vision_messages(scene.PROMPT, b"\xff\xd8jpeg", "low")
    res = asyncio.run(caller.call(msgs, max_tokens=200, timeout_s=4.0, json_mode=True, temperature=0.0))
    assert res.ok is False and res.error == "refused"
    assert CANARY not in res.error_detail and "[key]" in res.error_detail
    assert session.seen["headers"]["Authorization"] == f"Bearer {CANARY}"
    assert CANARY not in json.dumps(session.seen["json"]) and session.seen["allow_redirects"] is False


def test_deepseek_runs_with_thinking_disabled_and_rejects_reasoning_tokens() -> None:
    answer = {
        "choices": [{"message": {"content": json.dumps(GOOD)}}],
        "usage": {"prompt_tokens": 900, "completion_tokens": 80, "completion_tokens_details": {"reasoning_tokens": 12}},
    }
    session = _Session(_Resp(200, answer))
    caller = models.HttpCaller(models.PROVIDERS["deepseek"], CANARY, session)
    res = asyncio.run(caller.call(models.vision_messages("p", b"x", "low"), max_tokens=200, timeout_s=4.0, json_mode=True, temperature=0.0))
    body = session.seen["json"]
    assert body["model"] == "deepseek-flash" and body["reasoning_effort"] == "none" and body["thinking"] == {"type": "disabled"}
    assert body["temperature"] == 0.0 and body["max_tokens"] == 200 and body["response_format"] == {"type": "json_object"}
    assert body["messages"][0]["content"][1]["image_url"]["detail"] == "low"
    assert res.ok is False and res.error == "reasoning_tokens" and res.reasoning_tokens == 12
    gem = models.request_body(models.PROVIDERS["gemini"], [], max_tokens=200, json_mode=True, temperature=0.0)
    assert gem["reasoning_effort"] == "minimal" and "thinking" not in gem


def test_dry_run_bakeoff_end_to_end_without_native_packages_or_key_leaks(tmp_path: Path) -> None:
    code = (
        "import sys\n"
        "from lexy_lab.cli import main\n"
        f"rc = main(['bakeoff', '--dry-run', '--out', {str(tmp_path)!r}, '--labelled', {str(tmp_path / 'none')!r}])\n"
        "print('NATIVE', [m for m in ('cv2', 'sounddevice', 'mediapipe', 'av') if m in sys.modules])\n"
        "sys.exit(rc)\n"
    )
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(ROOT), str(ROOT / "tools")]),
        "DEEPSEEK_API_KEY": CANARY,
        "GEMINI_API_KEY": CANARY + "-g",
    }
    out = subprocess.run([sys.executable, "-c", code], cwd=tmp_path, env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    assert "NATIVE []" in out.stdout
    assert CANARY not in out.stdout and CANARY not in out.stderr
    runs = [p for p in tmp_path.iterdir() if p.name.endswith("-bakeoff-dry")]
    assert len(runs) == 1
    report = (runs[0] / "report.md").read_text(encoding="utf-8")
    assert "DRY RUN" in report and "No recommendation: this is a dry run" in report and "Recommendation:" not in report
    assert "| **Verdict** | | **PASS** | **FAIL** |" in report
    rows = (runs[0] / "results.csv").read_text(encoding="utf-8").splitlines()
    assert len(rows) == 1 + 16 * 2 * 3  # header + 16 synthetic frames x 2 models x 3 repeats
    for path in tmp_path.rglob("*"):
        if path.is_file() and path.suffix in (".md", ".csv", ".json", ".jsonl"):
            assert CANARY not in path.read_text(encoding="utf-8"), path.name


# ── review fixes (pr645-review.md) ──────────────────────────────────────────


def test_ask_no_model_sends_no_frame_unless_vision_is_given() -> None:
    from lexy_lab.cli import build_parser

    args = build_parser().parse_args(["ask", "--no-model"])
    assert args.vision is None and modes.resolve_vision(args.vision, args.no_model) == "none"
    assert modes.resolve_vision(None, False) == "deepseek"
    assert modes.resolve_vision("gemini", True) == "gemini"


def test_presence_is_present_only_with_a_face() -> None:
    from lexy_lab.presence import presence_state

    assert presence_state(True, 0) == "absent" and presence_state(True, 1) == "absent"
    assert presence_state(False, 0) == "unknown"
    assert presence_state(False, 2) == "present"
    # with no face and the rule undecided, a true "I can't see you" is no longer rewritten
    assert ask.check_reply("Sorry, I can't see you right now.", presence_state(False, 0))[1] == "claim_while_unknown"
    assert ask.offline_answer(presence_state(False, 0)) == ask.TRUE_LINES["unknown"]


@pytest.mark.parametrize(
    ("reply", "presence", "replaced"),
    [
        ("Yes, I see you.", "absent", "sees_while_absent"),
        ("I can see that you're at your desk.", "absent", "sees_while_absent"),
        ("You look great on camera!", "absent", "sees_while_absent"),
        ("you're showing up fine", "absent", "sees_while_absent"),
        ("I'm able to see you.", "absent", "sees_while_absent"),
        ("I'm not able to see you right now.", "present", "not_sees_while_present"),
        ("I'm not able to see you right now.", "absent", None),
        ("I see you have five years in sales.", "absent", None),
        ("Great, I see you next week then.", "absent", None),
    ],
)
def test_reply_check_catches_the_wider_seeing_claims(reply: str, presence: str, replaced: str | None) -> None:
    assert ask.check_reply(reply, presence)[1] == replaced


def test_face_verdict_fails_on_a_false_trigger() -> None:
    lab = PresenceLab(LabConfig())
    for t in range(0, 40_000, 100):
        truth_absent = 10_000 <= t < 14_000
        rule_absent = truth_absent or 20_000 <= t < 24_000  # the second episode: the raw picture had a face
        lab.on_truth(t, 0 if truth_absent else 1)
        if lab.rule_due(t):
            lab.on_rule_sample(t, [] if rule_absent else [FACE])
        lab.tick(t)
    s = lab.summary()
    assert s["episodes"] == 2 and s["false_triggers_truth"] == 1
    assert s["verdict"].startswith("FAIL") and "false trigger" in s["verdict"] and "flicker" in s["verdict"]


def test_one_false_face_frame_does_not_move_the_left_time() -> None:
    lab = PresenceLab(LabConfig())
    for t in range(0, 20_000, 100):
        absent = t >= 10_000
        truth_faces = 1 if (not absent or t == 10_900) else 0  # one poster frame at 10.9 s
        lab.on_truth(t, truth_faces)
        if lab.rule_due(t):
            lab.on_rule_sample(t, [] if absent else [FACE])
        lab.tick(t)
    ep = lab.episodes[0]
    assert ep.gt_leave_ms == 10_000 and 1_400 <= ep.delay_ms <= 1_600


def test_gemini_reasoning_tokens_are_costed_not_errors() -> None:
    answer = {
        "choices": [{"message": {"content": json.dumps(GOOD)}}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 100, "completion_tokens_details": {"reasoning_tokens": 50}},
    }
    gem = models.HttpCaller(models.PROVIDERS["gemini"], CANARY, _Session(_Resp(200, answer)))
    res = asyncio.run(gem.call(models.vision_messages("p", b"x", "low"), max_tokens=200, timeout_s=4.0, json_mode=True, temperature=0.0))
    assert res.ok and res.error == "" and res.reasoning_tokens == 50
    m = bakeoff.metrics([bakeoff.score_row("gemini", _frame(LABELS_ONE), 1, res)], models.PROVIDERS["gemini"])
    assert m["error_rate"] == 0 and m["reasoning_tokens_avg"] == 50
    assert m["cost_per_call_usd"] == pytest.approx(models.PROVIDERS["gemini"].cost(1000, 150))


def test_people_check_uses_other_people_not_faces() -> None:
    poster = {**GOOD, "faces": "2", "other_people": "no", "objects": ["picture_or_poster"]}
    assert bakeoff.mark_row(poster, LABELS_ONE)["people"] == "correct"
    assert bakeoff.mark_row({**GOOD, "other_people": "yes"}, LABELS_ONE)["people"] == "wrong"
    assert bakeoff.mark_row({**GOOD, "other_people": "unsure"}, LABELS_ONE)["people"] == "unsure"


@pytest.mark.parametrize(
    ("text", "word"),
    [
        ("A dark-skinned guy in his twenties", "guy"),
        ("A dark-skinned guy in his twenties", "twenties"),
        ("The lady has long hairs and a beanie", "hairs"),
        ("The lady has long hairs and a beanie", "beanie"),
        ("Teenager wearing makeup, calm expression", "teenager"),
        ("Teenager wearing makeup, calm expression", "makeup"),
        ("bearded gentleman, Asian", "gentleman"),
        ("bearded gentleman, Asian", "asian"),
    ],
)
def test_forbidden_words_cover_inflections_and_more_terms(text: str, word: str) -> None:
    assert word in scene.forbidden_mentions(text)


def test_the_body_is_scrubbed_before_it_is_cut() -> None:
    body = ("x" * 285 + CANARY).encode()  # a cut at 300 characters would split the key
    caller = models.HttpCaller(models.PROVIDERS["deepseek"], CANARY, _Session(_Resp(401, body)))
    res = asyncio.run(caller.call([], max_tokens=10, timeout_s=1.0, json_mode=False, temperature=0.0))
    assert "canary" not in res.error_detail and "[key]" in res.error_detail


def test_a_broken_labels_file_is_skipped(tmp_path: Path) -> None:
    modes.make_synthetic_set(tmp_path, frames_per_scene=1)
    (tmp_path / "broken").mkdir()
    (tmp_path / "broken" / "labels.json").write_text("{not json", encoding="utf-8")
    problems: list[str] = []
    frames = bakeoff.load_labelled(tmp_path, problems)
    assert len(frames) == 4 and len(problems) == 1 and problems[0].startswith("broken")


def test_one_warm_up_call_per_model_is_not_scored(tmp_path: Path) -> None:
    modes.make_synthetic_set(tmp_path, frames_per_scene=1)
    frames = bakeoff.load_labelled(tmp_path)
    callers = models.fake_callers(["deepseek", "gemini"])
    rows = asyncio.run(bakeoff.run_bakeoff(frames, callers, repeats=1, concurrency=2))
    assert len(rows) == 8
    assert callers["deepseek"].calls == 5 and callers["gemini"].calls == 5


# The PowerShell wrapper exists on Windows only. The test is defined there and nowhere else, because
# CI (Linux) fails the watcher suite on any skipped test.
if os.name == "nt":

    def test_the_wrapper_keeps_a_comma_list_as_one_argument(tmp_path: Path) -> None:
        ps1 = ROOT / "tools" / "lexy-lab.ps1"
        cmd = f"& '{ps1}' bakeoff --dry-run --models deepseek,gemini --labelled '{tmp_path / 'none'}' --out '{tmp_path}'"
        env = {**os.environ, "LEXY_LAB_PYTHON": sys.executable, "DEEPSEEK_API_KEY": CANARY}
        out = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd],
            env=env,
            capture_output=True,
            text=True,
            timeout=180,
        )
        assert out.returncode == 0, (out.stdout + out.stderr)[-2000:]
        report = next(tmp_path.glob("*-bakeoff-dry")) / "report.md"
        assert "| Measure | deepseek | gemini |" in report.read_text(encoding="utf-8")
        assert CANARY not in out.stdout and CANARY not in out.stderr
