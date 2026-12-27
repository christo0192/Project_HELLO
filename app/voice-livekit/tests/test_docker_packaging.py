"""Static Docker-packaging tests — the runtime image ships every first-party
module the entrypoint imports, and ships it where the interpreter looks.

Regression origin (PR102): project-hello-voice v40 ran `python agent.py start`
and crashed with `ModuleNotFoundError: No module named 'phone'`. P4a added
`import phone` to agent.py but the Dockerfile COPY list was not updated, so
phone.py never entered the image.

These tests exercise `scripts/docker_import_closure.py` — the SAME analyzer
`scripts/validate-container.sh` runs in CI, not a second copy of it, so a
mutation control here is a control on the shipped gate. They pin four
properties of the real Dockerfile and prove each one non-vacuously:

  1. the closure ROOT is derived from the FINAL STAGE's JSON ENTRYPOINT (a
     renamed or unparseable entrypoint must fail, never silently skip; an
     earlier stage's ENTRYPOINT is not what the image runs);
  2. the transitive first-party import closure of that root is fully COPY'd
     IN THE FINAL STAGE;
  3. every worker-source COPY resolves to /app (the adjacent failure: all
     modules ship, none are importable);
  4. the EFFECTIVE final WORKDIR is where the entrypoint script resolves (the
     second disguise: the modules land in /app and the interpreter starts in
     /srv, dying with `can't open file '/srv/agent.py'`);
  5. no secret/env file is COPY'd.

The container starts ``worker_main.py``, a launcher that imports ``agent``, so
that agent.py is read from its compiled copy. ``LauncherTest`` pins what that
file may do and ``CompiledPythonTest`` pins that the image's compiled files are
made in a way Python really uses.

Pure static analysis: no LiveKit SDK import, no network, no Docker. Runs under
the same `unittest discover` as every other worker test (quality.yml).
"""

from __future__ import annotations

import ast
import importlib.util
import os
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
CTX = os.path.dirname(HERE)  # app/voice-livekit
REPO = os.path.dirname(os.path.dirname(CTX))
DOCKERFILE = os.path.join(CTX, "Dockerfile")
ANALYZER = os.path.join(REPO, "scripts", "docker_import_closure.py")
COMPILED_CHECK = os.path.join(REPO, "scripts", "check_compiled_python.py")
LAUNCHER = os.path.join(CTX, "worker_main.py")


