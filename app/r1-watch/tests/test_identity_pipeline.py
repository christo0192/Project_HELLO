"""Identity in the live pipeline: continuity flags, fusion, rejoin, restart, after-checks, capture.

Fake codec and fake embedders only (``identity_helpers``); every "person" is synthetic.
"""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path

from identity_helpers import BOT_PID, T0, Seg, build, drive, flags, identity_call, maps

from r1_watch.capture import CaptureStore
from r1_watch.contracts import CandidateMapRow, SpokenIntervention
from r1_watch.pipeline import AfterCheckOut, StillOut
from r1_watch.testing import fake_is_key


def test_a_takeover_raises_both_mismatches_and_they_are_fused() -> None:
    pipe, outs, bind = build()
    msgs = identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(200, 320, 2, 330)], seconds=320, joins=[(0, "join", 101)])
    drive(pipe, msgs)
    voice = flags(outs, "voice_mismatch")
    face = flags(outs, "face_mismatch")
    assert [f.kind for f in voice] == ["start", "end"] and [f.kind for f in face] == ["start", "end"]
    assert abs(voice[0].episode.started_ms - (T0 + 200_000)) <= 3_000
    assert abs(face[0].episode.started_ms - (T0 + 200_000)) <= 10_000
    assert voice[1].episode.measured["ended_by"] == "call_end" and face[1].episode.measured["other_modality"] == "differs"
    assert voice[1].episode.measured["other_modality"] == "differs"  # "both differ" for the panel
    assert face[0].episode.participant_id == 101 and face[0].episode.role == "candidate"
    stills = {o.detection_id for o in outs if isinstance(o, StillOut)}
    assert face[0].episode.detection_id in stills and voice[0].episode.detection_id not in stills
    h = pipe.health_fields()
    assert pipe.enrol_words() == ("done", "done") and h["busy_ms"] >= 0


def test_an_honest_call_raises_no_same_person_flag() -> None:
    pipe, outs, bind = build()
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 400, 1, 220)], seconds=400, joins=[(0, "join", 101)]))
    assert flags(outs, "voice_mismatch") == flags(outs, "face_mismatch") == flags(outs, "identity_after_rejoin") == []
    assert pipe.enrol_words() == ("done", "done")


def test_only_the_voice_changes_so_the_face_matches() -> None:
    pipe, outs, bind = build()
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(200, 320, 1, 330)], seconds=320, joins=[(0, "join", 101)]))
    voice = flags(outs, "voice_mismatch")
    assert voice and not flags(outs, "face_mismatch")
    assert voice[-1].episode.measured["other_modality"] == "matches"


def test_rejoin_with_the_same_person_is_decided_by_face() -> None:
    pipe, outs, bind = build()
    joins = [(0, "join", 101), (200, "leave", 101), (204, "join", 102)]
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(205, 300, 1, 220, pid=102)], seconds=300, joins=joins))
    rows = [(m.participant_id, m.role, m.decided_by) for m in maps(outs)]
    assert rows == [(101, "candidate", "rule"), (102, "provisional", "rule"), (102, "candidate", "face")]
    decided = maps(outs)[-1]
    assert decided.at_ms - (T0 + 204_000) <= 30_000
    assert not flags(outs, "identity_after_rejoin") and pipe.tracker.candidate_id == 102


def test_rejoin_by_someone_else_raises_identity_after_rejoin_and_stays_provisional() -> None:
    pipe, outs, bind = build()
    joins = [(0, "join", 101), (200, "leave", 101), (204, "join", 102)]
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(205, 300, 2, 330, pid=102)], seconds=300, joins=joins))
    rejoin = flags(outs, "identity_after_rejoin")
    assert [f.kind for f in rejoin] == ["complete"]
    ep = rejoin[0].episode
    assert ep.participant_id == 102 and ep.role == "provisional" and ep.started_ms == T0 + 204_000
    assert (ep.measured["face_result"], ep.measured["voice_result"], ep.measured["other_modality"]) == ("differ", "differ", "differs")
    assert pipe.tracker.role_of(102) == "provisional"
    assert [o for o in outs if isinstance(o, StillOut) and o.detection_id == ep.detection_id]


def test_rejoin_with_voice_only_when_the_camera_stays_off() -> None:
    pipe, outs, bind = build()
    joins = [(0, "join", 101), (200, "leave", 101), (204, "join", 102)]
    msgs = list(identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(205, 320, 1, 220, pid=102)], seconds=320, joins=joins))
    msgs = [m for m in msgs if not (m["event"] == "video_separate_h264.data" and m["data"]["data"]["participant"]["id"] == 102)]
    drive(pipe, msgs)
    assert maps(outs)[-1].participant_id == 102 and maps(outs)[-1].decided_by == "voice"


