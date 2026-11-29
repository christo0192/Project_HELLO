"""Lazy real SDK adapter. No rooms, SIP, worker clients, or database clients.

Production supplies AgentSession/provider construction, phone Agent subclass,
prompt/stream guards and native coordinator. S12 supplies the strict memory API.
This is an audio transport rehearsal, not the outer worker lifecycle.
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager, ExitStack
from contextvars import ContextVar
import hashlib
import inspect
import json
import math
import os
from pathlib import Path
import re
import time
from unittest.mock import patch
from urllib.parse import urlsplit

from tools.m036_live_audio import (CALLER_MODEL, CALLER_VOICE, RATE, FRAME_SECONDS, Behaviour,
                                    Caller, ClipCache, Pacer, Recorder, Timeline, samples)
from tools.m036_live_evidence import install_redaction, repeat_breakdown, semantic_checks
from tools.r1_stt_ab import redact
from tools.m036_simulator_api import StrictPhoneApi
from tools import m036_simulator_sdk as sdkio

PROVIDER_HOSTS = {"api.sarvam.ai", "api.deepseek.com", "api.openai.com",
                  "generativelanguage.googleapis.com"}
ACTIVE_TRACE = ContextVar("s17_trace", default=None)
#: Bot playout frames buffered before capture_frame waits (back-pressure only).
OUTPUT_QUEUE_FRAMES = 400


def read_environment(path):
    """Parse dotenv without shell expansion; never return any value in errors."""
    values = {}
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, separator, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if not separator or not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
            raise ValueError("invalid env file assignment")
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        else:
            value = value.split(" #", 1)[0].strip()
        values[key] = value
    if not values.get("SARVAM_API_KEY") or not values.get("PHONE_LLM_API_KEY"):
        raise ValueError("env file needs SARVAM_API_KEY and PHONE_LLM_API_KEY")
    if not values.get("PHONE_PRIMARY_MODEL") or not values.get("PHONE_LLM_SDK"):
        raise ValueError("pin PHONE_PRIMARY_MODEL and PHONE_LLM_SDK in env file")
    sdk = values["PHONE_LLM_SDK"].strip().lower()
    if sdk not in {"google", "openai"}:
        raise ValueError("unsupported PHONE_LLM_SDK")
    if sdk == "openai" and not values.get("PHONE_LLM_BASE_URL"):
        raise ValueError("pin PHONE_LLM_BASE_URL for OpenAI-compatible SDK")
    if values.get("PHONE_LLM_BASE_URL"):
        parsed = urlsplit(values["PHONE_LLM_BASE_URL"])
        if parsed.scheme != "https" or parsed.hostname not in PROVIDER_HOSTS or parsed.username or parsed.password:
            raise ValueError("LLM endpoint must be an allowlisted provider HTTPS endpoint")
        if parsed.hostname == "api.deepseek.com" and values.get("PHONE_LLM_REASONING_EFFORT") != "none":
            raise ValueError("DeepSeek requires PHONE_LLM_REASONING_EFFORT=none")
    return values


SECRET_KEY_NAME = re.compile(r"(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$")


def secrets_from(values):
    """Credential VALUES to scrub. Names must END in KEY/TOKEN/SECRET/PASSWORD
    (so PHONE_JUDGE_MAX_TOKENS=256 is not one) and short values are never
    treated as secrets (redacting '0' or '256' would corrupt every number)."""
    return tuple(value for key, value in values.items()
                 if value and len(value) >= 8 and SECRET_KEY_NAME.search(key))


def configuration(values, arm):
    public = {k: v for k, v in values.items() if k.startswith("PHONE_") and
              not any(part in k for part in ("KEY", "TOKEN", "SECRET", "PASSWORD", "URL"))}
    public.update(arm=arm, stt="saaras:v3" if arm == "today" else "saaras:v4",
                  tts="bulbul:v3" if arm == "today" else "bulbul:v4-flash",
                  voice="simran" if arm == "today" else "simran_en_conversation")
    # Fingerprint credentials to prevent silently resuming a different account;
    # only the final mixed digest is persisted, never individual key hashes.
    digest = hashlib.sha256(json.dumps({"env": values, "arm": arm}, sort_keys=True).encode()).hexdigest()
    return public, digest


VOICE_ROOT = Path(__file__).resolve().parents[1]
#: Fly operational settings that would point the rig at a worker, database,
#: LiveKit project or scorer. None of them is a conversation setting.
EXCLUDED_PROFILE_PREFIXES = ("SUPABASE_", "LIVEKIT_", "WORKER_", "SCORING_", "DATABASE_")
EXCLUDED_PROFILE_KEYS = {"API_BASE", "PHONE_AGENT_NAME", "PHONE_PER_MACHINE_AGENT_NAME"}
#: Keys the rig owns per arm; neither the env file nor --profile-env may move them.
ARM_OWNED = {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION", "PHONE_STT_SHADOW",
             "SARVAM_STT_MODEL", "SARVAM_TTS_MODEL", "SARVAM_TTS_VOICE",
             "PHONE_SAARAS_V4", "PHONE_BULBUL_V4", "PHONE_BULBUL_V4_VOICE"}
ARM_EXPECTED = {
    "today": {"stt": "saaras:v3", "tts": "bulbul:v3", "voice": "simran"},
    "new": {"stt": "saaras:v4", "tts": "bulbul:v4-flash", "voice": "simran_en_conversation"},
}
#: The phone's production negative-VAD tuning (M036 risk plan section C).
PHONE_STT_PARAMS = {"negative_speech_threshold": .55, "negative_frames_count": 22,
                    "negative_frames_window": 28}


def production_profile(path=None):
    """The deployed phone app's [env] (fly.phone.toml), minus operational keys."""
    import tomllib
    path = Path(path) if path else VOICE_ROOT / "fly.phone.toml"
    env = tomllib.loads(path.read_text(encoding="utf-8")).get("env", {})
    return {key: str(value) for key, value in env.items()
            if key not in EXCLUDED_PROFILE_KEYS and not key.startswith(EXCLUDED_PROFILE_PREFIXES)}


def read_profile_overrides(path):
    """Non-secret PHONE_* overrides (e.g. every bundle child = on for the new arm)."""
    values = {}
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        key, value = key.strip(), value.strip().strip("\"'")
        if not separator or not re.fullmatch(r"PHONE_[A-Z0-9_]+", key):
            raise ValueError("profile overrides accept PHONE_* assignments only")
        if any(part in key for part in ("KEY", "TOKEN", "SECRET", "PASSWORD")):
            raise ValueError("profile overrides must not carry credentials")
        values[key] = value
    return values


def arm_environment(values, arm, profile, overrides=None):
    """The exact process environment one arm runs under, plus ignored key names.

    Base = the deployed phone [env]. The env file adds credentials and the
    LLM settings Fly keeps as secrets; it cannot move a key the production
    profile pins. ``overrides`` are explicit, recorded PHONE_* choices. The
    arm owns model/voice/master keys: ``today`` forces the M036 master OFF, so
    any child flag left ON must reproduce the baseline (flag-OFF equivalence).
    """
    if arm not in ARM_EXPECTED:
        raise ValueError("unknown arm")
    env = dict(profile)
    ignored = sorted(key for key in values if key in profile or key in ARM_OWNED)
    env.update({key: value for key, value in values.items() if key not in ignored})
    env.update({key: value for key, value in (overrides or {}).items() if key not in ARM_OWNED})
    env.update(PHONE_M036_SIMULATION="off", PHONE_STT_SHADOW="off",
               SARVAM_STT_MODEL="saaras:v3", SARVAM_TTS_MODEL="bulbul:v3", SARVAM_TTS_VOICE="simran")
    if arm == "today":
        env["PHONE_M036_BUNDLE"] = "off"
        for key in ("PHONE_SAARAS_V4", "PHONE_BULBUL_V4"):
            if (overrides or {}).get(key):
                env[key] = overrides[key]  # left as given: master OFF must neutralise it
    else:
        env.update(PHONE_M036_BUNDLE="on", PHONE_SAARAS_V4="on", PHONE_BULBUL_V4="on",
                   PHONE_BULBUL_V4_VOICE=ARM_EXPECTED["new"]["voice"])
    return env, ignored


def check_effective(arm, observed, *, expected_tts_pace=None):
    """Refuse to record a run whose constructed providers are not the arm's.

    ``expected_tts_pace`` (the new arm on the production S10 seam): the pace
    the profile configures (PHONE_BULBUL_V4_PACE); the constructed TTS must
    carry exactly that number, so a run proves the pace it ran at.
    """
    expected = ARM_EXPECTED[arm]
    wrong = sorted(key for key in expected if observed.get(key) != expected[key])
    if expected_tts_pace is not None:
        pace = observed.get("tts_pace")
        if (isinstance(pace, bool) or not isinstance(pace, (int, float))
                or abs(float(pace) - float(expected_tts_pace)) > 1e-9):
            wrong.append("tts_pace")
    if wrong:
        raise ProfileMismatch("constructed providers differ from arm %s: %s" % (arm, ", ".join(wrong)))
    return True


class ProfileMismatch(RuntimeError):
    pass