def _load_analyzer():
    """Load the exact analyzer CI runs, by path (it is not an installed pkg)."""
    spec = importlib.util.spec_from_file_location("docker_import_closure", ANALYZER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


dic = _load_analyzer()


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def _write_fixture(directory: str, files: dict) -> None:
    for name, content in files.items():
        with open(os.path.join(directory, name), "w", encoding="utf-8") as handle:
            handle.write(content)


def _fixture_dockerfile(copy_line: str, workdir: str | None = "/app",
                        entrypoint: str | None = 'ENTRYPOINT ["python", "agent.py", "start"]',
                        workdir_after_copy: str | None = None,
                        builder_entrypoint: str | None = None) -> str:
    parts = [
        "FROM python:3.12-slim AS builder",
        "RUN pip install --no-cache-dir -r requirements.txt",
    ]
    if builder_entrypoint is not None:
        parts.append(builder_entrypoint)
    parts.append("FROM python:3.12-slim AS runtime")
    if workdir is not None:
        parts.append("WORKDIR " + workdir)
    parts.append("USER 1000:1000")
    parts.append(copy_line)
    if workdir_after_copy is not None:
        parts.append("WORKDIR " + workdir_after_copy)
    if entrypoint is not None:
        parts.append(entrypoint)
    return "\n".join(parts) + "\n"


class DockerPackagingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.local = dic.local_modules(CTX)
        self.dockerfile = _read(DOCKERFILE)
        self.entry, self.entry_script, self.entry_error = dic.entrypoint_root(
            self.dockerfile, self.local
        )
        self.assertIsNone(self.entry_error, self.entry_error)
        self.closure = dic.import_closure(CTX, self.entry)
        self.copy_srcs = dic.copy_sources(self.dockerfile)
        self.copy_set = {t.rstrip("/") for t in self.copy_srcs}
        self.result = dic.analyze(CTX)

    # ── the real image ────────────────────────────────────────────────────
    def test_real_context_is_fully_green(self) -> None:
        self.assertIsNone(self.result["entry_error"])
        self.assertEqual(self.result["missing"], [])
        self.assertEqual(self.result["bad_dest"], [])
        self.assertEqual(self.result["bad_workdir"], [])
        self.assertEqual(self.result["forbidden"], [])

    def test_real_image_starts_where_the_modules_land(self) -> None:
        # The effective final WORKDIR, and the path the interpreter will open.
        self.assertEqual(self.result["final_workdir"], "/app")
        self.assertEqual(
            dic.entrypoint_start_path(self.entry_script, self.result["final_workdir"]),
            "/app/worker_main.py",
        )

    def test_closure_root_is_derived_from_the_entrypoint(self) -> None:
        # Not hardcoded: the root is whatever the container actually starts.
        self.assertEqual(self.entry, "worker_main")

    def test_the_launcher_does_not_shrink_what_the_closure_protects(self) -> None:
        # Rooted at the launcher, the check must still cover everything it
        # covered when agent.py was the root: agent's closure plus one file.
        self.assertEqual(self.closure, dic.import_closure(CTX, "agent") | {"worker_main"})
        # And it goes red when either half of the pair is not shipped.
        for name in ("worker_main.py", "agent.py"):
            with self.subTest(dropped=name), tempfile.TemporaryDirectory() as fixture:
                shipped = [n for n in ("agent.py", "helper.py", "worker_main.py") if n != name]
                _write_fixture(fixture, {
                    "Dockerfile": _fixture_dockerfile(
                        f"COPY {' '.join(shipped)} ./",
                        entrypoint='ENTRYPOINT ["python", "worker_main.py", "start"]',
                    ),
                    "worker_main.py": _read(LAUNCHER),
                    "agent.py": "import helper\n",
                    "helper.py": "X = 1\n",
                })
                self.assertEqual(dic.analyze(fixture)["missing"], [name])

    def test_closure_is_non_trivial(self) -> None:
        self.assertIn("agent", self.closure)
        self.assertIn("phone", self.closure)
        self.assertGreaterEqual(len(self.closure), 5)

    def test_every_imported_module_is_copied(self) -> None:
        missing = sorted(
            self.local[m].rstrip("/")
            for m in self.closure
            if self.local[m].rstrip("/") not in self.copy_set
        )
        self.assertEqual(
            missing, [], f"import closure not covered by Dockerfile COPY: {missing}"
        )

    def test_phone_is_copied(self) -> None:
        # The exact PR102 regression, pinned explicitly.
        self.assertIn("phone", self.closure, "agent.py must import phone")
        self.assertIn("phone.py", self.copy_set, "phone.py must be COPY'd into the image")

    def test_no_secret_or_env_file_copied(self) -> None:
        for src in self.copy_srcs:
            base = os.path.basename(src.rstrip("/"))
            self.assertFalse(dic.is_forbidden(base), f"forbidden file in COPY: {src}")

    def test_non_runtime_modules_excluded(self) -> None:
        # voice_quality_harness and model_governance are not on the runtime
        # import path and must stay OUT of the image (minimal, no test/harness).
        self.assertNotIn("voice_quality_harness", self.closure)
        self.assertNotIn("model_governance", self.closure)
        self.assertNotIn("voice_quality_harness.py", self.copy_set)
        self.assertNotIn("model_governance", self.copy_set)

    # ── COPY parsing ──────────────────────────────────────────────────────
    def test_copy_parser_robust_to_real_dockerfile_shapes(self) -> None:
        # Backslash continuation, lowercase keyword, and a --chown flag: the
        # source on the continuation line must still be seen, the flag must not
        # be treated as a source, and the destination must be dropped.
        text = "FROM python:3.12-slim\ncopy --chown=1000:1000 agent.py \\\n     phone.py ./\n"
        self.assertEqual(sorted(dic.copy_sources(text)), ["agent.py", "phone.py"])
        # A `--from=` stage copy is ignored.
        self.assertEqual(
            dic.copy_sources("FROM python:3.12-slim\nCOPY --from=builder /opt/venv /opt/venv\n"), []
        )

    def test_instructions_before_the_first_from_belong_to_no_stage(self) -> None:
        # Docker rejects a COPY that precedes every FROM, so such a line cannot
        # put anything in an image. Pinned so the boundary is a decision rather
        # than an accident of the parser.
        self.assertEqual(dic.copy_sources("COPY agent.py ./\n"), [])
        self.assertEqual(dic.parse_stages("COPY agent.py ./\n"), [])
        # And a stage's WORKDIR/ENTRYPOINT do not leak across FROM.
        stages = dic.parse_stages(
            "FROM base AS a\nWORKDIR /build\nENTRYPOINT [\"python\", \"a.py\"]\n"
            "FROM base AS b\nCOPY agent.py ./\n"
        )
        self.assertEqual(len(stages), 2)
        self.assertEqual(stages[0]["workdir"], "/build")
        self.assertIsNone(stages[1]["workdir"])
        self.assertIsNone(stages[1]["entrypoint"])

    def test_secret_on_continuation_line_is_caught(self) -> None:
        # The exact false-green the review flagged: a secret hidden on a COPY
        # continuation line must not slip past the source parser + detector.
        srcs = dic.copy_sources("FROM python:3.12-slim\nCOPY agent.py \\\n     id_rsa ./\n")
        self.assertIn("id_rsa", srcs)
        self.assertTrue(any(dic.is_forbidden(os.path.basename(s)) for s in srcs))
        for name in ("service-account.json", ".netrc", "app.key", "my_secret.txt"):
            self.assertTrue(dic.is_forbidden(name), name)
        for ok in ("agent.py", ".env.example", "requirements.txt"):
            self.assertFalse(dic.is_forbidden(ok), ok)

    def test_assertion_is_non_vacuous(self) -> None:
        # If phone.py's COPY were dropped, the coverage check MUST go red.
        mutated = self.dockerfile.replace(" phone.py", "")
        mutated_set = {t.rstrip("/") for t in dic.copy_sources(mutated)}
        missing = [
            self.local[m].rstrip("/")
            for m in self.closure
            if self.local[m].rstrip("/") not in mutated_set
        ]
        self.assertIn("phone.py", missing)

    # ── destination resolution (L-1) ──────────────────────────────────────
    def test_real_worker_copy_destination_resolves_to_app(self) -> None:
        entries = [
            (srcs, dest, wd)
            for srcs, dest, wd in dic.copy_entries(self.dockerfile)
            if "agent.py" in srcs
        ]
        self.assertEqual(len(entries), 1, "exactly one worker-source COPY expected")
        _srcs, dest, workdir = entries[0]
        self.assertEqual(workdir, "/app", "WORKDIR /app must be in force at the worker COPY")
        self.assertTrue(dic.resolves_under_app(dest, workdir), f"destination {dest} must land in /app")

    def test_destination_resolution_accepts_and_rejects(self) -> None:
        self.assertTrue(dic.resolves_under_app("./", "/app"))
        self.assertTrue(dic.resolves_under_app(".", "/app"))
        self.assertTrue(dic.resolves_under_app("/app", None))
        self.assertTrue(dic.resolves_under_app("/app/", None))
        # Wrong destination, wrong WORKDIR, and an unresolvable relative one.
        self.assertFalse(dic.resolves_under_app("/elsewhere/", "/app"))
        self.assertFalse(dic.resolves_under_app("/app/sub/", "/app"))
        self.assertFalse(dic.resolves_under_app("./", "/srv"))
        self.assertFalse(dic.resolves_under_app("./", None))
        # A single source copied to an explicitly named destination file is a
        # valid Docker shape: its PARENT is what must be /app.
        self.assertTrue(dic.resolves_under_app("/app/agent.py", "/app", ["agent.py"]))
        self.assertTrue(dic.resolves_under_app("/app/agent.py", None, ["agent.py"]))
        self.assertFalse(dic.resolves_under_app("/srv/agent.py", "/app", ["agent.py"]))
        # ...and it stays a directory rule for multi-source and trailing-slash
        # forms, so the relaxation cannot be used to smuggle a bad destination.
        self.assertFalse(dic.resolves_under_app("/app/agent.py", "/app", ["agent.py", "helper.py"]))
        self.assertFalse(dic.resolves_under_app("/app/sub/", "/app", ["agent.py"]))

    def test_mutated_destination_goes_red_end_to_end(self) -> None:
        # The reviewed false-green: every module COPY'd, none importable.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile("COPY agent.py helper.py /elsewhere/"),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["missing"], [])  # the modules DO ship...
            self.assertTrue(result["bad_dest"], "wrong destination must be reported")
            self.assertIn("/elsewhere/", result["bad_dest"][0])
        # A single-source COPY naming the destination file is accepted.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile(
                    "COPY agent.py /app/agent.py\nCOPY helper.py /app/helper.py"
                ),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["bad_dest"], [])
            self.assertEqual(result["missing"], [])
        # Positive control on the same fixture shape: /app is accepted.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile("COPY agent.py helper.py ./"),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            self.assertEqual(dic.analyze(fixture)["bad_dest"], [])

    # ── entrypoint-derived closure root (L-2) ─────────────────────────────
    def test_renamed_entrypoint_reroots_the_closure(self) -> None:
        # A hardcoded `agent` root would silently skip this context entirely.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile(
                    "COPY main.py ./", entrypoint='ENTRYPOINT ["python", "main.py", "start"]'
                ),
                "main.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["entry"], "main")
            self.assertEqual(result["missing"], ["helper.py"])

    def test_wrong_root_with_missing_dependency_goes_red(self) -> None:
        # agent.py exists and is fully covered, but it is not what runs.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile(
                    "COPY agent.py main.py ./", entrypoint='ENTRYPOINT ["python", "main.py", "start"]'
                ),
                "agent.py": "X = 1\n",
                "main.py": "import helper\n",
                "helper.py": "Y = 2\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["entry"], "main")
            self.assertEqual(result["missing"], ["helper.py"])

    def test_unusable_entrypoints_fail_closed(self) -> None:
        local = {"agent": "agent.py"}
        cases = {
            "ENTRYPOINT_MISSING": _fixture_dockerfile("COPY agent.py ./", entrypoint=None),
            "ENTRYPOINT_NOT_EXEC_FORM": _fixture_dockerfile(
                "COPY agent.py ./", entrypoint="ENTRYPOINT python agent.py start"
            ),
            "ENTRYPOINT_UNPARSEABLE": _fixture_dockerfile(
                "COPY agent.py ./", entrypoint='ENTRYPOINT ["python", "agent.py",'
            ),
            "ENTRYPOINT_NOT_PYTHON": _fixture_dockerfile(
                "COPY agent.py ./", entrypoint='ENTRYPOINT ["/bin/sh", "-c", "start"]'
            ),
            "ENTRYPOINT_NOT_FIRST_PARTY": _fixture_dockerfile(
                "COPY agent.py ./", entrypoint='ENTRYPOINT ["python", "/opt/vendor/run.py"]'
            ),
        }
        for expected, text in cases.items():
            with self.subTest(expected):
                root, script, error = dic.entrypoint_root(text, local)
                self.assertIsNone(root)
                self.assertIsNone(script)
                self.assertIsNotNone(error)
                self.assertTrue(error.startswith(expected), error)
        # Positive control: the good shape still resolves.
        root, script, error = dic.entrypoint_root(_fixture_dockerfile("COPY agent.py ./"), local)
        self.assertEqual((root, script, error), ("agent", "agent.py", None))

    def test_failure_codes_name_the_actual_cause(self) -> None:
        # A code that misnames the cause is a false explanation in a CI log:
        # `python -m agent` has NO script and two .py args are AMBIGUOUS —
        # neither is "the interpreter is not python".
        local = {"agent": "agent.py", "helper": "helper.py"}
        for entrypoint, expected in (
            ('ENTRYPOINT ["python", "-m", "agent"]', "ENTRYPOINT_NO_SCRIPT"),
            ('ENTRYPOINT ["python", "agent.py", "helper.py"]', "ENTRYPOINT_AMBIGUOUS"),
            ('ENTRYPOINT ["/bin/sh", "-c", "start"]', "ENTRYPOINT_NOT_PYTHON"),
        ):
            with self.subTest(expected):
                _root, _script, error = dic.entrypoint_root(
                    _fixture_dockerfile("COPY agent.py ./", entrypoint=entrypoint), local
                )
                self.assertTrue(error.startswith(expected), error)

    def test_entrypoint_is_scoped_to_the_final_stage(self) -> None:
        # FROM resets ENTRYPOINT: an entrypoint declared only in the builder is
        # not what the image runs, so it must not root the closure.
        local = {"agent": "agent.py"}
        text = _fixture_dockerfile(
            "COPY agent.py ./",
            entrypoint=None,
            builder_entrypoint='ENTRYPOINT ["python", "agent.py", "start"]',
        )
        root, _script, error = dic.entrypoint_root(text, local)
        self.assertIsNone(root)
        self.assertTrue(error.startswith("ENTRYPOINT_MISSING"), error)

    # ── the interpreter must start where the modules landed (M-1) ─────────
    def test_final_workdir_moved_after_the_copy_goes_red(self) -> None:
        # Every module lands in /app, every other rule is green, and the
        # container still dies with `can't open file '/srv/agent.py'`.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile("COPY agent.py helper.py ./", workdir_after_copy="/srv"),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["missing"], [])
            self.assertEqual(result["bad_dest"], [])       # the destination IS /app...
            self.assertEqual(result["final_workdir"], "/srv")
            self.assertTrue(result["bad_workdir"], "moved final WORKDIR must be reported")
            self.assertIn("/srv/agent.py", result["bad_workdir"][0])

    def test_workdir_subdirectory_with_parent_destination_goes_red(self) -> None:
        # The same hole from the other side: destination /app, cwd /app/x.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile("COPY agent.py helper.py ../", workdir="/app/x"),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertEqual(result["bad_dest"], [])
            self.assertTrue(result["bad_workdir"])
            self.assertIn("/app/x/agent.py", result["bad_workdir"][0])

    def test_entrypoint_start_path_resolution(self) -> None:
        self.assertEqual(dic.entrypoint_start_path("agent.py", "/app"), "/app/agent.py")
        self.assertEqual(dic.entrypoint_start_path("agent.py", "/srv"), "/srv/agent.py")
        self.assertEqual(dic.entrypoint_start_path("/app/agent.py", None), "/app/agent.py")
        self.assertEqual(dic.entrypoint_start_path("/opt/agent.py", "/app"), "/opt/agent.py")
        # A relative script with no declared WORKDIR is not statically knowable.
        self.assertIsNone(dic.entrypoint_start_path("agent.py", None))

    def test_absolute_entrypoint_outside_app_goes_red(self) -> None:
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile(
                    "COPY agent.py helper.py ./",
                    entrypoint='ENTRYPOINT ["python", "/opt/agent.py", "start"]',
                ),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            result = dic.analyze(fixture)
            self.assertTrue(result["bad_workdir"])
            self.assertIn("/opt/agent.py", result["bad_workdir"][0])
        # Positive control: the absolute /app form is accepted.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile": _fixture_dockerfile(
                    "COPY agent.py helper.py ./",
                    entrypoint='ENTRYPOINT ["python", "/app/agent.py", "start"]',
                ),
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            self.assertEqual(dic.analyze(fixture)["bad_workdir"], [])

    def test_builder_stage_copy_does_not_cover_the_closure(self) -> None:
        # A module COPY'd only into the builder never reaches the image.
        with tempfile.TemporaryDirectory() as fixture:
            _write_fixture(fixture, {
                "Dockerfile":
                    "FROM python:3.12-slim AS builder\n"
                    "RUN pip install --no-cache-dir -r requirements.txt\n"
                    "COPY helper.py ./\n"
                    "FROM python:3.12-slim AS runtime\n"
                    "WORKDIR /app\nUSER 1000:1000\n"
                    "COPY agent.py ./\n"
                    'ENTRYPOINT ["python", "agent.py", "start"]\n',
                "agent.py": "import helper\n",
                "helper.py": "X = 1\n",
            })
            self.assertEqual(dic.analyze(fixture)["missing"], ["helper.py"])


