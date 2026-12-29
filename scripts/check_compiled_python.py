#!/usr/bin/env python3
"""Proves that the worker image's compiled Python files are really used.

Runs INSIDE the built image, offline, as the image's own user:

    docker run --rm -i --network none --entrypoint python IMAGE - < scripts/check_compiled_python.py

Python raises the audit event ``compile`` each time it turns source text into
code, and does not raise it when it loads a compiled file. So the check counts
those events, when the import system raises them, while it imports what the
worker imports. (A package may also parse a source file itself: anyio reads its
own __init__.py to list its names. That says nothing about compiled files.) "The .pyc files exist"
would not be a proof: before this check existed they did exist in /opt/venv, and
PYTHONPYCACHEPREFIX made Python ignore every one of them.

Fails when: the user is root; a file of ours has no compiled copy, an unreadable
one, one of another Python version, one that depends on file times, or one made
from other source text than the file has now (Python would not notice: it runs
the old code); or any .py file under the app folder, the packages or the standard library was compiled
from source during the imports. Standard library only; no network.
"""

from __future__ import annotations

import argparse
import importlib
import importlib.util
import os
import sys
import sysconfig
import time

UNCHECKED_HASH = 0b01  # PEP 552: hash-based, never compared with the source


def compiled_copy_problem(source: str) -> str | None:
    """Why the compiled copy of ``source`` would not be used as built, or None."""
    cached = importlib.util.cache_from_source(source)
    try:
        with open(cached, "rb") as handle:
            header = handle.read(16)
    except OSError as exc:
        return f"{source}: no usable compiled copy ({type(exc).__name__})"
    if header[:4] != importlib.util.MAGIC_NUMBER:
        return f"{source}: compiled by another Python version"
    if int.from_bytes(header[4:8], "little") != UNCHECKED_HASH:
        return f"{source}: compiled copy depends on file times or is re-checked"
    with open(source, "rb") as handle:
        if header[8:16] != importlib.util.source_hash(handle.read()):
            return f"{source}: compiled from another version of this file"
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-dir", default="/app")
    parser.add_argument("--import", dest="modules", default="worker_main,agent,r1_session,phone_inbound_worker")
    args = parser.parse_args(argv)
    app_dir = os.path.realpath(args.app_dir)

    problems: list[str] = []
    if getattr(os, "getuid", lambda: 1000)() == 0:
        problems.append("running as root: an unreadable file would go unnoticed")

    sources = sorted(
        os.path.join(app_dir, name) for name in os.listdir(app_dir) if name.endswith(".py")
    )
    if not sources:
        problems.append(f"no Python files in {app_dir}")
    problems += [p for p in map(compiled_copy_problem, sources) if p]

    roots = {app_dir} | {
        os.path.realpath(sysconfig.get_path(name)) for name in ("stdlib", "purelib", "platlib")
    }
    from_source: list[str] = []

    def watch(event: str, details: tuple) -> None:
        if event != "compile" or not isinstance(details[1], str):
            return
        by_import = sys._getframe(1).f_code.co_filename.startswith("<frozen importlib")
        if by_import and details[1].endswith(".py"):
            path = os.path.realpath(details[1])
            if any(path.startswith(root + os.sep) for root in roots):
                from_source.append(path)

    if app_dir not in sys.path:
        sys.path.insert(0, app_dir)
    sys.addaudithook(watch)
    started, cpu = time.perf_counter(), time.process_time()
    for name in args.modules.split(","):
        importlib.import_module(name)
    took, cpu = time.perf_counter() - started, time.process_time() - cpu

    problems += [f"{path}: compiled from source at import" for path in from_source]
    print(
        f"compiled-python: {len(sources)} own files, {len(sys.modules)} modules loaded, "
        f"{len(from_source)} compiled from source, import {cpu:.2f} CPU s / {took:.2f} s"
    )
    for line in problems[:20]:
        print(f"  {line}")
    if len(problems) > 20:
        print(f"  ... and {len(problems) - 20} more")
    print("compiled-python: " + ("FAIL" if problems else "OK"))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
