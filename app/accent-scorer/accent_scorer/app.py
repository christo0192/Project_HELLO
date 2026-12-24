"""Process entry: settings, the real scorer wiring, the server."""

from __future__ import annotations

import functools
import logging

from aiohttp import web

from .config import load_settings
from .log import log
from .service import Service


def build_service() -> Service:
    settings = load_settings()
    # Imported here so importing the package (tests, tools) never needs torch.
    from . import scorer

    score_fn = functools.partial(
        _score,
        scorer,
        max_speech_s=settings.max_speech_s,
        threads=settings.threads,
        max_file_s=settings.max_file_audio_s,
        max_total_s=settings.max_total_audio_s,
    )
    return Service(settings, score_fn, functools.partial(scorer._load, None, settings.threads))


def _score(scorer, paths, should_stop, **kwargs):
    out = scorer.score_candidate(paths, should_stop=should_stop, **kwargs)
    out.pop("f0_median", None)  # never leaves the core (owner rule: no pitch on any surface)
    return out


def main() -> None:
    # aiohttp's own error logs can quote a URL from an exception: our handlers catch everything, and the
    # framework loggers are kept quiet so nothing it prints can carry one.
    logging.basicConfig(level=logging.WARNING)
    for name in ("aiohttp", "aiohttp.access", "aiohttp.server", "aiohttp.client", "aiohttp.web"):
        logging.getLogger(name).setLevel(logging.CRITICAL)
    service = build_service()
    s = service.settings
    log("start", port=s.port, threads=s.threads, token_ok=s.token_ok, host_ok=s.host_ok)
    web.run_app(service.make_app(), host="0.0.0.0", port=s.port, access_log=None, print=None,
                shutdown_timeout=10.0, handle_signals=True)
