#!/bin/sh
# Regenerates the hashed requirement files from the .in files (needs uv). Run from app/accent-scorer.
# torch is pinned by hand in requirements-torch.txt (hashes from https://download.pytorch.org/whl/cpu/torch/).
set -eu
uv pip compile requirements.in --python-version 3.12 --python-platform x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements.compiled.txt
uv pip compile requirements-test.in --python-version 3.12 --python-platform x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-test.compiled.txt
echo "Now replace the bodies of requirements.txt and requirements-test.txt (keep their header comments) and run the tests."
