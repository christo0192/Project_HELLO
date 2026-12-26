"""Download the pinned model files of models.json and verify each sha256 and size.

    python tools/fetch_models.py --dest <dir>                  # the runtime models ("models")
    python tools/fetch_models.py --dest <dir> --only glintr100.onnx

Used by the Dockerfile (image build) and by CI; ``export_voice_models.py`` uses ``fetch_entry`` for
the export sources. Fails (exit 1) on any mismatch and leaves no partial file behind. Only https
URLs from models.json are fetched; redirects are followed only to https. Files already present
with the right hash are kept. A busy server or a broken line is tried again; a refusal or a wrong
checksum is not.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

LOCK = Path(__file__).resolve().parents[1] / "models.json"
SLACK_BYTES = 1024 * 1024
# ``tempfile.mkstemp`` creates the download as owner-only (0600) and ``replace`` keeps that mode.
# The image build runs this as root and the watcher runs as uid 1000, so an owner-only model file
# is "permission denied" for every engine at start (first deploy, 2026-12-13). Model files are
# public downloads: world-readable, owner-writable.
MODEL_FILE_MODE = 0o644
ATTEMPTS = 4
FIRST_WAIT_SEC = 5.0  # then 10 and 20
BUSY_STATUS = frozenset({408, 429, 500, 502, 503, 504})


class _HttpsOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        if not newurl.startswith("https://"):
            raise urllib.error.HTTPError(newurl, code, "refused non-https redirect", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_lock() -> dict[str, Any]:
    return json.loads(LOCK.read_text(encoding="utf-8"))


def _may_pass(exc: Exception) -> bool:
    """True for a fault that may be gone in a moment: a busy server or a broken line."""
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code in BUSY_STATUS
    return isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException))


def fetch_entry(entry: dict[str, Any], dest: Path, opener: urllib.request.OpenerDirector | None = None) -> bool:
    """Fetch one ``{file, url, sha256, bytes}`` entry into ``dest / file``. True when verified."""
    opener = opener or urllib.request.build_opener(_HttpsOnly)
    if ".." in Path(entry["file"]).parts or Path(entry["file"]).is_absolute():
        print(f"refused path {entry['file']}", file=sys.stderr)
        return False
    target = dest / entry["file"]
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_file() and sha256_of(target) == entry["sha256"]:
        os.chmod(target, MODEL_FILE_MODE)
        print(f"ok (cached) {entry['file']}")
        return True
    if not entry["url"].startswith("https://"):
        print(f"refused non-https url for {entry['file']}", file=sys.stderr)
        return False
    for attempt in range(1, ATTEMPTS + 1):
        try:
            return _fetch_once(entry, target, opener)
        except Exception as exc:
            if attempt == ATTEMPTS or not _may_pass(exc):
                raise
            wait = FIRST_WAIT_SEC * 2 ** (attempt - 1)
            print(f"{entry['file']}: {exc}; again in {wait:.0f} s", file=sys.stderr)
            time.sleep(wait)
    return False


def _fetch_once(entry: dict[str, Any], target: Path, opener: urllib.request.OpenerDirector) -> bool:
    limit = int(entry["bytes"]) + SLACK_BYTES
    fd, tmp_name = tempfile.mkstemp(dir=target.parent, prefix=".partial-")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as out, opener.open(entry["url"], timeout=300) as resp:
            total = 0
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise ValueError("model too large")
                out.write(chunk)
        if total < int(entry["bytes"]):
            raise ConnectionError(f"cut off after {total} of {entry['bytes']} bytes")
        digest = sha256_of(tmp)
        if digest != entry["sha256"] or tmp.stat().st_size != entry["bytes"]:
            print(f"checksum mismatch for {entry['file']}", file=sys.stderr)
            return False
        os.chmod(tmp, MODEL_FILE_MODE)
        tmp.replace(target)
        print(f"ok {entry['file']}")
        return True
    finally:
        if tmp.exists():
            tmp.unlink()


def fetch(dest: Path, only: set[str] | None = None) -> int:
    lock = load_lock()
    dest.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(_HttpsOnly)
    for model in lock["models"]:
        if only and model["file"] not in only:
            continue
        if not fetch_entry(model, dest, opener):
            return 1
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", required=True)
    parser.add_argument("--only", action="append", help="fetch only this file (repeatable)")
    args = parser.parse_args()
    return fetch(Path(args.dest), set(args.only) if args.only else None)


if __name__ == "__main__":
    sys.exit(main())