@contextmanager
def provider_only_network():
    """Deny HTTP/WS to anything except known inference services.

    SDK clients use httpx/aiohttp; redirect targets are checked by aiohttp's
    per-request hook too. No general-purpose API object is given to the agent.
    """
    import aiohttp
    import httpx
    original_aio = aiohttp.ClientSession._request
    original_http = httpx.AsyncClient.send

    def allowed(url):
        parsed = urlsplit(str(url))
        if parsed.hostname not in PROVIDER_HOSTS or parsed.scheme not in {"https", "wss"}:
            raise AssertionError("test rig forbids non-provider network")
        if any(part in parsed.path.lower() for part in ("/candidates", "/dial", "/rest/v1", "/rpc/", "/phone/")):
            raise AssertionError("test rig forbids worker/database/dial routes")

    async def aio_request(self, method, url, **kwargs):
        allowed(url)
        kwargs["allow_redirects"] = False
        return await original_aio(self, method, url, **kwargs)

    async def http_send(self, request, **kwargs):
        allowed(request.url)
        kwargs["follow_redirects"] = False
        return await original_http(self, request, **kwargs)

    with patch.object(aiohttp.ClientSession, "_request", aio_request), patch.object(httpx.AsyncClient, "send", http_send):
        yield


def energy_vad():
    """Explicit fallback with production default 50 ms start / 250 ms end.

    This cannot establish Silero parity. Every fallback run is INSUFFICIENT.
    """
    from livekit.agents import vad

    class Energy(vad.VAD):
        def __init__(self):
            super().__init__(capabilities=vad.VADCapabilities(update_interval=.02))

        def stream(self):
            return Stream(self)

    class Stream(vad.VADStream):
        async def _main_task(self):
            speaking = False
            voice = quiet = elapsed = 0.
            index = 0
            frames = []
            async for frame in self._input_ch:
                if not hasattr(frame, "data"):
                    continue
                duration = frame.duration
                data = samples(bytes(frame.data))
                rms = math.sqrt(sum(x * x for x in data) / max(1, len(data)))
                active = rms > 350
                voice = voice + duration if active else 0.
                quiet = 0. if active else quiet + duration
                elapsed += duration
                index += frame.samples_per_channel
                frames.append(frame)
                frames = frames[-3000:]
                kind = vad.VADEventType.INFERENCE_DONE
                if not speaking and voice >= .05:
                    kind, speaking = vad.VADEventType.START_OF_SPEECH, True
                elif speaking and quiet >= .25:
                    kind, speaking = vad.VADEventType.END_OF_SPEECH, False
                self._event_ch.send_nowait(vad.VADEvent(type=kind, samples_index=index,
                    timestamp=elapsed, speech_duration=voice, silence_duration=quiet,
                    frames=list(frames) if kind != vad.VADEventType.INFERENCE_DONE else [frame],
                    probability=float(active), speaking=speaking,
                    raw_accumulated_speech=voice, raw_accumulated_silence=quiet))
                if kind == vad.VADEventType.END_OF_SPEECH:
                    frames.clear()
    return Energy()


EOU_BOUNDS = ("min", "max")


class ConstantEOU:
    """Non-streaming turn detector with a fixed end-of-turn probability.

    Test-only bracket for hosts that cannot load turn-detector-v1-mini. The SDK
    waits the endpointing MAX delay when the probability is below the unlikely
    threshold (audio_recognition._run_eou_detection), so 0.0 reproduces "v1-mini
    scored this turn incomplete" on every turn, through the SDK's own path.
    """

    model = "rig-constant-eou"
    provider = "test-only"

    def __init__(self, probability):
        self.probability = float(probability)

    async def unlikely_threshold(self, language):
        return .5

    async def supports_language(self, language):
        return True

    async def predict_end_of_turn(self, chat_ctx, *, timeout=None):
        return self.probability


SILERO_ONNX_NOTE = ("VAD is the Silero model on onnxruntime (livekit-plugins-silero 1.6.4, its bundled "
                    "silero_vad.onnx) with production's inference.VAD(model='silero') defaults; production "
                    "runs the same model and state machine in livekit-local-inference's native runtime.")


def production_vad_defaults():
    """The options production's `inference.VAD(model="silero")` takes when, as in
    `agent._build_phone_vad`, none are passed. Read from the installed SDK so a
    version bump cannot silently drift the rig's thresholds."""
    import inspect
    from livekit.agents import inference
    names = ("min_speech_duration", "min_silence_duration", "prefix_padding_duration",
             "max_buffered_speech", "activation_threshold")
    signature = inspect.signature(inference.VAD.__init__).parameters
    return {name: signature[name].default for name in names}


def silero_onnx_vad(loader=None):
    """Silero VAD through onnxruntime, for hosts where the native runtime crashes.

    `silero.VAD.load()` at 16 kHz delegates to the (here stubbed) native
    `inference.VAD`; passing the bundled model path keeps it on onnxruntime.
    Same model, 512-sample 16 kHz window and start/end logic as production, and
    the same thresholds (production passes none, so it takes the SDK defaults).
    Returns None if the plugin, its model file or onnxruntime is absent.
    """
    try:
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            from livekit.plugins import silero
        model = Path(silero.__file__).parent / "resources" / "silero_vad.onnx"
        if not model.is_file():
            return None
        load = loader or silero.VAD.load
        return load(onnx_file_path=str(model), sample_rate=16000, force_cpu=True,
                    **production_vad_defaults())
    except Exception:
        return None