def test_after_a_restart_enrol_is_restarted_and_the_rejoin_stays_open() -> None:
    pipe, outs, bind = build()
    bind = replace(bind, candidate_map=(CandidateMapRow(101, "candidate", "rule", T0 - 60_000),))
    pipe, outs, bind = build(bind)
    joins = [(200, "leave", 101), (204, "join", 102)]
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(205, 320, 2, 330, pid=102)], seconds=320, joins=joins))
    assert pipe.enrol_words() == ("restarted", "restarted")
    assert not flags(outs, "identity_after_rejoin")
    assert [m.role for m in maps(outs) if m.participant_id == 102] == ["provisional"]


def test_audio_only_call_runs_voice_and_reports_face_off() -> None:
    pipe, outs, bind = build(video=False)
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(200, 300, 2, 330)], seconds=300, joins=[(0, "join", 101)]))
    assert flags(outs, "voice_mismatch") and not flags(outs, "face_mismatch")
    assert pipe.enrol_words() == ("off", "done")
    assert flags(outs, "voice_mismatch")[-1].episode.measured["other_modality"] == "unavailable"


def test_disabled_same_person_rules_never_flag_and_report_off() -> None:
    from r1_watch.testing import default_bind

    off = {"enabled": False, "engine": "pb", "action": "record"}
    bind = default_bind(rules={"voice_mismatch": off, "face_mismatch": off, "identity_after_rejoin": off})
    pipe, outs, bind = build(bind)
    drive(pipe, identity_call(bind.recall_bot_id, [Seg(0, 200, 1, 220), Seg(200, 320, 2, 330)], seconds=320, joins=[(0, "join", 101)]))
    assert not flags(outs, "voice_mismatch") and not flags(outs, "face_mismatch")
    assert pipe.enrol_words() == ("off", "off")


# ── after-checks (addendum A6) ──────────────────────────────────────────────


def _ack_and_speak(pipe, outs, rule_id: str, spoken_ms: int) -> str:  # type: ignore[no-untyped-def]
    ep = flags(outs, rule_id)[0].episode
    flag8 = ep.detection_id.replace("-", "")[:8]
    pipe.flag_acknowledged(ep.detection_id, flag8)
    pipe.interventions_spoken((SpokenIntervention(flag8, rule_id, spoken_ms),))
    return flag8


def test_liveness_done_after_the_routine_check_line() -> None:
    pipe, outs, bind = build()
    bot = bind.recall_bot_id
    first = list(
        identity_call(bot, [Seg(0, 200, 1, 220), Seg(200, 260, 2, 330)], seconds=260, joins=[(0, "join", 101)], bot_speaks=[(1, 3)])
    )
    drive(pipe, first, finish=False)
    flag8 = _ack_and_speak(pipe, outs, "voice_mismatch", T0 + 262_000)
    # Lexy speaks 262..270 s on the bot's stream; the candidate turns the head to 30 degrees and
    # back while answering (one face, voice present)
    from fake_recall import audio_message, video_message

    from r1_watch.testing import face_spec, fake_video_payload, silence_pcm, tone_pcm

    msgs = []
    for i in range(0, 1200):
        sec = 260 + i / 10
        t = T0 + int(sec * 1000)
        yaw = 30.0 if 272 <= sec < 275 else 0.0
        talking = 271 <= sec < 285
        msgs.append(video_message(bot, 101, t, fake_video_payload(faces=[face_spec(who=1, yaw=yaw)], key=i % 20 == 0)))
        msgs.append(audio_message(bot, 101, t, tone_pcm(100, freq=220) if talking else silence_pcm(100)))
        msgs.append(audio_message(bot, BOT_PID, t, tone_pcm(100, freq=400) if 262 <= sec < 270 else silence_pcm(100)))
    drive(pipe, msgs)
    checks = [o.result for o in outs if isinstance(o, AfterCheckOut)]
    assert len(checks) == 1 and checks[0].flag8 == flag8
    assert checks[0].liveness_response == "done" and checks[0].after_check == "resolved"  # voice matches again


def test_liveness_not_done_when_the_head_never_turns_and_plain_after_check_for_face_absent() -> None:
    pipe, outs, bind = build()
    bot = bind.recall_bot_id
    segs = [Seg(0, 200, 1, 220), Seg(200, 260, 2, 330), Seg(260, 400, 2, 330)]
    drive(pipe, identity_call(bot, segs, seconds=400, joins=[(0, "join", 101)]), finish=False)
    _ack_and_speak(pipe, outs, "voice_mismatch", T0 + 262_000)
    pipe.tick(T0 + 400_000)
    pipe.finish()
    result = next(o.result for o in outs if isinstance(o, AfterCheckOut))
    assert result.liveness_response == "not_done" and result.after_check == "persisted"


