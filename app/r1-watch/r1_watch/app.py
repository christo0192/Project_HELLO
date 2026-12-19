"""Process entry: settings, engines, server, signals, idle exit.

Exit codes: 0 = idle exit or orderly shutdown (Fly then stops the machine), 78 = configuration
refused (a required secret or setting is missing or unusable; the closed word is logged, never the
value).
"""

from __future__ import annotations

import asyncio
import os
import signal
import sys
import threading

from aiohttp import web

from .capture import CaptureStore
from .config import ConfigError, Settings, load_settings
from .contracts import BindInfo
from .engines import AnalysisPool, EngineSet
from .log import log
from .pipeline import PipelineDeps
from .server import Watcher, app_runner

EXIT_CONFIG = 78
ENGINE_LOAD_ATTEMPTS = 3
KNOWN_LOAD_ERRORS = (
    "vad_model_missing",
    "face_model_missing",
    "face_system_library_missing",
    "vad_model_unexpected_inputs",
    "face_id_model_missing",
    "face_id_model_unexpected_inputs",
    "face_id_model_unexpected_outputs",
    "voice_model_missing",
    "voice_sidecar_invalid",
    "voice_model_unexpected_inputs",
    "voice_feature_shape",
)


def load_identity_engines(settings: Settings, engines: EngineSet) -> None:
    """``pb_identity_face`` (AuraFace) and ``pb_identity_voice`` (the configured speaker model),
    each loaded and warmed up once; shared read-only by every call (ORT ``run`` is thread-safe)."""
    from .engines.face_id import AlignedCropper, AuraFaceEmbedder
    from .engines.voice import OnnxVoiceEmbedder

    if engines.face_embedder is None:
        face = AuraFaceEmbedder(settings.model_dir)
        face.warm_up()
        engines.face_embedder = face
        engines.face_cropper = AlignedCropper()
        engines.pb_identity_face_ready = True
    if engines.voice_embedder is None:
        voice = OnnxVoiceEmbedder(settings.model_dir, settings.voice_engine)
        voice.warm_up()
        engines.voice_embedder = voice
        engines.voice_engine = settings.voice_engine
        engines.pb_identity_voice_ready = True
    log.info("r1_watch_identity_engines", voice=engines.voice_engine)


def load_engines(settings: Settings, engines: EngineSet) -> None:
    """Load every built engine and run one warm-up inference each (blocking; run in a thread)."""
    from .engines.face import MediaPipeFaceAnalyser
    from .vad import SileroVad

    for attempt in range(1, ENGINE_LOAD_ATTEMPTS + 1):
        try:
            if engines.vad is None:
                vad = SileroVad(os.path.join(settings.model_dir, "silero_vad.onnx"))
                vad.warm_up()
                engines.vad = vad
                engines.pb_vad_ready = True
            if engines.face_pool is None:
                analysers = []
                for _ in range(settings.face_workers):
                    analyser = MediaPipeFaceAnalyser(settings.model_dir)
                    analyser.warm_up()
                    analysers.append(analyser)
                engines.face_pool = AnalysisPool(analysers)
                engines.pb_face_ready = True
            if engines.identity_built:
                load_identity_engines(settings, engines)
            log.info("r1_watch_engines_ready", attempt=attempt, face_workers=settings.face_workers)
            return
        except Exception as exc:  # noqa: BLE001 - the word is logged, never the text
            word = str(exc) if str(exc) in KNOWN_LOAD_ERRORS else type(exc).__name__.lower()[:32]
            engines.failed = word
            log.error("r1_watch_engine_failed", attempt=attempt, reason=word if word.isidentifier() else "error")
            threading.Event().wait(5.0 * attempt)


def job_deps_factory(settings: Settings, engines: EngineSet):  # type: ignore[no-untyped-def]
    """Post-call and compose jobs: shared engines, plus one face analyser per job (the live pool is
    never borrowed, so a job cannot slow a live call's analysis)."""
    from .engines.face import MediaPipeFaceAnalyser
    from .postcall import JobDeps
    from .stills import JpegStillEncoder

    encoder = JpegStillEncoder()

    def make() -> JobDeps | None:
        if engines.vad is None:
            return None
        return JobDeps(
            vad=engines.vad,
            make_face_analyser=lambda: MediaPipeFaceAnalyser(settings.model_dir),
            still_encoder=encoder,
            voice_embedder=engines.voice_embedder,
            face_embedder=engines.face_embedder,
            face_cropper=engines.face_cropper,
            voice_engine_word=engines.voice_engine,
            vlm=engines.vlm,
            work_root=settings.job_dir,
        )

    return make