class LauncherTest(unittest.TestCase):
    """worker_main.py is run twice over: once as the main process, and once more
    in every job process under the name ``__mp_main__``."""

    def _run_as(self, run_name: str) -> int:
        started = []
        agent = types.ModuleType("agent")
        agent.run_worker_app = lambda: started.append(1)
        with mock.patch.dict(sys.modules, {"agent": agent}):
            runpy.run_path(LAUNCHER, run_name=run_name)
        return len(started)

    def test_it_starts_the_worker_exactly_once(self) -> None:
        self.assertEqual(self._run_as("__main__"), 1)

    def test_it_starts_nothing_in_a_job_process_or_on_import(self) -> None:
        self.assertEqual(self._run_as("__mp_main__"), 0)
        self.assertEqual(self._run_as("worker_main"), 0)

    def test_it_holds_nothing_but_the_guard(self) -> None:
        # Anything else here would be compiled again at every start, and would
        # run in every job process.
        body = ast.parse(_read(LAUNCHER)).body
        self.assertEqual([type(node) for node in body], [ast.Expr, ast.If])
        self.assertEqual(ast.unparse(body[1].test), "__name__ == '__main__'")
        self.assertEqual(
            [ast.unparse(node) for node in body[1].body],
            ["from agent import run_worker_app", "run_worker_app()"],
        )