def test_face_absent_after_check_resolved_when_the_face_comes_back() -> None:
    from fake_recall import synthetic_call

    pipe, outs, bind = build()
    drive(pipe, synthetic_call(bind.recall_bot_id, T0, seconds=120, absent=(30, 50)), finish=False)
    _ack_and_speak(pipe, outs, "face_absent", T0 + 40_000)
    pipe.finish()
    result = next(o.result for o in outs if isinstance(o, AfterCheckOut))
    assert result.after_check == "resolved" and result.liveness_response is None


def test_unknown_flag8_and_unspoken_flags_produce_nothing() -> None:
    from fake_recall import synthetic_call

    pipe, outs, bind = build()
    drive(pipe, synthetic_call(bind.recall_bot_id, T0, seconds=80, absent=(30, 50)), finish=False)
    pipe.interventions_spoken((SpokenIntervention("deadbeef", "participant_joined", T0 + 40_000),))
    pipe.finish()
    assert not [o for o in outs if isinstance(o, AfterCheckOut)]


# ── capture through the pipeline, and nothing biometric on disk ────────────


def test_capture_is_a_stream_copy_of_the_candidates_own_packets(tmp_path: Path) -> None:
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    from r1_watch.testing import default_bind

    bind = default_bind()
    cap = store.open(bind.booking_id, is_key=fake_is_key)
    pipe, outs, bind = build(bind, capture=cap)
    msgs = list(identity_call(bind.recall_bot_id, [Seg(0, 30, 1, 220), Seg(0, 30, 3, 500, pid=103)], seconds=30, joins=[(0, "join", 101)]))
    drive(pipe, msgs)
    folder = next((tmp_path / "cap").iterdir())
    names = sorted(p.name for p in folder.iterdir())
    # the other guest is not captured; B3 adds the candidate's energy envelope (no audio), the map
    # rows (compose keeps only the candidate) and the socket's session span
    assert names == ["meta.json", "p101-webcam.h264", "p101-webcam.idx", "p101.nrg", "roles.jsonl", "sessions.jsonl"]
    roles = [json.loads(line) for line in (folder / "roles.jsonl").read_text().splitlines()]
    assert {r["p"] for r in roles if r["role"] == "candidate"} == {101} and all(set(r) == {"p", "role", "t"} for r in roles)
    assert len((folder / "p101.nrg").read_bytes()) % 16 == 0
    sent = b"".join(
        __import__("base64").b64decode(m["data"]["data"]["buffer"])
        for m in msgs
        if m["event"] == "video_separate_h264.data" and m["data"]["data"]["participant"]["id"] == 101
    )
    kept = (folder / "p101-webcam.h264").read_bytes()
    # byte-identical (no re-encode), from the first key frame after the candidate was established
    # (task B4: nothing is captured while the candidate is unclear)
    assert sent.endswith(kept) and len(kept) >= len(sent) // 2
    assert set(json.loads((folder / "meta.json").read_text())) == {"created_ms", "v"}
    assert bind.booking_id not in str(folder) and len((folder / "p101-webcam.idx").read_bytes()) % 20 == 0


def test_nothing_biometric_is_written_to_disk_or_logged(tmp_path: Path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    """A whole takeover call (both engines, rejoin, flags): the working folder gains nothing, and the
    only files the watcher writes are the capture layout; no float vector reaches any output."""
    import numpy as np

    monkeypatch.chdir(tmp_path)
    store = CaptureStore(str(tmp_path / "cap"), min_free_bytes=0)
    from r1_watch.testing import default_bind

    bind = default_bind()
    pipe, outs, bind = build(bind, capture=store.open(bind.booking_id, is_key=fake_is_key))
    joins = [(0, "join", 101), (200, "leave", 101), (204, "join", 102)]
    segs = [Seg(0, 200, 1, 220), Seg(205, 300, 2, 330, pid=102)]
    saved: list[str] = []
    monkeypatch.setattr(np, "save", lambda *a, **k: saved.append("save"))
    monkeypatch.setattr(np, "savez", lambda *a, **k: saved.append("savez"))
    drive(pipe, identity_call(bind.recall_bot_id, segs, seconds=300, joins=joins))
    assert saved == []
    files = sorted(str(p.relative_to(tmp_path)).replace(os.sep, "/") for p in tmp_path.rglob("*") if p.is_file())
    allowed = {"meta.json", "p101-webcam.h264", "p101-webcam.idx", "p102-webcam.h264", "p102-webcam.idx"}
    allowed |= {"p101.nrg", "p102.nrg", "bot.nrg", "roles.jsonl", "sessions.jsonl"}  # envelopes and map rows (B3)
    assert files and all(f.startswith("cap/") and f.rsplit("/", 1)[1] in allowed for f in files), files
    for out in outs:
        measured = getattr(getattr(out, "episode", None), "measured", {}) or {}
        assert all(isinstance(v, (int, float, str, bool)) for v in measured.values())
        assert len(measured) < 40
    assert not pipe.identity.has_templates()
