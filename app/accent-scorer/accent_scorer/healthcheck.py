"""Used by the deploy workflow over `flyctl ssh console`: GET /healthz on the machine itself.

`python -m accent_scorer.healthcheck [--build <id>]` exits 0 when the model is loaded at the pinned
version (and, with --build, the machine runs that build), else 1. /healthz needs no token, so no secret
crosses the workflow log.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request

from .config import MODEL_VERSION


def check(body: dict, build: str | None) -> bool:
    if body.get("ok") is not True or body.get("model_version") != MODEL_VERSION:
        return False
    return build is None or body.get("build") == build


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=None)
    args = parser.parse_args(argv)
    port = os.environ.get("ACCENT_SCORER_PORT", "8080")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=5) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        print(f"healthcheck: not ready ({type(exc).__name__})")
        return 1
    if check(body, args.build):
        print(f"healthcheck: ok, model {MODEL_VERSION} loaded, build {body.get('build')}")
        return 0
    print(f"healthcheck: not ok (ok={body.get('ok')}, build={body.get('build')})")
    return 1


if __name__ == "__main__":
    sys.exit(main())