def sdk_io(timeline, recorder, notify_start, notify_end):
    """SDK interfaces backed by a paced virtual telephone, concurrently duplex.

    INTEGRATION POINT (S12 in-memory seam): this pair is the only transport the
    rig gives AgentSession. A later shared in-memory AudioInput/AudioOutput can
    replace it as long as it keeps (a) a real-time paced caller frame source,
    (b) audible-playout timing (first frame / end / cut on clear_buffer).
    """
    from livekit import rtc
    from livekit.agents.voice import io

    class Input(io.AudioInput):
        def __init__(self):
            super().__init__(label="test-only-caller")
            self.queue = asyncio.Queue(maxsize=100)
            self.pending = b""

        def feed(self, pcm):
            self.pending += pcm

        async def pump(self):
            start = timeline.now()
            frame_size = round(RATE * FRAME_SECONDS) * 2
            index = 0
            while True:
                await asyncio.sleep(max(0., start + index * FRAME_SECONDS - timeline.now()))
                frame, self.pending = self.pending[:frame_size], self.pending[frame_size:]
                frame = frame.ljust(frame_size, b"\0")
                # The queue is bounded; a stalled SDK cannot consume unbounded RAM.
                await self.queue.put(rtc.AudioFrame(frame, RATE, 1, frame_size // 2))
                index += 1

        async def __anext__(self):
            return await self.queue.get()

    class Output(io.AudioOutput):
        def __init__(self):
            super().__init__(label="test-only-telephone-playout",
                             capabilities=io.AudioOutputCapabilities(pause=False), sample_rate=RATE)
            # Unbounded, with the back-pressure in capture_frame: flush()'s
            # end-of-segment marker must never be refused. A bounded queue made
            # flush() raise QueueFull whenever a long line had filled it; the
            # marker was lost, playback_finished never fired and the line
            # "played" silent until the S02 bound cut it (rig 2026-11-29,
            # bbca7083 and 97002006: 17-20 s of rig-made dead air each).
            self.queue = asyncio.Queue()
            self.capacity = OUTPUT_QUEUE_FRAMES
            self.generation = 0
            self.played = 0.
            self.active = False
            self.started = None
            self.last_end = None
            self.frames = []
            self.segments = []
            self.starts = []
            self.pacer = Pacer(timeline.now)
            self.captured_seconds = 0.

        async def capture_frame(self, frame):
            await super().capture_frame(frame)
            # Every synthesized bot frame, played or later cut (TTS usage).
            self.captured_seconds += frame.samples_per_channel / frame.sample_rate
            # The frame belongs to the line playing NOW: a clear_buffer() during
            # the back-pressure wait must not let it play at the next line's start.
            generation = self.generation
            while self.queue.qsize() >= self.capacity:
                await asyncio.sleep(FRAME_SECONDS / 2)
            await self.queue.put((generation, bytes(frame.data)))

        def flush(self):
            super().flush()
            self.queue.put_nowait((self.generation, None))

        def clear_buffer(self):
            queued = []
            while not self.queue.empty():
                queued.append(self.queue.get_nowait())
            # A cut is also audio of THIS generation still queued between
            # segments: it was going to be heard and now never will be.
            if self.active or pending_audio(queued, self.generation):
                timeline.add("bot_cut")
            self.generation += 1
            self.finish(True)

        def finish(self, interrupted):
            if self.active:
                self.segments.append({"pcm": b"".join(self.frames), "end": timeline.now(),
                                      "start": self.started, "interrupted": interrupted})
                self.frames = []
                self.active = False
                self.last_end = timeline.now()
                notify_end(interrupted)
            self.pacer.reset()
            if self._pending_playback_count:
                self.on_playback_finished(playback_position=self.played, interrupted=interrupted)
            self.played = 0.

        async def play(self):
            while True:
                generation, pcm = await self.queue.get()
                if generation != self.generation:
                    continue
                if pcm is None:
                    self.finish(False)
                    continue
                # Split possibly large provider frames into 20ms audible chunks;
                # clear_buffer can retire a frame during its playback.
                size = round(RATE * FRAME_SECONDS) * 2
                for offset in range(0, len(pcm), size):
                    if generation != self.generation:
                        break
                    piece = pcm[offset:offset + size]
                    duration = len(piece) / (2 * RATE)
                    # Absolute schedule: no drift, no inserted silence.
                    at, gap = self.pacer.place(duration)
                    if not self.active:
                        self.active, self.started = True, at
                        self.starts.append(self.started)
                        self.on_playback_started(created_at=time.time())
                        notify_start(self.started)
                    elif gap > 0:
                        timeline.add("bot_underrun", gap=round(gap, 3))
                    recorder.add("bot", at, piece)
                    self.frames.append(piece)
                    if any(abs(x) > 200 for x in samples(piece)):
                        timeline.add("bot_voiced", t=at)
                    self.played += duration
                    await self.pacer.wait()
    return Input(), Output()


def missing_seams(phone):
    """(S03 STT seam absent, S10 TTS seam absent) in this checkout."""
    return (not hasattr(phone, "phone_saaras_v4_enabled"), not hasattr(phone, "phone_bulbul_v4_enabled"))


def pending_audio(queued, generation):
    """Whether drained playout items still held audio of ``generation``."""
    return any(item_generation == generation and pcm for item_generation, pcm in queued)


#: The rig's one call identity (attempt == session) and its dispatch epoch.
RIG_IDENTITY = "test-only-s17"
RIG_EPOCH = 1


def rig_client_class(phone):
    """S12's strict in-memory server ledger for ONE rig call. Still no network, no rows.

    `tools.m036_simulator_api.StrictPhoneApi` (the bundle's S12 simulator):
    production's own worker-event allowlist (so a live call's truthful
    `assessment.aborted` is accepted and anything else is refused), consent
    before assessment, ordered CAS on the plan's keys, identity/epoch fences,
    and every refusal or unmodelled endpoint recorded in `violations` (codes,
    no text) and failed closed. Ledger views the rig reads: `events` (posted
    worker events), `calls` (ordered operation names), `boundaries` (applied
    CAS rows), `cursor`. A current-leg violation fails the call's verdict.
    """
    class RigClient(StrictPhoneApi):
        def __init__(self, call, state=None):
            questions = [{"key": q.key, "text": q.text, "mandatory": q.mandatory, "hint": None}
                         for q in (call.questions if call is not None else ())]
            super().__init__(phone, attempt_id=RIG_IDENTITY, session_id=RIG_IDENTITY,
                             plan={"source": "role_template", "question_count": len(questions),
                                   "questions": questions})
            # The rig's gate runs as dispatch epoch RIG_EPOCH (`run_phone_gate(epoch=...)`).
            self.begin_leg(RIG_EPOCH)
    return RigClient


_LOCAL_INFERENCE = []


def local_inference_available():
    """Whether livekit-local-inference (Silero VAD + v1-mini EOU) really runs here.

    It is a hard livekit-agents 1.6.4 dependency, so production and Linux CI
    have it. The Windows native wheel crashes, and C:\tmp\r1v carries a stub
    whose constructors raise: on such a host the rig uses LABELLED fallbacks.
    """
    if not _LOCAL_INFERENCE:
        try:
            from livekit import local_inference
            local_inference.EOT()
            _LOCAL_INFERENCE.append(True)
        except Exception:
            _LOCAL_INFERENCE.append(False)
    return _LOCAL_INFERENCE[0]


def observed_providers(session, recorded=None):
    """Model ids actually constructed. Never reads or returns the api key."""
    if recorded:
        return dict(recorded)
    stt_opts = getattr(getattr(session, "stt", None), "_opts", None)
    tts_opts = getattr(getattr(session, "tts", None), "_opts", None)
    return {"stt": getattr(stt_opts, "model", None), "tts": getattr(tts_opts, "model", None),
            "voice": getattr(tts_opts, "speaker", None),
            "tts_sample_rate": getattr(tts_opts, "speech_sample_rate", None),
            "tts_pace": getattr(tts_opts, "pace", None),
            "stt_params": {key: getattr(stt_opts, key, None) for key in PHONE_STT_PARAMS},
            "stt_profile": getattr(getattr(session, "stt", None), "phone_stt_profile", None),
            "tts_profile": getattr(getattr(session, "tts", None), "phone_tts_profile", None)}


class RealProviders:
    """One scenario's real provider pipeline. ``fakes`` swaps ONLY the vendors.

    Everything between the vendors (AgentSession, local VAD/EOU, the phone
    Agent class, the gate, the native coordinator) is production code.
    """

    def __init__(self, values, arm, out, *, environment=None, fakes=None, cache_dir=None, verify="all",
                 eou_bound="min", caller="scripted", caller_limits=None, caller_seed=17):
        if verify not in {"all", "fixed", "none"}:
            raise ValueError("verify must be all, fixed or none")
        if caller not in {"scripted", "responsive"}:
            raise ValueError("caller must be scripted or responsive")
        # M036 responsive caller (test-only): the default scripted caller is
        # unchanged; "responsive" answers what the bot was HEARD to say.
        self.caller, self.caller_limits, self.caller_seed = caller, dict(caller_limits or {}), caller_seed
        if eou_bound not in EOU_BOUNDS:
            raise ValueError("eou_bound must be min or max")
        self.verify_mode = verify
        self.eou_bound = eou_bound
        self.values, self.arm, self.out = values, arm, Path(out)
        self.cache_dir = Path(cache_dir) if cache_dir else self.out / "caller-cache"
        self.environment = environment or {}
        self.fakes = fakes
        self.warnings = []
        # Host-specific declared limitations (reported, never block PASS).
        self.notes = []
        self.public, self.fingerprint = configuration(values, arm)
        self.sessions = []

    def initialize(self):
        from livekit import rtc
        from livekit.agents import Agent
        from livekit.plugins import sarvam
        # Disable unrelated repository .env discovery; only --env-file is used.
        with patch("dotenv.load_dotenv", lambda *a, **k: None):
            import agent
        import phone
        self.rtc, self.Agent, self.sarvam, self.agent_mod, self.phone = rtc, Agent, sarvam, agent, phone
        install_redaction(secrets_from(self.values))
        for logger in (agent._log, phone._log):
            if not getattr(logger, "_s17_trace_installed", False):
                original = logger._writer

                def writer(message, original=original):
                    sink = ACTIVE_TRACE.get()
                    if sink:
                        timeline, trace = sink
                        try:
                            trace.append({"kind": "coordinator_log", "t": timeline.now(),
                                          "record": json.loads(message)})
                        except (TypeError, ValueError):
                            pass
                    original(redact(message, secrets_from(self.values)))
                logger._writer = writer
                logger._s17_trace_installed = True

    async def synthesize_caller(self, text, pace):
        if self.fakes is not None:
            return await self.fakes.synthesize(text, pace)
        # Per-stream snapshot, never mutate a shared TTS's pace between callers.
        tts = self.sarvam.TTS(model=CALLER_MODEL, speaker=CALLER_VOICE,
                              pace=pace, speech_sample_rate=22050, target_language_code="en-IN")
        stream = tts.stream()
        try:
            stream.push_text(text)
            stream.end_input()
            frames = [bytes(event.frame.data) async for event in stream]
            return b"".join(frames), 22050
        finally:
            await stream.aclose()
            await tts.aclose()

    def build_session(self, vad_callback):
        sarvam, agent, phone = self.sarvam, self.agent_mod, self.phone
        patches = []
        recorded = {}
        if self.fakes is not None:
            def base_stt(**kwargs):
                recorded.update(stt=kwargs.get("model"))
                return self.fakes.stt(**kwargs)

            def base_tts(**kwargs):
                recorded.update(tts=kwargs.get("model"), voice=kwargs.get("speaker"),
                                tts_pace=kwargs.get("pace"))
                return self.fakes.tts(**kwargs)
            patches.append(patch.object(agent, "_build_phone_interviewer_llm", self.fakes.llm))
        else:
            base_stt, base_tts = sarvam.STT, sarvam.TTS
        # Production seams (S03 phone_stt / S10 phone_tts) select the new
        # profile themselves from the arm's flags. Only when this checkout
        # predates them does the rig apply a LABELLED constructor shim, on top
        # of whichever vendor factory is in use (real or fake), so the shim
        # path itself is testable offline.
        absent_stt, absent_tts = missing_seams(phone)
        shim_stt, shim_tts = self.arm == "new" and absent_stt, self.arm == "new" and absent_tts
        stt_factory, tts_factory = base_stt, base_tts
        if shim_stt:
            self.warnings.append("S03 seam absent in this checkout: rig shim builds plain saaras:v4; "
                                 "plugin 1.6.4 omits the phone VAD parameters on the wire for it.")

            def stt_factory(**kwargs):
                return base_stt(**{**kwargs, **PHONE_STT_PARAMS, "model": "saaras:v4"})
        if shim_tts:
            self.warnings.append("S10 seam absent in this checkout: rig shim builds bulbul:v4-flash "
                                 "simran_en_conversation without temperature.")

            def tts_factory(**kwargs):
                kwargs = {**kwargs, "model": "bulbul:v4-flash", "speaker": ARM_EXPECTED["new"]["voice"],
                          "speech_sample_rate": 22050}
                kwargs.pop("temperature", None)
                return base_tts(**kwargs)
        if stt_factory is not sarvam.STT:
            patches.append(patch.object(sarvam, "STT", stt_factory))
        if tts_factory is not sarvam.TTS:
            patches.append(patch.object(sarvam, "TTS", tts_factory))

        original_vad = agent._build_phone_vad
        fake_eou = self.fakes is not None and getattr(self.fakes, "eou_fallback", False)
        fake_vad = self.fakes is not None and getattr(self.fakes, "energy_vad", False)
        local = True if (fake_eou and fake_vad) else local_inference_available()
        if (fake_eou or not local) and self.eou_bound == "max":
            # The other side of the bracket: production's v1-mini scoring EVERY
            # turn incomplete, so the SDK waits the phase's MAX delay each time.
            self.public["eou"] = "bracket-max (every turn scored incomplete)"
            if not fake_eou:
                self.warnings.append("EOU BRACKET MAX: livekit-local-inference unavailable on this host; "
                                     "turn-detector-v1-mini replaced by a constant 'incomplete' score. Every "
                                     "turn waits the phase's max endpointing delay, so reply latency is an "
                                     "upper bound and cut-ins at mid-answer pauses a lower bound.")
            patches.append(patch("livekit.agents.inference.TurnDetector", lambda *a, **k: ConstantEOU(0.)))
        elif fake_eou or not local:
            # End of turn = VAD silence + production's min/max endpointing
            # delays. Production's audio EOU can only WAIT LONGER than this, so
            # latencies measured this way are a lower bound (labelled).
            self.public["eou"] = "vad-endpointing-fallback"
            if not fake_eou:
                self.warnings.append("EOU FALLBACK: livekit-local-inference unavailable on this host; "
                                     "turn-detector-v1-mini replaced by VAD endpointing (latency lower bound). "
                                     "Every turn commits at the phase's min endpointing delay; production "
                                     "waits up to the max delay when v1-mini scores the turn incomplete, so "
                                     "cut-ins at mid-answer pauses are an upper bound.")
            patches.append(patch("livekit.agents.inference.TurnDetector", lambda *a, **k: "vad"))
        else:
            self.public["eou"] = "production-turn-detector-v1-mini"

        def vad_factory(callback=None):
            if self.fakes is not None and getattr(self.fakes, "energy_vad", False):
                self.public["vad"] = "energy-fallback (fake-provider test)"
                return agent._observe_phone_vad(energy_vad(), callback)
            if not local:
                onnx = (self.fakes.silero_onnx() if self.fakes is not None
                        and hasattr(self.fakes, "silero_onnx") else silero_onnx_vad())
                if onnx is not None:
                    # Same Silero model and production thresholds on another
                    # runtime: a declared limitation, not a parity warning.
                    self.public["vad"] = "silero-onnx"
                    self.public["vad_options"] = production_vad_defaults()
                    self.notes.append(SILERO_ONNX_NOTE)
                    return agent._observe_phone_vad(onnx, callback)
                self.warnings.append("ENERGY VAD FALLBACK: Silero unavailable on this host; production VAD parity unqualified.")
                self.public["vad"] = "energy-fallback"
                return agent._observe_phone_vad(energy_vad(), callback)
            try:
                result = original_vad(callback)
                if result is None:
                    raise ImportError("local Silero absent")
                self.public["vad"] = "production-local-silero"
                return result
            except (ImportError, RuntimeError, OSError):
                self.warnings.append("ENERGY VAD FALLBACK: Silero unavailable; production VAD parity unqualified.")
                self.public["vad"] = "energy-fallback"
                return agent._observe_phone_vad(energy_vad(), callback)
        patches.append(patch.object(agent, "_build_phone_vad", vad_factory))

        # Construction is synchronous; patches are gone before the event loop
        # can schedule another call. Every session owns its provider instances.
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            session = agent._build_provider_session(phone_mode=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS,
                                                    vad_event_callback=vad_callback)
        observed = observed_providers(session, recorded if self.fakes is not None else None)
        observed.update(shim_stt=shim_stt, shim_tts=shim_tts)
        self.public["providers"] = {k: v for k, v in observed.items() if k != "api_key"}
        expected_pace = None
        if self.arm == "new" and not shim_tts:
            import phone_tts  # the S10 seam: the pace the arm's profile configures
            configured = phone_tts.v4_pace_setting()
            self.public["configured_v4_pace"] = configured if math.isfinite(configured) else None
            expected_pace = configured if math.isfinite(configured) else None
        check_effective(self.arm, observed, expected_tts_pace=expected_pace)
        return session

    async def verify(self, segments, fixed):
        """Independent STT of the PCM that was actually played, not generated text.

        One fixed model (saaras:v3 REST) for both arms so the oracle is the
        same; segments are split at 25 s for the REST duration limit.
        """
        if self.fakes is not None:
            recognize, close = None, None
        else:
            stt = self.sarvam.STT(model="saaras:v3", language="en-IN")

            async def recognize(pcm):
                event = await stt.recognize(self.rtc.AudioFrame(pcm, RATE, 1, len(pcm) // 2))
                return " ".join(alternative.text for alternative in event.alternatives[:1])
            close = stt.aclose
        rows = []
        limit = 25 * RATE * 2
        try:
            for segment in segments:
                if self.verify_mode == "none" or (self.verify_mode == "fixed" and not any(
                        r["start"] <= segment["start"] <= r["end"] for r in fixed)):
                    continue
                pcm = segment["pcm"]
                texts = []
                if self.fakes is not None:
                    texts.append(await self.fakes.recognize(pcm, segment))
                for offset in range(0, len(pcm), limit) if recognize else ():
                    piece = pcm[offset:offset + limit]
                    if len(piece) >= RATE // 5:
                        texts.append(await recognize(piece))
                matches = [r for r in fixed if r["start"] <= segment["start"] <= r["end"]]
                rows.append({"start": segment["start"], "end": segment["end"],
                             "seconds": round(len(pcm) / (2 * RATE), 3),
                             "text": " ".join(t for t in texts if t).strip(),
                             "interrupted": segment["interrupted"],
                             "fixed_text": matches[0]["text"] if matches else None})
        finally:
            if close:
                await close()
        return rows

    async def run(self, scenario, folder, *, max_seconds):
        # The whole session lifetime (``_run`` closes the session itself) runs
        # under the simulator's strict chat-item clock: on a Windows host
        # ``time.time()`` ticks every 15.6 ms, the candidate's line and the turn
        # hook's instruction tie, and the SDK would send the instruction BEFORE
        # the line, an order production on Linux never sends. Re-entrant, so
        # concurrent rig calls in one process share it. Test tool only.
        with sdkio.strict_chat_item_clock():
            try:
                return await self._run(scenario, folder, max_seconds=max_seconds)
            finally:
                ACTIVE_TRACE.set(None)

    async def _run(self, scenario, folder, *, max_seconds):
        timeline, recorder = Timeline(), Recorder()
        phone, mod = self.phone, self.agent_mod
        trace, errors, fixed, tasks = [], [], [], []
        ACTIVE_TRACE.set((timeline, trace))
        current = {"turn": None}
        finals = asyncio.Queue()
        latest_assistant, latest_assistant_anchor, latest_candidate_anchor = [None], [None], [None]
        sequence, reply_handle = [0], [None]
        prior_interrupted, speaking = {"value": False}, {"value": False}
        signals = {key: asyncio.Event() for key in ("candidate_end_requested", "reply_started", "speech_first_audio",
                    "assistant_delivery_complete", "candidate_activity", "agent_listening", "agent_activity_changed",
                    "close_event", "candidate_speech_ended")}
        state = phone.PhoneAssessmentState.parse({"ok": True, "status": "ok",
            "context": {"session_id": RIG_IDENTITY, "candidate_name": "", "status": "in_progress"},
            "plan": {"source": "role_template", "question_count": len(scenario.questions), "questions": scenario.questions},
            "progress": {"cursor": 0, "next_key": scenario.questions[0]["key"], "completed_keys": [], "plan_complete": False},
            "turns": [], "assessment_exists": False})
        state.resume_facts = {}
        client = rig_client_class(phone)(scenario.source_call(), state)
        planned = {}
        for index in range(len(scenario.questions)):
            question = state.question_at(index)
            if question is not None:
                planned[question.spoken_text] = question.key

        def add(kind, **fields):
            return timeline.add(kind, turn=current["turn"], **fields)

        def audio_start(at):
            add("bot_audio_start")
            signals["speech_first_audio"].set()
            latest_assistant_anchor[0] = round(time.time() * 1000)

        def audio_end(interrupted):
            add("bot_audio_end", interrupted=interrupted)

        input_audio, output_audio = sdk_io(timeline, recorder, audio_start, audio_end)
        latency_state = {}
        # The phone Agent, once built (production's `_m036_stale_agent()`).
        current_agent = [None]
        responsive = None
        if self.caller == "responsive":
            from tools import m036_caller_rig as caller_rig
            hearing = caller_rig.RigHearing()
            responsive = {"hearing": hearing, "speech": [None], "snapshot": {}}

            def tap(text):
                speech = hearing.start(timeline.now())
                responsive["speech"][0] = speech

                async def tapped():
                    async for chunk in text:
                        hearing.add_text(speech, chunk if isinstance(chunk, str) else "")
                        yield chunk
                return tapped()

            def audio(frame):
                speech = responsive["speech"][0]
                if speech is not None:
                    hearing.add_audio(speech, frame.samples_per_channel / frame.sample_rate, timeline.now())
            responsive.update(tap=tap, audio=audio)

        vad_marks_on = phone.phone_interrupted_credit_guard_enabled()

        def vad_event(event):
            kind = str(event.type.value)
            timeline.add("vad_" + kind)
            if vad_marks_on:
                # Production's VAD hook records the same S01 boundaries.
                mod._m036_note_vad_mark(speaking, kind, event, time.time())
            # Production parity (`_on_phone_vad_event`): S02's content-free
            # speech stamps, S04's and lane B's dispatch, in that order.
            production_vad_dispatch(mod, current_agent[0], speaking, kind, event)
            if kind == "start_of_speech":
                speaking["value"] = True
                signals["candidate_speech_ended"].clear()
            elif kind == "end_of_speech":
                speaking.update(value=False, ended_mono=time.monotonic())
                signals["candidate_speech_ended"].set()
                latency_state["local_vad_end_wall"] = time.time()

        session = self.build_session(vad_event)
        self.sessions.append(session)
        # Same observability state production threads into the coordinator
        # (its TTS first-frame hook and headline-latency logs read it).
        latency_state.update({key: None for key in (
            "speech_end_wall", "local_vad_end_wall", "final_transcript_wall", "turn_callback_mono",
            "speech_created_mono", "vad_last_inference_duration", "vad_last_silence_duration")})
        endpoint_delay_eou = [None]
        call_metrics = mod._new_phone_call_metrics()
        try:
            session._call_metrics = call_metrics
        except (AttributeError, TypeError):
            pass
        system = mod._phone_instructions_text(state)
        screening = {"active": False}
        endpointing = None
        phase_module = None
        try:
            import endpointing_phase as phase_module
        except ImportError:
            pass
        local_endpointing = (phone.phone_turn_detection() == phone.PHONE_TURN_DETECTION_LOCAL
                             and not phone.phone_dynamic_endpointing_enabled())

        def apply_min(value):
            session.update_options(endpointing_opts={"min_delay": float(value)})
        if phase_module is not None:
            # Production's per-question minimum endpointing adapter, rebuilt
            # with the same arguments `_run_phone_session` passes.
            endpointing = phase_module.PhoneEndpointingPhase(
                active=lambda: screening["active"], open_min_sec=phone.phone_open_answer_min_delay,
                short_min_sec=phone.phone_static_endpointing_min_delay, log=lambda *a, **k: None,
                apply_min=apply_min if local_endpointing else None)

        class ObservedAgent(phone.phone_agent_class(self.Agent)):
            async def llm_node(agent_self, chat_ctx, tools, model_settings):
                # Actual prompt AFTER coordinator assembly and guards.
                try:
                    prompt = chat_ctx.to_dict()
                except AttributeError:
                    prompt = {"unavailable": True}
                trace.append({"kind": "prompt", "t": timeline.now(), "context": prompt,
                              "objective": getattr(agent_self, "_generation_objective", None)})
                first = True
                result = super().llm_node(chat_ctx, tools, model_settings)
                if inspect.isawaitable(result):
                    result = await result
                async for chunk in result:
                    if first:
                        add("llm_first_token")
                        first = False
                    yield chunk

            async def tts_node(agent_self, text, model_settings):
                first = True
                if responsive is not None:
                    text = responsive["tap"](text)
                result = super().tts_node(text, model_settings)
                if inspect.isawaitable(result):
                    result = await result
                async for frame in result:
                    if first:
                        add("tts_first_frame")
                        first = False
                    if responsive is not None:
                        responsive["audio"](frame)
                    yield frame

        # Production's per-call judge windows (`_run_phone_session`): the
        # post-consent revocation window (armed by a consent grant in this
        # call) and the end-of-screening Q&A judge, both fed every STT final.
        gate_last_line = [""]
        revocation_window = mod._RevocationWindow(first_name="", bot_line=lambda: gate_last_line[0])
        qna_close_window = mod._QnaCloseWindow(first_name="")

        async def say(text):
            start = timeline.now()
            # T05: the line the candidate is hearing, for the judge prompts.
            gate_last_line[0] = text if isinstance(text, str) else ""
            handle = session.say(text, allow_interruptions=False)
            await handle.wait_for_playout()
            fixed.append({"text": text, "start": start, "end": timeline.now()})

        committed = asyncio.Queue()

        def on_candidate_turn(text, message=None, turn_ctx=None):
            # Production's gate reads COMMITTED turns (gate capture on the
            # turn hook), not raw STT finals; the coordinator replaces this
            # hook for screening turns.
            signals["candidate_activity"].set()
            if phone.is_explicit_end_call_request(text):
                signals["candidate_end_requested"].set()
            committed.put_nowait(text)

        bot = ObservedAgent(system, client=client, attempt_id=RIG_IDENTITY, say=say,
                            on_user_turn=on_candidate_turn,
                            native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS)
        bot._system_instructions = system
        current_agent[0] = bot
        if endpointing is not None:
            bot._endpointing_phase = endpointing
        if self.fakes is not None:
            self.fakes.agent, self.fakes.clock = bot, timeline.now

        @session.on("user_input_transcribed")
        def on_final(event):
            if event.transcript and event.transcript.strip():
                signals["candidate_activity"].set()
                # Production parity (`_on_phone_transcript_activity`).
                production_transcript_dispatch(mod, bot, speaking, event)
            if event.is_final:
                latency_state["final_transcript_wall"] = time.time()
                if vad_marks_on and event.transcript and event.transcript.strip():
                    # Production's transcript hook records the same S01 marks.
                    mod._m036_note_final_mark(speaking, time.time())
                add("stt_final", text=event.transcript)
                finals.put_nowait(event.transcript)
                if str(event.transcript or "").strip():
                    feed_windows(revocation_window, qna_close_window, event.transcript)
                for row in reversed(trace):
                    if row["kind"] == "caller_oracle" and row.get("turn") == current["turn"]:
                        row["stt_text"] = (row.get("stt_text", "") + " " + event.transcript).strip()
                        break

        @session.on("user_state_changed")
        def user_state(event):
            speaking["value"] = event.new_state == "speaking"
            if speaking["value"]:
                signals["candidate_activity"].set()
                latest_candidate_anchor[0] = round(time.time() * 1000)
            else:
                speaking["ended_mono"] = time.monotonic()
                signals["candidate_speech_ended"].set()
                if event.old_state == "speaking":
                    latency_state["speech_end_wall"] = time.time()

        @session.on("agent_state_changed")
        def agent_state(event):
            if event.new_state in {"idle", "listening"}:
                signals["agent_listening"].set()
            else:
                signals["agent_listening"].clear()
            signals["agent_activity_changed"].set()
            if event.new_state == "speaking" and responsive is not None:
                # The reply snapshot at bot audio start (fresh on every reply path).
                snap = getattr(bot, "_endpointing_reply_snapshot", None) or {}
                responsive["snapshot"] = {"objective": snap.get("objective"), "phase": snap.get("phase"),
                                          "fallback": snap.get("fallback_without_prefix") or snap.get("fallback")}
            if event.new_state == "speaking" and endpointing is not None:
                snapshot = getattr(bot, "_endpointing_reply_snapshot", None) or {}
                try:
                    endpointing.reply_playing(playing_handle=getattr(session, "current_speech", None),
                                              phase=snapshot.get("phase"), objective=snapshot.get("objective"))
                except Exception:
                    pass

        @session.on("speech_created")
        def speech_created(event):
            sequence[0] += 1
            seq, handle = sequence[0], event.speech_handle
            reply_handle[0] = handle
            # Production parity (`_on_phone_speech_created`): S04 then lane B.
            production_speech_created_dispatch(bot, event)
            if endpointing is not None:
                try:
                    endpointing.on_speech_created(source=getattr(event, "source", None), handle=handle,
                                                  apply_min=apply_min if local_endpointing else None)
                except Exception:
                    pass
            created_mono = time.monotonic()
            latency_state["speech_created_mono"] = created_mono
            # Production consumes the endpoint-delay stamp per reply.
            consume_endpoint_delay(mod, endpoint_delay_eou, created_mono)
            signals["reply_started"].set()
            prior_interrupted["value"] = False
            # Production: once authorized, the next interim generation defaults
            # to the substantive policy (no clarification policy leak).
            reset_turn_policy(bot)
            signals["assistant_delivery_complete"].clear()

            async def delivered():
                await handle.wait_for_playout()
                interrupted = bool(handle.interrupted)
                if seq == sequence[0]:
                    prior_interrupted["value"] = interrupted
                    if not interrupted:
                        signals["assistant_delivery_complete"].set()
                callback = getattr(bot, "_on_reply_delivered", None)
                if callback:
                    await callback(interrupted, seq)
                trace.append({"kind": "delivery", "t": timeline.now(), "sequence": seq,
                              "interrupted": interrupted, "cursor": client.cursor})
            tasks.append(asyncio.create_task(delivered()))

        @session.on("conversation_item_added")
        def item_added(event):
            item = event.item
            if getattr(item, "role", None) != "assistant":
                return
            interrupted = bool(getattr(item, "interrupted", False))
            text = mod._item_text(item)
            # Exactly what production's `_on_phone_item` stores (see
            # `stored_assistant_line`): a cut line keeps the interrupted label,
            # which `_played_text_of_cut_line` and the overlap router read.
            stored = stored_assistant_line(phone, text, interrupted)
            snapshot = dict(getattr(bot, "_endpointing_reply_snapshot", {}) or {})
            key = scenario.questions[client.cursor]["key"] if client.cursor < len(scenario.questions) else None
            trace.append({"kind": "assistant_item", "t": timeline.now(), "text": text,
                          "question_key": key, "objective": snapshot.get("objective"),
                          "phase": snapshot.get("phase"), "interrupted": interrupted,
                          "fixed_copy": phone.is_gate_copy(stored),
                          "played_text": mod._played_text_of_cut_line(stored) if interrupted else None})
            if not stored or phone.is_gate_copy(stored):
                return
            # Production parity (`_on_phone_item`): the cut line's audible seconds.
            bot._m036_cut_played_sec = mod._m036_cut_played_sec(item, interrupted)
            latest_assistant[0] = stored
            if not interrupted:
                # Production order: conflict arming first, then the goodbye latch.
                for name in ("_maybe_arm_llm_authored_conflict", "_maybe_latch_goodbye"):
                    callback = getattr(bot, name, None)
                    if callable(callback):
                        callback(stored)

        @session.on("error")
        def provider_error(event):
            name = type(getattr(event, "error", event)).__name__
            errors.append(name)
            add("provider_error", error_type=name)

        cache = ClipCache(self.cache_dir, self.synthesize_caller)

        # Caller.play marks caller_voiced at each frame's scheduled slot.
        caller = Caller(cache, timeline, recorder, input_audio.feed)
        # PREPARE BEFORE opening: synthesis latency cannot shift a barge offset.
        prepared = {index: await caller.prepare(line.text, line.behaviour) for index, line in enumerate(scenario.lines)}
        consent_pcm = await caller.prepare(scenario.consent_text, Behaviour())
        unknown_pcm = await caller.prepare(UNKNOWN_TEXT, Behaviour())
        done_pcm = await caller.prepare(DONE_TEXT, Behaviour())
        timeline.origin = timeline.clock()
        timeline.events.clear()
        timeline.add("audio_observation")
        coordinator = None
        verified = []
        gate = None
        ended = timeline.now()
        reply_wait = max(45., float(os.getenv("CANDIDATE_SILENCE_PROMPT_SEC") or 30) + 15.)
        # Leave a fifth of the allowance for re-transcribing the bot audio.
        deadline = timeline.now() + max_seconds * .8

        async def wait_until(predicate, timeout):
            limit = min(timeline.now() + timeout, deadline)
            while not predicate():
                if timeline.now() >= limit:
                    return False
                await asyncio.sleep(.02)
            return True

        def finished():
            return bool((coordinator is not None and coordinator.done()) or signals["close_event"].is_set()
                        or getattr(getattr(bot, "_native_finished", None), "is_set", lambda: False)())

        async def bot_quiet(debounce=.6):
            # A human answers after the bot's line has ENDED and a short gap.
            return await wait_until(lambda: not output_audio.active and (
                output_audio.last_end is None or timeline.now() - output_audio.last_end >= debounce), 120.)

        async def speak(pcm, behaviour, text, *, turn, key, control, source_turn=None, bot_start=None,
                        role="answer", **caller_fields):
            trace.append({"kind": "caller_oracle", "turn": turn, "question_key": key, "text": text,
                          "source_turn": source_turn, "control": control, "role": role,
                          "backchannel": behaviour.backchannel, **caller_fields})
            if behaviour.reconnect:
                timeline.add("transport_dropout", turn=turn)
            if self.fakes is not None:
                self.fakes.hear(text)
            await caller.play(pcm, behaviour, turn=turn, bot_start=bot_start, speech=bool(text))

        try:
            session.input.audio, session.output.audio = input_audio, output_audio
            await session.start(bot, record=False)
            tasks += [asyncio.create_task(input_audio.pump()), asyncio.create_task(output_audio.play())]

            async def classify():
                current["turn"] = "consent"
                while not committed.empty():
                    committed.get_nowait()
                await bot_quiet(.4)
                await speak(consent_pcm, Behaviour(), scenario.consent_text, turn="consent", key=None,
                            control=True)
                try:
                    text = await asyncio.wait_for(committed.get(), 20)
                except asyncio.TimeoutError:
                    text = ""
                # Production's LLM gate judge is a network round trip, so the
                # SDK's own commit-time reply always reaches llm_node (and is
                # skipped pre-consent) first. Yield so the rig keeps that order.
                await asyncio.sleep(.05)
                trace.append({"kind": "gate_control", "text": text, "provenance": "synthetic_consent_control"})
                outcome = mod.classify_answer_text(text) or phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE
                if outcome == phone.CLASSIFY_HUMAN:
                    # T07: consent granted in this call opens the revocation window.
                    revocation_window.arm()
                return outcome

            gate = await phone.run_phone_gate(attempt_id=RIG_IDENTITY, session_id=RIG_IDENTITY, epoch=RIG_EPOCH,
                client=client, wait_for_participant=lambda: asyncio.sleep(0, result=object()),
                classify=classify, say=say, start_recording=lambda: asyncio.sleep(0))
            trace.append({"kind": "gate_outcome", "outcome": gate.outcome,
                          "assessment_allowed": gate.assessment_allowed})
            if not gate.assessment_allowed:
                revocation_window.close("no_screening")
                timeline.add("call_terminal", reason="gate:" + str(gate.outcome))
                await bot_quiet(.2)
            else:
                await client.start_assessment(RIG_IDENTITY, RIG_IDENTITY)
                screening["active"] = True
                if local_endpointing:
                    # `_arm_screening_endpointing_max`: gate max -> screening max.
                    target = phone.phone_static_endpointing_max_delay()
                    if target > phone.phone_gate_endpointing_max_delay():
                        session.update_options(endpointing_opts={"max_delay": float(target)})

                async def close():
                    signals["close_event"].set()

                coordinator = asyncio.create_task(mod._run_native_phone_screening(
                    session=session, agent=bot, events=client, state=state,
                    attempt_id=RIG_IDENTITY, session_id=RIG_IDENTITY, room_name="test-only-no-room",
                    result=gate, latest_assistant=latest_assistant, latest_assistant_anchor=latest_assistant_anchor,
                    latest_candidate_anchor=latest_candidate_anchor, speech_sequence=sequence, reply_handle=reply_handle,
                    prior_turn_interrupted=prior_interrupted, candidate_speaking=speaking,
                    turn_mode=phone.PHONE_TURN_MODE_TOOLLESS, coverage_judge_enabled=False,
                    endpoint_delay_eou=endpoint_delay_eou, latency_state=latency_state,
                    call_metrics=call_metrics, revocation_window=revocation_window,
                    qna_close_window=qna_close_window,
                    close_room=close, close_room_after_evidence=close, **signals))
                tasks.append(coordinator)
                consumed, last_text = set(), {}
                since = timeline.now()
                if responsive is not None:
                    await self._responsive_turns(
                        responsive, scenario=scenario, timeline=timeline, client=client, bot=bot, phone=phone,
                        output_audio=output_audio, prepared=prepared, caller=caller, speak=speak,
                        wait_until=wait_until, finished=finished, bot_quiet=bot_quiet, reply_wait=reply_wait,
                        current=current, signals=signals, trace=trace)
                for turn in (range(len(scenario.lines) * 2 + len(scenario.questions) * 3 + 8)
                             if responsive is None else ()):
                    if finished():
                        break
                    seen = await wait_until(lambda: finished() or any(t >= since for t in output_audio.starts),
                                            reply_wait)
                    if finished():
                        break
                    if not seen:
                        timeline.add("bot_silent", turn=turn)
                        break
                    bot_start = next(t for t in output_audio.starts if t >= since)
                    await asyncio.sleep(0)
                    key = scenario.questions[client.cursor]["key"] if client.cursor < len(scenario.questions) else None
                    snapshot = getattr(bot, "_endpointing_reply_snapshot", {}) or {}
                    objective = snapshot.get("objective")
                    question = state.question_at(client.cursor) if key else None
                    is_probe = key is not None and objective not in {None, getattr(question, "spoken_text", None)}
                    index, choice = choose_reply(scenario, key, consumed, last_text)
                    line = scenario.lines[index] if choice == "line" else None
                    role = line.role if line is not None else "answer"
                    if line is not None:
                        behaviour, pcm, text, control = line.behaviour, prepared[index], line.text, False
                        consumed.add(index)
                    elif choice == "repeat_known_fact":
                        # A probe the source never answered: restate known facts only.
                        behaviour, control = fallback_behaviour(scenario), "repeat_known_fact"
                        pcm, text = prepared[index], scenario.lines[index].text
                    else:
                        behaviour, control = fallback_behaviour(scenario), True
                        pcm, text = (unknown_pcm, UNKNOWN_TEXT) if key else (done_pcm, DONE_TEXT)
                    if behaviour.barge_offset is None:
                        if not await bot_quiet():
                            timeline.add("bot_never_quiet", turn=turn)
                            break
                        if finished():
                            break
                    current["turn"] = turn
                    since = reply_after(timeline.now() + (behaviour.pause if behaviour.barge_offset is None else 0.),
                                        bot_start)
                    await speak(pcm, behaviour, text, turn=turn, key=key, control=control,
                                source_turn=line.source_turn if line else None, bot_start=bot_start,
                                role=role)
                    if line is not None and text and line.role == "answer":
                        last_text[key] = index
                    # Source fragments for the SAME objective stay separate
                    # utterances in their original order (corrections, a real
                    # answer after a backchannel). Never wait for a new ask.
                    # A spoken request / terminal / non-answer line waits for
                    # the bot's reaction instead (the repeat, the confirmation).
                    if line is not None and not is_probe and not line.awaits_reply():
                        for i, next_line in [(i, l) for i, l in enumerate(scenario.lines)
                                             if i not in consumed and l.question_key == key]:
                            if finished():
                                break
                            if next_line.behaviour.barge_offset is None and output_audio.active:
                                await bot_quiet()
                            consumed.add(i)
                            since = reply_after(timeline.now(), output_audio.started)
                            await speak(prepared[i], next_line.behaviour, next_line.text, turn=turn, key=key,
                                        control=False, source_turn=next_line.source_turn,
                                        bot_start=output_audio.started, role=next_line.role)
                            if next_line.text and next_line.role == "answer":
                                last_text[key] = i
                            if next_line.awaits_reply():
                                break
                if coordinator.done():
                    await coordinator
                else:
                    try:
                        await asyncio.wait_for(asyncio.shield(coordinator), 20)
                    except asyncio.TimeoutError:
                        timeline.add("coordinator_not_finished")
                timeline.add("call_terminal", reason=str(getattr(bot, "_native_terminal_reason", {}).get("reason")))
            ended = timeline.now()
        except Exception as exc:
            import traceback
            errors.append(type(exc).__name__)
            timeline.add("provider_error", error_type=type(exc).__name__)
            trace.append({"kind": "exception", "type": type(exc).__name__,
                          "message": redact(str(exc), secrets_from(self.values))[:300],
                          "sites": [{"file": Path(f.filename).name, "function": f.name, "line": f.lineno}
                                    for f in traceback.extract_tb(exc.__traceback__)][-8:]})
            ended = timeline.now()
        finally:
            signals["close_event"].set()
            try:
                await asyncio.wait_for(session.aclose(), 10)
            except Exception as exc:
                errors.append("close:" + type(exc).__name__)
            output_audio.finish(True)
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            # Off the shared event loop: a concurrent call is still live.
            await asyncio.to_thread(recorder.save, Path(folder) / "audio.wav")
        try:
            verified = await asyncio.wait_for(self.verify(output_audio.segments, fixed), max(30., max_seconds))
        except Exception as exc:
            errors.append("verification:" + type(exc).__name__)
            timeline.add("provider_error", error_type=type(exc).__name__)
        # A provider exception at teardown must also count in the verdict.
        recorded_errors = sum(e["kind"] == "provider_error" for e in timeline.events)
        for error in errors[recorded_errors:]:
            timeline.add("provider_error", error_type=error)
        checks = semantic_checks(scenario, trace, verified, client.boundaries, errors, planned,
                                 verify_mode=self.verify_mode)
        checks["terminal_reason"] = getattr(bot, "_native_terminal_reason", {}).get("reason")
        # S12 ledger refusals on this call's own leg (a stale-leg refusal is the
        # designed protection, not a defect).
        checks["api_violations"] = sum(not v.get("old_leg") for v in client.violations)
        checks["gate_allowed"] = None if gate is None else bool(gate.assessment_allowed)
        # Lane F: the same repeat total, split by the event that justifies
        # each repeat (informational; the verdict still reads the total).
        breakdown = repeat_breakdown(trace, timeline.events,
                                     verified if self.verify_mode == "all" else [], planned,
                                     checks.get("repeated_questions"))
        caller_block = {}
        if responsive is not None and responsive.get("script") is not None:
            # Responsive caller only: the default raw keys are unchanged.
            script = responsive["script"]
            from tools.m036_caller_persona import card_digest
            from tools import m036_caller_rig as caller_rig
            lags = [r["ready_lag_sec"] for r in script.journal if r.get("ready_lag_sec") is not None]
            # Review M-10: the rig run gets the same responsive audit as the
            # simulator (new line states and failure codes, fidelity inputs).
            audit = caller_rig.rig_responsive_audit(script, call=responsive["call"], boundaries=client.boundaries,
                                                    trace=responsive["trace"])
            caller_block = {"caller": {"mode": "responsive", "card_sha256": card_digest(script.card),
                                       "journal": script.journal, **script.summary(),
                                       "ready_lag_sec": {"n": len(lags), "max": max(lags) if lags else None,
                                                         "late_over_1_5": sum(x > 1.5 for x in lags)}},
                            "responsive_audit": audit}
        return {"events": timeline.events, "ended_at": ended, "checks": checks, **caller_block,
                "repeat_breakdown": breakdown,
                "ownership_trace": trace, "boundaries": client.boundaries, "api_events": client.events,
                "api_calls": list(client.calls), "api_violations": client.violations, "verified_bot_audio": verified,
                "warnings": sorted(set(self.warnings)), "errors": errors,
                "effective_configuration": self.public,
                "terminal_reason": checks["terminal_reason"],
                "call_metrics": json.loads(json.dumps(call_metrics, default=str)),
                "coordinator_counters": {name: dict(getattr(bot, name, {})) for name in (
                    "_continuation_counts", "_conflict_reask_counts")},
                "usage": run_usage(ended, output_audio.captured_seconds, cache.synthesized_seconds,
                                   verified, billed=self.fakes is None),
                "limitations": [*scenario.limitations, *RUN_LIMITATIONS, *sorted(set(self.notes))]}

    async def _responsive_turns(self, responsive, *, scenario, timeline, client, bot, phone, output_audio, prepared,
                                caller, speak, wait_until, finished, bot_quiet, reply_wait, current, signals, trace):
        """The responsive caller's turn loop (``--caller responsive`` only).

        Each bot turn: recorded barge lines start at the recorded offset from
        text-free signals (server key); everything else waits for the bot to
        go quiet, then the caller decides from the HEARD text. A recorded line
        plays its prepared clip; a generated one is synthesized now with the
        caller voice (cached by text), and the ready lag is journalled."""
        from tools import m036_caller_audit as caller_audit
        from tools import m036_caller_responsive as caller_mod
        from tools import m036_caller_rig as caller_rig
        from tools import m036_caller_validity as caller_validity
        card = caller_rig.invented_card(scenario)
        call = caller_rig.rig_call(scenario)
        limits = {"max_generated": 12, "max_requests": 0, **self.caller_limits}
        script = caller_mod.ResponsiveCandidateScript(call, card=card, seed=self.caller_seed, limits=limits,
                                                      table=caller_validity.fixed_copy_table(phone))
        responsive["script"] = script
        responsive["call"] = call
        #: The caller's own trace for the responsive audit: the bot words it
        #: heard before each line, then the line as spoken.
        responsive["trace"] = caller_trace = []
        hearing = responsive["hearing"]
        index_of = {(line.source_turn or i + 1): i for i, line in enumerate(scenario.lines)}
        keys = tuple(q["key"] for q in scenario.questions)
        plan_text = tuple((q["key"], q["text"]) for q in scenario.questions)
        since = heard_mark = timeline.now()
        bound = len(scenario.lines) * 2 + len(scenario.questions) * 3 + 8 + int(limits["max_generated"])

        def bot_turn(pace):
            key = keys[client.cursor] if client.cursor < len(keys) else None
            playing = None
            if output_audio.active and output_audio.started is not None:
                playing = {"start": output_audio.started, "seconds": output_audio.played}
            view = hearing.heard_since(heard_mark, output_audio.segments, rate=RATE, playing=playing)
            snap = responsive["snapshot"]
            return caller_validity.BotTurn(heard=view["heard"], full=view["full"], phase="screening", server_key=key,
                                           keys=keys, plan_text=plan_text, snapshot_objective=snap.get("objective"),
                                           snapshot_phase=snap.get("phase"), snapshot_fallback=snap.get("fallback"),
                                           pace=pace, lost_audio=view["lost"])

        def server():
            return caller_audit.server_view({"boundaries": [
                {"question_key": b.get("question_key"), "covered_question_keys": b.get("covered_question_keys"),
                 "turns": b.get("turns") or [{"speaker": "candidate", "text": b.get("answer_text", "")}]}
                for b in client.boundaries]})

        async def say_line(line, *, turn, bot_start, pace):
            decided = timeline.now()
            heard = script.journal[-1].get("heard_text_all", "") if script.journal else ""
            caller_trace.append({"kind": "bot_line", "text": heard})
            caller_trace.append({"kind": "candidate", "phase": "screening", "pace": pace,
                                 "server_key": keys[client.cursor] if client.cursor < len(keys) else None, **line})
            ids = [i for i in line.get("source_turn_ids") or [] if i in index_of]
            source = scenario.lines[index_of[ids[0]]] if ids else None
            if line.get("line_state") == "recorded" and source is not None:
                behaviour = source.behaviour
                if pace != "barge_in" and behaviour.barge_offset is not None:
                    behaviour = fallback_behaviour(scenario)  # a deferred barge waits for the bot
                if len(ids) == 1 and not line.get("prefix"):
                    pcm = prepared[index_of[ids[0]]]
                else:
                    pcm = await caller.prepare(line["text"], behaviour)
                role, control = source.role, False
            else:
                behaviour = fallback_behaviour(scenario)
                pcm = await caller.prepare(line["text"], behaviour)
                fact = line.get("generated_kind") in {"card_quote", "model", "reuse"} or bool(line.get("card_fact_ids"))
                role = "answer" if fact and line.get("answer_key") else (
                    "request" if line.get("decision_reason") == "unheard_question" else "non_answer")
                control = False if role == "answer" else "generated_template"
            lag = round(timeline.now() - decided, 3)
            script.journal[-1]["ready_lag_sec"] = lag
            current["turn"] = turn
            await speak(pcm, behaviour, line["text"], turn=turn, key=line.get("answer_key") or (
                keys[client.cursor] if client.cursor < len(keys) else None), control=control,
                        source_turn=ids[0] if ids else None, bot_start=bot_start, role=role,
                        line_state=line.get("line_state"), generated_kind=line.get("generated_kind"),
                        answer_key=line.get("answer_key"), card_fact_ids=line.get("card_fact_ids") or [],
                        decision_reason=line.get("decision_reason"))
            return behaviour

        for turn in range(bound):
            if finished() or script.hangup:
                break
            seen = await wait_until(lambda: finished() or any(t >= since for t in output_audio.starts), reply_wait)
            if finished():
                break
            if not seen:
                timeline.add("bot_silent", turn=turn)
                break
            bot_start = next(t for t in output_audio.starts if t >= since)
            await asyncio.sleep(0)
            key = keys[client.cursor] if client.cursor < len(keys) else None
            head = script.peek()
            pace = "after_bot_turn"
            barge = (head is not None and script.barge_ok(key)
                     and scenario.lines[index_of.get(head.turn_id, 0)].behaviour.barge_offset is not None)
            if barge:
                pace = "barge_in"
            else:
                if not await bot_quiet():
                    timeline.add("bot_never_quiet", turn=turn)
                    break
                if finished():
                    break
            line = await script.respond(bot_turn(pace), server())
            if line.get("defer"):
                await bot_quiet()
                line = await script.respond(bot_turn("deferred_after_bot_turn"), server())
            if str(line.get("provenance", "")).startswith("hang_up_"):
                if line.get("text"):
                    await say_line(line, turn=turn, bot_start=bot_start, pace=pace)
                timeline.add("caller_hang_up", reason=line["provenance"][len("hang_up_"):])
                signals["close_event"].set()
                break
            if not (line.get("text") or "").strip():
                since = timeline.now()
                continue
            behaviour = await say_line(line, turn=turn, bot_start=bot_start, pace=pace)
            since = reply_after(timeline.now() + (behaviour.pause if behaviour.barge_offset is None else 0.),
                                bot_start)
            heard_mark = timeline.now()
            # Split finals: the candidate's own next fragment, back to back.
            while (script.has_pending() or (script.peek() is not None and script.peek().follows_candidate
                                            and line.get("line_state") == "recorded")) and not finished():
                line = await script.respond(bot_turn("split_continuation"), server())
                if not (line.get("text") or "").strip() or line.get("defer"):
                    break
                if output_audio.active:
                    await bot_quiet()
                behaviour = await say_line(line, turn=turn, bot_start=output_audio.started, pace="split_continuation")
                since = reply_after(timeline.now(), output_audio.started)
                heard_mark = timeline.now()
        if script.hangup:
            signals["close_event"].set()

    async def self_check(self):
        """ONE TTS stream, ONE STT recognition, ONE interviewer LLM request."""
        from livekit.agents import APIConnectOptions
        no_retry = APIConnectOptions(max_retry=0, timeout=10.)
        expected = ARM_EXPECTED[self.arm]
        kwargs = {"model": expected["tts"], "speaker": expected["voice"], "speech_sample_rate": 22050,
                  "pace": self.phone.phone_tts_pace(), "target_language_code": "en-IN"}
        if self.arm == "today":
            kwargs["temperature"] = 1.
        tts = self.sarvam.TTS(**kwargs)
        tts_stream = tts.stream(conn_options=no_retry)
        try:
            tts_stream.push_text("Hello.")
            tts_stream.end_input()
            pcm = b"".join([bytes(event.frame.data) async for event in tts_stream])
            rate = 22050
        finally:
            await tts_stream.aclose()
            await tts.aclose()
        stt = self.sarvam.STT(model="saaras:v3", language="en-IN")
        llm = self.agent_mod._build_phone_interviewer_llm()
        from livekit.agents.llm import ChatContext
        ctx = ChatContext()
        ctx.add_message(role="user", content="Say hello in one word.")
        stream = None
        try:
            recognized = await stt.recognize(self.rtc.AudioFrame(pcm, rate, 1, len(pcm) // 2), conn_options=no_retry)
            stream = llm.chat(chat_ctx=ctx, conn_options=no_retry)
            has_text = False
            async for chunk in stream:
                if getattr(getattr(chunk, "delta", None), "content", None):
                    has_text = True
            return {"tts": bool(pcm), "stt": bool(recognized.alternatives and recognized.alternatives[0].text),
                    "llm": has_text, "requests": {"tts": 1, "stt": 1, "llm": 1},
                    "tts_audio_seconds": round(len(pcm) / (2 * rate), 2), "configuration": self.public}
        finally:
            if stream:
                await stream.aclose()
            await stt.aclose()
            await llm.aclose()

    async def aclose(self):
        for session in self.sessions:
            for component in (session, getattr(session, "stt", None), getattr(session, "tts", None),
                              getattr(session, "llm", None)):
                if component is not None:
                    close = getattr(component, "aclose", None)
                    if close:
                        try:
                            await asyncio.wait_for(close(), 5)
                        except Exception:
                            pass
        self.sessions.clear()


UNKNOWN_TEXT = "I would rather not say."
DONE_TEXT = "No, that is all. Thank you."
RUN_LIMITATIONS = [
    "Gate uses the real deterministic gate with a labelled synthetic consent line and the keyword "
    "classifier; production's LLM gate judge and conversational identity check are not wired.",
    "Coverage judge disabled like S12; no non-writing S05 scorer installed.",
    "No phone network, SIP codec, handset loudness, RNNoise input filter or LiveKit room transport.",
    "Unsupported claims use a fixed phrase sentinel; arbitrary semantic promises need review.",
    "Outer-worker watchdog/persistence closures of _run_phone_session are not rebuilt; the "
    "endpointing-phase adapter, screening max, revocation and Q&A judge windows and the session "
    "handlers' latest-line, endpoint-delay and turn-policy state are.",
]


def production_vad_dispatch(agent_mod, agent_obj, speaking, kind, event):
    """What production's `_on_phone_vad_event` forwards for every VAD event."""
    import phone_recovery
    import phone_speech_yield
    import phone_stale_cancel
    now = agent_mod._monotonic()
    phone_recovery.note_vad_event(speaking, kind, event, now)
    phone_stale_cancel.dispatch_vad(agent_obj, kind, event, now)
    phone_speech_yield.dispatch_vad(agent_obj, kind, event, now)


def production_transcript_dispatch(agent_mod, agent_obj, speaking, event):
    """What production's `_on_phone_transcript_activity` forwards (non-empty)."""
    import phone_recovery
    import phone_speech_yield
    import phone_stale_cancel
    now = agent_mod._monotonic()
    phone_recovery.note_transcript_activity(speaking, now)
    phone_stale_cancel.dispatch_transcript(agent_obj, event)
    phone_speech_yield.dispatch_transcript(agent_obj, event, now)


def production_speech_created_dispatch(agent_obj, event):
    """What production's `_on_phone_speech_created` forwards."""
    import phone_speech_yield
    import phone_stale_cancel
    phone_stale_cancel.dispatch_speech_created(agent_obj, event)
    phone_speech_yield.dispatch_speech_created(agent_obj, event)


def stored_assistant_line(phone, text, interrupted):
    """The assistant line production's `_on_phone_item` keeps in
    ``latest_assistant``: a cut item carries INTERRUPTED_QUESTION_PREFIX."""
    if interrupted:
        return (phone.INTERRUPTED_QUESTION_PREFIX + text).strip()
    return text


def consume_endpoint_delay(agent_mod, endpoint_delay_eou, created_mono):
    """`_on_phone_speech_created`: emit and CONSUME the turn's EOU stamp."""
    stamp = endpoint_delay_eou[0]
    if stamp is not None:
        endpoint_delay_eou[0] = None
        agent_mod._emit_phone_endpoint_delay(stamp, created_mono)


def reset_turn_policy(bot):
    """`_on_phone_speech_created`: an authorized reply resets the next policy."""
    if getattr(bot, "_screening_authorized", False):
        setattr(bot, "_turn_policy", "substantive")


def feed_windows(*windows_and_text):
    """`_on_phone_transcript_activity`: every final reaches each judge window."""
    *windows, text = windows_and_text
    for window in windows:
        try:
            window.on_final(str(text or ""))
        except Exception:  # never breaks the transcript hook, like production
            pass


def choose_reply(scenario, key, consumed, last_text):
    """What the caller says to a bot prompt about ``key``: ``(index, kind)``.

    ``line``: the next unconsumed scripted line for that question. Else
    ``repeat_known_fact``: the last ANSWER already given for it (``last_text``
    maps key -> line index; index 0 is a real answer, so membership, never
    truthiness, decides). Else ``(None, "unknown")``: "rather not say" for a
    question, "that is all" after the plan. Never an invented fact.
    """
    for index, line in enumerate(scenario.lines):
        if index not in consumed and line.question_key == key:
            return index, "line"
    if key is not None and key in last_text:
        return last_text[key], "repeat_known_fact"
    return None, "unknown"


def reply_after(now, consumed_start):
    """Earliest bot audio start that counts as the NEXT reply: after ``now``
    and strictly after the start already answered. A coarse clock tick can
    make the two equal; ``>=`` then re-selects the old line and the caller
    barges in at offset 0 instead of the scripted offset."""
    if consumed_start is None:
        return now
    return max(now, consumed_start + .001)


def fallback_behaviour(scenario):
    """Pacing of a rig fallback reply: a barge-everything caller keeps barging."""
    if scenario.fallback_barge is not None:
        return Behaviour(barge_offset=scenario.fallback_barge)
    return Behaviour()


def run_usage(call_seconds, bot_tts_seconds, caller_tts_seconds, verified, *, billed):
    """Provider audio one run used: streamed STT for the whole call, TTS for
    every synthesized bot frame and every uncached caller clip, plus the
    re-transcribed bot audio. ``billed`` is False for vendor fakes."""
    return {"billed": billed, "stt_seconds": round(float(call_seconds), 3),
            "tts_seconds": round(float(bot_tts_seconds) + float(caller_tts_seconds), 3),
            "verify_seconds": round(sum(float(row.get("seconds") or 0.) for row in verified), 3)}
