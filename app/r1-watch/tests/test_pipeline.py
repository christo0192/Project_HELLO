"""The call pipeline over Recall-shaped messages, with the deterministic fakes."""

from __future__ import annotations

from dataclasses import replace

from fake_recall import audio_message, participant_event, synthetic_call, video_message

from r1_watch.contracts import CandidateMapRow
from r1_watch.engines import AnalysisPool
from r1_watch.pipeline import CallPipeline, FlagOut, MapOut, PipelineDeps, StillOut
from r1_watch.testing import (
    FakeDecoder,
    FakeFaceAnalyser,
    FakeStillEncoder,
    default_bind,
    face_spec,
    fake_vad,
    fake_video_payload,
    silence_pcm,
    tone_pcm,
)

T0 = 1_765_000_000_000


def build(bind=None, *, video: bool = True):  # type: ignore[no-untyped-def]
    bind = bind or default_bind(video=video)
    outs: list = []
    analyser = FakeFaceAnalyser()
    deps = PipelineDeps(
        vad=fake_vad(),
        face_pool=AnalysisPool([analyser]),
        decoder_factory=FakeDecoder,
        still_encoder=FakeStillEncoder(),
        analysis_timeout_s=1.0,
    )
    return CallPipeline(bind, deps, outs.append), outs, analyser, bind


def drive(pipe: CallPipeline, msgs, wall_offset: int = 500) -> None:  # type: ignore[no-untyped-def]
    last = None
    for msg in msgs:
        pipe.handle(msg, 0)
        now = pipe.media_now
        if now is not None and (last is None or now - last >= 200):
            pipe.tick(now + wall_offset)
            last = now


def flags(outs: list) -> list[FlagOut]:
    return [o for o in outs if isinstance(o, FlagOut)]


def test_a_full_call_establishes_the_candidate_and_records_an_absence_with_stills() -> None:
    pipe, outs, analyser, bind = build()
    msgs = list(synthetic_call(bind.recall_bot_id, T0, seconds=90, absent=(30, 45)))
    # live wall clock = media clock + 500 ms (well under the stale limit)
    last = None
    for msg in msgs:
        pipe.handle(msg, (pipe.media_now or T0) + 500)
        if pipe.media_now is not None and (last is None or pipe.media_now - last >= 200):
            pipe.tick(pipe.media_now + 500)
            last = pipe.media_now
    pipe.finish()
    maps = [o.write for o in outs if isinstance(o, MapOut)]
    assert maps[0].participant_id == 101 and maps[0].role == "candidate" and maps[0].at_ms == T0 + 10_000
    fl = flags(outs)
    assert [(f.kind, f.episode.rule_id) for f in fl] == [("start", "face_absent"), ("end", "face_absent")]
    assert fl[0].episode.started_ms == T0 + 30_000 and fl[1].episode.ended_ms == T0 + 45_000
    stills = [o for o in outs if isinstance(o, StillOut)]
    assert sorted(s.n for s in stills) == [1, 2, 3] and all(s.jpeg.startswith(b"\xff\xd8") for s in stills)
    h = pipe.health_fields()
    assert h["frames_decoded"] > 800 and h["frames_analysed"] > 150 and h["frames_skipped"] == 0
    assert h["cam_src_height_p50"] == 720 and h["cam_share_ge_720_pct"] == 100
    assert h["speech_s"] > 40 and h["first_live_frame_abs_ms"] == T0 and 400 <= h["lag_p95_ms"] <= 500
    assert analyser.crops > 0  # 5-a-second crops while the candidate spoke


def test_messages_from_another_bot_close_the_socket() -> None:
    pipe, _outs, _a, bind = build()
    other_bot = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    assert pipe.handle(participant_event(bind.recall_bot_id, "join", 101, T0), T0) is None
    assert pipe.handle(participant_event(other_bot, "join", 101, T0), T0) == "bot_mismatch"


