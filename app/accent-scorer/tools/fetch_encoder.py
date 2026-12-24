"""Build-time only: fetch the XLS-R encoder at its pinned revision into the Hugging Face cache and check it.

Run by the Dockerfile with HF_HOME set to the image's baked cache. It downloads exactly the two files the
encoder needs (config.json and model.safetensors; never pytorch_model.bin, never a pickle) at revision
13c621bf60edceade45b15915ef17bfbe73e4979 (the Hub's safetensors conversion, refs/pr/36; `main` has only
pytorch_model.bin) and fails the build unless each file's sha256 and size match the constants below.

The constants were read once from the Hub's file listing
(GET https://huggingface.co/api/models/facebook/wav2vec2-xls-r-300m/tree/<revision>: model.safetensors
`lfs.oid` and `size`) and, for config.json, from the sha256 of the file itself; the scorer core's README
names the same model.safetensors sha256. At run time the service sets HF_HUB_OFFLINE=1 and never reaches
the Hub.
"""

from __future__ import annotations

import hashlib
import sys

REPO_ID = "facebook/wav2vec2-xls-r-300m"
REVISION = "13c621bf60edceade45b15915ef17bfbe73e4979"
FILES = {
    "config.json": ("0bffa0d0e98153e883b828d86491f3c6062cb563dc9d7a9cfd1790da30c286ac", 1568),
    "model.safetensors": ("683ca455157e8c9da75a67eb0c7737768f3db9f0876e3ca1fec53320babdfe6b", 1269615400),
}


def sha256_of(path: str) -> tuple[str, int]:
    h = hashlib.sha256()
    n = 0
    with open(path, "rb") as fh:
        while True:
            block = fh.read(1 << 20)
            if not block:
                break
            h.update(block)
            n += len(block)
    return h.hexdigest(), n


def main() -> int:
    from huggingface_hub import hf_hub_download

    for name, (want_sha, want_size) in FILES.items():
        path = hf_hub_download(REPO_ID, name, revision=REVISION)
        got_sha, got_size = sha256_of(path)
        if got_sha != want_sha or got_size != want_size:
            print(f"fetch_encoder: {name} does not match the pin (sha256 {got_sha}, {got_size} bytes)", file=sys.stderr)
            return 1
        print(f"fetch_encoder: {name} ok ({got_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