def scene_dispatcher(settings: Settings):  # type: ignore[no-untyped-def]
    """Vision bundle: the machine's scene-note dispatcher, or None. With the switch off nothing is
    logged or made. Switch on: each bad setting is logged once (it runs at its default), and without
    a usable key one ``off`` line says so and no worker is ever made."""
    scene = settings.scene
    if not scene.on:
        return None
    for word in scene.invalid:
        log.warn("r1_watch_scene", phase="setting_invalid", setting=word)
    if not scene.active:
        log.info("r1_watch_scene", phase="off", why="no_key")
        return None
    from .scene_notes import SceneClient, SceneDispatcher

    client = SceneClient(scene.base_url, scene.api_key, scene.model)
    log.info("r1_watch_scene", phase="ready", period_s=int(scene.period_s), max_notes=scene.max_notes, max_per_min=scene.max_per_min)
    return SceneDispatcher(scene, client)


def real_deps_factory(  # type: ignore[no-untyped-def]
    engines: EngineSet,
    presence_sample_ms: int | None = None,
    identity_live: str = "off",
    voice_enrol_guarded: str = "off",
):
    """``presence_sample_ms``: PR 4's presence-sample spacing when R1_WATCH_PRESENCE_SAMPLES is on,
    else None (no presence samples on any call). ``identity_live`` and ``voice_enrol_guarded``: the
    A1 switches (``off`` = today on every call)."""
    from .media import pyav_decoder_factory
    from .stills import JpegStillEncoder

    encoder = JpegStillEncoder()

    def make(bind: BindInfo) -> PipelineDeps:
        assert engines.vad is not None
        return PipelineDeps(
            vad=engines.vad,
            face_pool=engines.face_pool,
            decoder_factory=pyav_decoder_factory if bind.video else None,
            still_encoder=encoder,
            voice_embedder=engines.voice_embedder,
            face_embedder=engines.face_embedder if bind.video else None,
            face_cropper=engines.face_cropper if bind.video else None,
            voice_engine_word=engines.voice_engine,
            presence_sample_ms=presence_sample_ms,
            identity_live=identity_live,
            voice_enrol_guarded=voice_enrol_guarded,
        )

    return make


async def serve(settings: Settings) -> str:
    engines = EngineSet()
    engines.identity_built = settings.identity
    capture = CaptureStore(
        settings.capture_dir,
        per_call_bytes=settings.capture_call_mb * 1024 * 1024,
        total_bytes=settings.capture_total_mb * 1024 * 1024,
        min_free_bytes=settings.capture_min_free_mb * 1024 * 1024,
        hold_s=settings.capture_hold_s,
        ask_window_s=settings.capture_ask_window_s,
    )
    from .engines.vlm import build_engine
    from .evalcap import EvalStore

    engines.vlm = build_engine(settings.gemini_key, settings.vlm_model, settings.vlm_base_url)
    log.info("r1_watch_vlm_fallback" if not engines.vlm.configured else "r1_watch_vlm_call", configured=engines.vlm.configured)
    evals = EvalStore(
        settings.eval_dir,
        call_bytes=settings.eval_call_mb * 1024 * 1024,
        total_bytes=settings.eval_total_mb * 1024 * 1024,
        days=settings.eval_days,
        min_free_bytes=settings.capture_min_free_mb * 1024 * 1024,
    )
    watcher = Watcher(
        settings,
        engines,
        real_deps_factory(
            engines,
            settings.presence_sample_ms if settings.presence_samples else None,
            settings.identity_live,
            settings.voice_enrol_guarded,
        ),
        log,
        capture=capture,
        job_deps=job_deps_factory(settings, engines),
        evals=evals,
        scene=scene_dispatcher(settings),
    )
    app = watcher.build_app()
    runner = app_runner(app)
    await runner.setup()
    site = web.TCPSite(runner, host="0.0.0.0", port=settings.port, shutdown_timeout=5.0)
    await site.start()
    extra: dict[str, str] = {}
    if settings.identity_live != "off" or settings.voice_enrol_guarded != "off":
        # A1: guarded enrolment acts on the live hub only (inert while identity_live is off)
        extra = {
            "identity_live": settings.identity_live,
            "voice_enrol_guarded": settings.voice_enrol_guarded if settings.identity_live != "off" else "inert",
        }
    log.info("r1_watch_started", port=settings.port, max_sockets=settings.max_sockets, **extra)
    for word in settings.identity_switch_bad:
        # review S2: an invalid A1 switch reads off; said loudly once instead of refusing to start
        log.error("r1_watch_started", invalid_switch=word, read_as="off")
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, lambda: loop.create_task(watcher.shutdown()))
        except (NotImplementedError, RuntimeError):  # Windows development shells
            pass
    loader = asyncio.create_task(asyncio.to_thread(load_engines, settings, engines))
    await watcher.exit_event.wait()
    loader.cancel()
    await runner.cleanup()
    if engines.face_pool is not None:
        engines.face_pool.close()
    return watcher.exit_reason or "unknown"


def main() -> int:
    try:
        settings = load_settings(os.environ)
    except ConfigError as exc:
        log.error("r1_watch_config_invalid", reason=exc.word)
        return EXIT_CONFIG
    asyncio.run(serve(settings))
    return 0


if __name__ == "__main__":
    sys.exit(main())