def test_invalid_messages_are_counted_not_fatal() -> None:
    pipe, _o, _a, bind = build()
    bad = [
        {"event": "transcript.data", "data": {}},
        {"event": "audio_separate_raw.data"},
        {"event": "audio_separate_raw.data", "data": {"bot": {"id": bind.recall_bot_id}, "data": {"timestamp": {"absolute": "nope"}}}},
        audio_message(bind.recall_bot_id, 101, T0, b"x"),
    ]
    bad[-1]["data"]["data"]["buffer"] = "!!!not base64!!!"
    for msg in bad:
        assert pipe.handle(msg, T0) is None
    assert pipe.invalid_messages == 4


def test_video_off_runs_audio_only() -> None:
    pipe, outs, analyser, bind = build(video=False)
    drive(pipe, synthetic_call(bind.recall_bot_id, T0, seconds=40, absent=(10, 30)))
    pipe.finish()
    assert analyser.calls == 0 and flags(outs) == [] and pipe.health_fields()["frames_decoded"] == 0


def test_stale_frames_are_skipped_not_analysed() -> None:
    pipe, outs, analyser, bind = build()
    pipe.handle(participant_event(bind.recall_bot_id, "join", 101, T0), T0)
    for i in range(20):
        t = T0 + i * 100
        pipe.handle(video_message(bind.recall_bot_id, 101, t, fake_video_payload(faces=[face_spec()], key=i == 0)), t + 15_000)
    assert analyser.calls == 0 and pipe.frames_skipped == 20 and pipe.health_fields()["lag_p95_ms"] >= 15_000


def test_decoding_waits_for_a_keyframe_and_backlog_drop_resyncs() -> None:
    pipe, _o, analyser, bind = build()
    pipe.handle(participant_event(bind.recall_bot_id, "join", 101, T0), T0)
    for i in range(5):
        pipe.handle(video_message(bind.recall_bot_id, 101, T0 + i * 100, fake_video_payload(faces=[face_spec()], key=False)), T0)
    assert pipe.frames_decoded == 0
    pipe.handle(video_message(bind.recall_bot_id, 101, T0 + 600, fake_video_payload(faces=[face_spec()], key=True)), T0 + 600)
    assert pipe.frames_decoded == 1
    pipe.drop_video_backlog(101, "webcam", 7)
    pipe.handle(video_message(bind.recall_bot_id, 101, T0 + 700, fake_video_payload(faces=[face_spec()], key=False)), T0 + 700)
    assert pipe.frames_decoded == 1 and pipe.frames_skipped == 7


def test_another_human_talking_is_recorded_as_other_participant_speech() -> None:
    pipe, outs, _a, bind = build()
    bot = bind.recall_bot_id
    msgs = [participant_event(bot, "join", 101, T0)]
    for i in range(0, 300):  # 30 s; the candidate sits silently on camera
        t = T0 + i * 100
        msgs.append(video_message(bot, 101, t, fake_video_payload(faces=[face_spec()], key=i % 20 == 0)))
        msgs.append(audio_message(bot, 101, t, silence_pcm(100)))
    msgs.append(participant_event(bot, "join", 202, T0 + 30_000))
    for i in range(0, 700):  # the joiner talks for 8 s, then 62 s quiet
        t = T0 + 30_000 + i * 100
        msgs.append(audio_message(bot, 202, t, tone_pcm(100) if i < 80 else silence_pcm(100)))
        msgs.append(audio_message(bot, 101, t, silence_pcm(100)))
    drive(pipe, msgs)
    pipe.finish()
    maps = [o.write for o in outs if isinstance(o, MapOut)]
    assert [(m.participant_id, m.role) for m in maps] == [(101, "candidate"), (202, "other")]
    other = [f for f in flags(outs) if f.episode.rule_id == "other_participant_speech"]
    assert [f.kind for f in other] == ["start", "end"]
    assert other[0].episode.participant_id == 202 and other[0].episode.role == "other"
    assert not [o for o in outs if isinstance(o, StillOut) and o.detection_id == other[0].episode.detection_id]


