"""Download the pinned model files of models.json and verify each sha256 and size.

    python tools/fetch_models.py --dest <dir>

Used by the Dockerfile (image build) and by CI. Fails (exit 1) on any mismatch and leaves no
partial file behind. Only https URLs from models.json are fetched; redirects are followed only to
https. Files already present with the right hash are kept.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

LOCK = Path(__file__).resolve().parents[1] / "models.json"
MAX_BYTES = 64 * 1024 * 1024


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


def fetch(dest: Path) -> int:
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    dest.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(_HttpsOnly)
    for model in lock["models"]:
        target = dest / model["file"]
        if target.is_file() and sha256_of(target) == model["sha256"]:
            print(f"ok (cached) {model['file']}")
            continue
        if not model["url"].startswith("https://"):
            print(f"refused non-https url for {model['file']}", file=sys.stderr)
            return 1
        fd, tmp_name = tempfile.mkstemp(dir=dest, prefix=".partial-")
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as out, opener.open(model["url"], timeout=120) as resp:
                total = 0
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_BYTES:
                        raise ValueError("model too large")
                    out.write(chunk)
            digest = sha256_of(tmp)
            if digest != model["sha256"] or tmp.stat().st_size != model["bytes"]:
                print(f"checksum mismatch for {model['file']}", file=sys.stderr)
                return 1
            tmp.replace(target)
            print(f"ok {model['file']}")
        finally:
            if tmp.exists():
                tmp.unlink()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", required=True)
    args = parser.parse_args()
    return fetch(Path(args.dest))


if __name__ == "__main__":
    sys.exit(main())