class CompiledPythonTest(unittest.TestCase):
    """The image must ship compiled files AND let Python read them."""

    def setUp(self) -> None:
        text = re.sub(r"\\\s*\n", " ", _read(DOCKERFILE))
        lines = [line.strip() for line in text.splitlines()]
        lines = [line for line in lines if line and not line.startswith("#")]
        last_from = max(i for i, line in enumerate(lines) if line.startswith("FROM "))
        self.builder, self.runtime = lines[:last_from], lines[last_from:]

    def _compile_steps(self, stage: list, target: str) -> list:
        return [
            i for i, line in enumerate(stage)
            if line.startswith("RUN ") and "-m compileall" in line
            and target in line.split("||")[0].split()
        ]

    def test_nothing_hides_the_compiled_files(self) -> None:
        for line in self.builder + self.runtime:
            self.assertNotIn("PYTHONPYCACHEPREFIX", line)

    def test_packages_standard_library_and_own_files_are_compiled(self) -> None:
        for stage, target in (
            (self.builder, "/opt/venv/lib"),
            (self.runtime, "/usr/local/lib/python3.12"),
            (self.runtime, "/app"),
        ):
            with self.subTest(target=target):
                steps = self._compile_steps(stage, target)
                self.assertEqual(len(steps), 1)
                self.assertIn(" -f --invalidation-mode unchecked-hash ", stage[steps[0]])

    def test_the_order_is_install_or_copy_then_compile_then_leave_root(self) -> None:
        (venv,) = self._compile_steps(self.builder, "/opt/venv/lib")
        self.assertGreater(venv, max(i for i, l in enumerate(self.builder) if "pip install" in l))
        (own,) = self._compile_steps(self.runtime, "/app")
        copies = [i for i, l in enumerate(self.runtime) if l.startswith("COPY ")]
        user = next(i for i, l in enumerate(self.runtime) if l.startswith("USER "))
        self.assertGreater(own, max(copies))
        self.assertLess(own, user)
        # Our own files: a failed compile must stop the build.
        self.assertNotIn("||", self.runtime[own])

    def test_the_image_check_sees_used_missing_and_hidden_files(self) -> None:
        # The check that validate-container.sh --docker runs in the image, on a
        # small folder: green when used, red when missing, hidden, time-based or
        # stale, and Python itself still starts in every red case.
        def check(folder: str, **env: str) -> subprocess.CompletedProcess:
            clean = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
            with open(COMPILED_CHECK, encoding="utf-8") as script:
                return subprocess.run(
                    [sys.executable, "-B", "-", "--app-dir", folder, "--import", "agent"],
                    stdin=script, capture_output=True, text=True, env={**clean, **env},
                    timeout=120,
                )

        def compile_all(folder: str, mode: str) -> None:
            subprocess.run(
                [sys.executable, "-m", "compileall", "-q", "-f", "--invalidation-mode", mode, folder],
                check=True, timeout=120,
                env={k: v for k, v in os.environ.items() if k != "PYTHONPYCACHEPREFIX"},
            )

        if getattr(os, "getuid", lambda: 1000)() == 0:
            self.skipTest("the check refuses to run as root")
        with tempfile.TemporaryDirectory() as folder:
            folder = os.path.realpath(folder)
            _write_fixture(folder, {
                # Like anyio: parses its own source at import (0x400 is ast's
                # PyCF_ONLY_AST). Not a red case. Imports nothing else: whether
                # THIS machine's standard library is compiled must not matter.
                "agent.py": "import helper\ncompile('X = 1', __file__, 'exec', 0x400)\n",
                "helper.py": "X = 1\n",
            })
            missing = check(folder)
            compile_all(folder, "unchecked-hash")
            used = check(folder)
            hidden = check(folder, PYTHONPYCACHEPREFIX=os.path.join(folder, "elsewhere"))
            _write_fixture(folder, {"helper.py": "X = 2\n"})
            stale = check(folder)
            compile_all(folder, "timestamp")
            time_based = check(folder)
            shutil.rmtree(os.path.join(folder, "__pycache__"))
        self.assertEqual(used.returncode, 0, used.stdout + used.stderr)
        self.assertIn(" 0 compiled from source", used.stdout)
        for name, result in (("missing", missing), ("hidden", hidden)):
            with self.subTest(name):
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                for file in ("agent.py", "helper.py"):
                    self.assertRegex(result.stdout, rf"{file}: compiled from source at import")
        # Python runs the old code here and compiles nothing, so only the
        # comparison with the source can see it, and only for the changed file.
        self.assertEqual(stale.returncode, 1, stale.stdout + stale.stderr)
        self.assertIn(" 0 compiled from source", stale.stdout)
        self.assertIn("helper.py: compiled from another version of this file", stale.stdout)
        self.assertNotIn("agent.py: compiled", stale.stdout)
        self.assertEqual(time_based.returncode, 1)
        self.assertIn("depends on file times", time_based.stdout)


if __name__ == "__main__":
    unittest.main()
