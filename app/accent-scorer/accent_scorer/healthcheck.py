"""Used by the deploy workflow over `flyctl ssh console`: GET /healthz on the machine itself.

Exit 0 when the model is loaded and the version is the pinned one, else 1. /healthz needs no token, so
no secret crosses the workflow log.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request

from .config import MODEL_VERSION


def main() -> int:
    port = os.environ.get("ACCENT_SCORER_PORT", "8080")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=5) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        print(f"healthcheck: not ready ({type(exc).__name__})")
        return 1
    if body.get("ok") is True and body.get("model_version") == MODEL_VERSION:
        print(f"healthcheck: ok, model {MODEL_VERSION} loaded")
        return 0
    print("healthcheck: unexpected answer")
    return 1


if __name__ == "__main__":
    sys.exit(main())
