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

from .config import ConfigError, Settings, load_settings
from .contracts import BindInfo
from .engines import AnalysisPool, EngineSet
from .log import log
from .pipeline import PipelineDeps
from .server import Watcher

EXIT_CONFIG = 78
ENGINE_LOAD_ATTEMPTS = 3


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
            log.info("r1_watch_engines_ready", attempt=attempt, face_workers=settings.face_workers)
            return
        except Exception as exc:  # noqa: BLE001 - the word is logged, never the text
            word = (
                str(exc)
                if str(exc) in ("vad_model_missing", "face_model_missing", "vad_model_unexpected_inputs")
                else type(exc).__name__.lower()[:32]
            )
            engines.failed = word
            log.error("r1_watch_engine_failed", attempt=attempt, reason=word if word.isidentifier() else "error")
            threading.Event().wait(5.0 * attempt)


def real_deps_factory(engines: EngineSet):  # type: ignore[no-untyped-def]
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
        )

    return make


async def serve(settings: Settings) -> str:
    engines = EngineSet()
    watcher = Watcher(settings, engines, real_deps_factory(engines), log)
    app = watcher.build_app()
    runner = web.AppRunner(app, access_log=None, handle_signals=False)
    await runner.setup()
    site = web.TCPSite(runner, host="0.0.0.0", port=settings.port, shutdown_timeout=5.0)
    await site.start()
    log.info("r1_watch_started", port=settings.port, max_sockets=settings.max_sockets)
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