def test_two_guests_from_the_start_raise_candidate_unclear() -> None:
    pipe, outs, _a, bind = build()
    bot = bind.recall_bot_id
    msgs = [participant_event(bot, "join", 101, T0), participant_event(bot, "join", 102, T0)]
    for i in range(0, 150):
        t = T0 + i * 100
        msgs.append(audio_message(bot, 101, t, silence_pcm(100)))
    msgs.append(participant_event(bot, "leave", 102, T0 + 15_000))
    for i in range(150, 300):
        msgs.append(audio_message(bot, 101, T0 + i * 100, silence_pcm(100)))
    drive(pipe, msgs)
    pipe.finish()
    unclear = [f for f in flags(outs) if f.episode.rule_id == "candidate_unclear"]
    assert [f.kind for f in unclear] == ["start", "end"]
    assert unclear[0].episode.role == "provisional" and unclear[0].episode.measured["guests"] == 2
    assert unclear[0].settings.reported_engine == "events"
    assert pipe.health_fields()["candidate_ambiguous_s"] == 15


def test_a_disabled_rule_never_runs_and_the_bind_map_is_sticky() -> None:
    bind = default_bind(
        rules={
            "face_absent": {
                "enabled": False,
                "engine": "pb",
                "action": "record",
                "thresholds": {"absent_s": 5, "min_frame_coverage": 0.7, "absent_ratio": 0.9},
            }
        }
    )
    bind = replace(bind, candidate_map=(CandidateMapRow(101, "candidate", "rule", T0 - 60_000),))
    pipe, outs, _a, bind = build(bind)
    drive(pipe, synthetic_call(bind.recall_bot_id, T0, seconds=40, absent=(5, 30)))
    pipe.finish()
    assert flags(outs) == []
    assert not [o for o in outs if isinstance(o, MapOut) and o.write.role == "candidate"]  # already known


def test_screen_share_excludes_head_samples() -> None:
    pipe, outs, _a, bind = build()
    bot = bind.recall_bot_id
    msgs = [participant_event(bot, "join", 101, T0), participant_event(bot, "screenshare_on", 101, T0 + 1_000)]
    for i in range(0, 250):  # 25 s talking with the head turned, while sharing
        t = T0 + i * 100
        msgs.append(
            video_message(bot, 101, t, fake_video_payload(faces=[face_spec(yaw=50, lip_open=0.14 if i % 2 else 0.02)], key=i % 20 == 0))
        )
        msgs.append(audio_message(bot, 101, t, tone_pcm(100) if i < 200 else silence_pcm(100)))
    drive(pipe, msgs)
    pipe.finish()
    assert [f for f in flags(outs) if f.episode.rule_id == "head_turned_while_speaking"] == []


def test_episode_cap_per_rule() -> None:
    from r1_watch import pipeline as pl

    pipe, outs, _a, bind = build()
    old = pl.MAX_EPISODES_PER_RULE
    pl.MAX_EPISODES_PER_RULE = 2
    try:
        bot = bind.recall_bot_id
        msgs = [participant_event(bot, "join", 101, T0)]
        for i in range(0, 1200):  # 120 s: face for 10 s, gone for 10 s, repeating
            t = T0 + i * 100
            gone = (i // 100) % 2 == 1
            msgs.append(video_message(bot, 101, t, fake_video_payload(faces=[] if gone else [face_spec()], key=i % 20 == 0)))
        drive(pipe, msgs)
        pipe.finish()
    finally:
        pl.MAX_EPISODES_PER_RULE = old
    absent = [f for f in flags(outs) if f.episode.rule_id == "face_absent"]
    assert [f.kind for f in absent] == ["start", "end", "start", "end"]
