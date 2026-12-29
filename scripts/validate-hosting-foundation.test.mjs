#!/usr/bin/env node
/**
 * Hosting foundations — non-vacuous static/negative-control tests (L1).
 *
 * Verifies the managed-hosting lane deliverables:
 *  - requirements.txt: exact `==` direct pins only, expected pins present.
 *  - Dockerfile: multi-stage python:3.12-slim, non-root, production `start`
 *    entrypoint, no probe instruction, no blanket copy, no .env.
 *  - .dockerignore: excludes secrets/VCS/venv/caches/tests.
 *  - docker-compose.yml: non-root user, no probe, env passthrough only.
 *  - validate-container.sh and validate-no-secrets-baked.sh: baseline pass,
 *    seeded negative fixtures fail (non-vacuity proof).
 *  - ADR-0010 accepted; ADR-0007 supersession updated; index updated.
 *  - Runbooks present, OWNER_VERIFY-marked, no production claims, no secrets.
 *  - current-state invariants unchanged; no .env baked.
 *
 * Bounded: offline, no Docker, no network, no provider commands, no model
 * downloads, no secrets.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(`${name}: ${error.message}`);
    console.error(`not ok - ${name}: ${error.message}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(`${name}: ${error.message}`);
    console.error(`not ok - ${name}: ${error.message}`);
  }
}

const read = async (p) => readFile(path.join(root, p), "utf8");
const exists = async (p) => {
  try { await readFile(path.join(root, p)); return true; } catch { return false; }
};

const isExactPin = (line) => /^[A-Za-z0-9_.-]+==[^=]+$/.test(line);
const expectedPins = [
  "livekit-agents==1.6.4",
  "livekit-plugins-openai==1.6.4",
  "livekit-plugins-sarvam==1.6.4",
  "python-dotenv==1.2.2",
  "supabase==2.31.0",
  "httpx==0.28.1",
];


// ── requirements.txt ──────────────────────────────────────────────────────
await checkAsync("requirements.txt exists", async () => {
  assert.equal(await exists("app/voice-livekit/requirements.txt"), true);
});
await checkAsync("requirements.txt is exactly == pinned and non-vacuous", async () => {
  const content = await read("app/voice-livekit/requirements.txt");
  const depLines = content.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  assert.ok(depLines.length >= 6, "at least 6 pinned dependencies");
  for (const line of depLines) {
    assert.ok(isExactPin(line.trim()), `line is not an exact == pin: ${line}`);
    assert.ok(!/[<>=~*]/.test(line.replace(/==[^=]+$/, "")), `name constraint present: ${line}`);
  }
  for (const pin of expectedPins) {
    assert.ok(depLines.includes(pin), `missing expected pin ${pin}`);
  }
});
check("isExactPin negative controls", () => {
  assert.equal(isExactPin("livekit-agents>=1.6.4"), false);
  assert.equal(isExactPin("livekit-agents~=1.6.4"), false);
  assert.equal(isExactPin("livekit-agents"), false);
  assert.equal(isExactPin(""), false);
  assert.equal(isExactPin("livekit-agents==1.6.4==x"), false);
});

// ── Dockerfile ────────────────────────────────────────────────────────────
await checkAsync("Dockerfile contract", async () => {
  const dockerfile = await read("app/voice-livekit/Dockerfile");
  assert.match(dockerfile, /FROM python:3\.12-slim AS builder/);
  assert.match(dockerfile, /FROM python:3\.12-slim AS runtime/);
  assert.match(dockerfile, /USER 1000:1000/);
  assert.match(dockerfile, /groupadd --gid 1000 agent/);
  assert.match(dockerfile, /useradd --uid 1000 --gid 1000/);
  assert.match(dockerfile, /^ENTRYPOINT \["python", "worker_main\.py", "start"\]$/m);
  assert.doesNotMatch(dockerfile, /"dev"/);
  assert.doesNotMatch(dockerfile, /"console"/);
  assert.doesNotMatch(dockerfile, /^[ \t]*HEALTHCHECK/m);
  assert.doesNotMatch(dockerfile, /COPY \. \./);
  assert.doesNotMatch(dockerfile, /COPY .*\.env/);
  assert.match(dockerfile, /--no-cache-dir/);
  // The image ships compiled Python. PYTHONPYCACHEPREFIX also moves where Python
  // READS compiled files from, so setting it makes every start compile again.
  assert.doesNotMatch(dockerfile, /^(?!\s*#).*PYTHONPYCACHEPREFIX/m);
  assert.match(dockerfile, /PYTHONDONTWRITEBYTECODE=1/);
  assert.match(dockerfile, /^RUN python -m compileall -q -f --invalidation-mode unchecked-hash \/app$/m);
  // The worker sources must land in the interpreter's search path. A COPY to
  // any other destination ships every module and still dies at startup with
  // the PR102 `ModuleNotFoundError`, so the destination is pinned here as well
  // as being resolved by scripts/docker_import_closure.py.
  assert.match(dockerfile, /^WORKDIR \/app$/m);
  assert.match(dockerfile, /^COPY agent\.py .*\.\/$/m);
  assert.match(dockerfile, /^COPY worker_main\.py \.\/$/m);
  // The EFFECTIVE final WORKDIR — a later `WORKDIR` in the runtime stage would
  // leave the modules in /app and start the interpreter elsewhere, which is
  // why "a WORKDIR /app line exists" is not the property worth asserting.
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const workdirs = [...runtimeStage.matchAll(/^WORKDIR +(\S+)$/gm)].map((m) => m[1]);
  assert.deepEqual(workdirs, ["/app"], `final stage WORKDIRs: ${workdirs.join(", ")}`);
});
check("Dockerfile production command is start (not dev)", async () => {
  const dockerfile = await read("app/voice-livekit/Dockerfile");
  assert.match(dockerfile, /python", "worker_main\.py", "start"/);
  assert.doesNotMatch(dockerfile, /python", "worker_main\.py", "dev"/);
});

// ── .dockerignore ─────────────────────────────────────────────────────────
await checkAsync(".dockerignore exclusions", async () => {
  const dockerignore = await read("app/voice-livekit/.dockerignore");
  for (const pattern of [".env", ".git", ".venv", "venv", "tests", "__pycache__", "Dockerfile", "docker-compose.yml", ".env.example"]) {
    assert.ok(dockerignore.includes(pattern), `.dockerignore missing ${pattern}`);
  }
  assert.match(dockerignore, /\.env\.\*/);
});

// ── docker-compose.yml ────────────────────────────────────────────────────
await checkAsync("docker-compose.yml contract", async () => {
  const compose = await read("app/voice-livekit/docker-compose.yml");
  assert.match(compose, /user: "1000:1000"/);
  assert.doesNotMatch(compose, /HEALTHCHECK|healthcheck/i);
  assert.match(compose, /\$\{LIVEKIT_URL:-\}/);
  assert.match(compose, /\$\{LIVEKIT_API_SECRET:-\}/);
  assert.doesNotMatch(compose, /sk-(ant|live|proj)-/);
  assert.doesNotMatch(compose, /[A-F0-9]{32,}/);
});

// ── no .env baked ─────────────────────────────────────────────────────────
await checkAsync("no .env file in build context (only .env.example)", async () => {
  assert.equal(await exists("app/voice-livekit/.env"), false, ".env must not exist");
  assert.equal(await exists("app/voice-livekit/.env.example"), true);
});

// ── validators: baseline pass + seeded negative controls ─────────────────
const VALIDATOR = path.join(root, "scripts/validate-no-secrets-baked.sh");
const CONTAINER_VALIDATOR = path.join(root, "scripts/validate-container.sh");

await checkAsync("validate-no-secrets-baked baseline passes on build context", async () => {
  const result = spawnSync("bash", [VALIDATOR, "app/voice-livekit"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

async function withFixture(files, fn) {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "hello-hosting-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const destination = path.join(fixture, rel);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, content);
    }
    return await fn(fixture);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

await checkAsync("validate-no-secrets-baked rejects synthetic sentinel (non-vacuity)", async () => {
  await withFixture({ "bad/sentinel.txt": "SYNTHETIC_FORBIDDEN_SECRET_VALUE\n" }, async (fixture) => {
    const result = spawnSync("bash", [VALIDATOR, path.join(fixture, "bad")], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `sentinel fixture must fail (got ${result.status})`);
    assert.match(result.stderr, /synthetic sentinel/i);
  });
});

await checkAsync("validate-no-secrets-baked rejects baked .env", async () => {
  await withFixture({ "bad/.env": "LIVEKIT_API_SECRET=replace_me\n" }, async (fixture) => {
    const result = spawnSync("bash", [VALIDATOR, path.join(fixture, "bad")], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `.env fixture must fail (got ${result.status})`);
  });
});

await checkAsync("validate-no-secrets-baked rejects secret-looking values", async () => {
  await withFixture({ "bad/env.txt": "SUPABASE_SERVICE_ROLE_KEY=xyz\n"
 }, async (fixture) => {
    const result = spawnSync("bash", [VALIDATOR, path.join(fixture, "bad")], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `secret-value fixture must fail (got ${result.status})`);
  });
});

await checkAsync("validate-no-secrets-baked allows documented placeholders", async () => {
  await withFixture({ "ok/env.txt": "SUPABASE_SERVICE_ROLE_KEY=replace_me\nLIVEKIT_API_KEY=replace_me\n" }, async (fixture) => {
    const result = spawnSync("bash", [VALIDATOR, path.join(fixture, "ok")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

await checkAsync("validate-container baseline passes (static subset)", async () => {
  const result = spawnSync("bash", [CONTAINER_VALIDATOR], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

await checkAsync("validate-container rejects a HEALTHCHECK-bearing Dockerfile", async () => {
  await withFixture({
    "requirements.txt": "livekit-agents==1.6.4\n",
    "Dockerfile": "FROM python:3.12-slim AS builder\nRUN true\nFROM python:3.12-slim AS runtime\nWORKDIR /app\nUSER 1000:1000\nCOPY agent.py ./\nHEALTHCHECK CMD echo ok\nENTRYPOINT [\"python\",\"agent.py\",\"start\"]\n",
    "agent.py": "X = 1\n",
    ".dockerignore": ".env\n.git\n",
    "docker-compose.yml": "services:\n  x:\n    user: \"1000:1000\"\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `HEALTHCHECK fixture must fail (got ${result.status})`);
  });
});

await checkAsync("validate-container rejects a dev-mode entrypoint", async () => {
  await withFixture({
    "requirements.txt": "livekit-agents==1.6.4\n",
    "Dockerfile": "FROM python:3.12-slim AS builder\nRUN true\nFROM python:3.12-slim AS runtime\nWORKDIR /app\nUSER 1000:1000\nCOPY agent.py ./\nENTRYPOINT [\"python\",\"agent.py\",\"dev\"]\n",
    "agent.py": "X = 1\n",
    ".dockerignore": ".env\n.git\n",
    "docker-compose.yml": "services:\n  x:\n    user: \"1000:1000\"\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `dev-entrypoint fixture must fail (got ${result.status})`);
  });
});

await checkAsync("validate-container rejects non-== pins", async () => {
  await withFixture({
    "requirements.txt": "livekit-agents>=1.6.4\n",
    "Dockerfile": "FROM python:3.12-slim AS builder\nRUN true\nFROM python:3.12-slim AS runtime\nWORKDIR /app\nUSER 1000:1000\nCOPY agent.py ./\nENTRYPOINT [\"python\",\"agent.py\",\"start\"]\n",
    "agent.py": "X = 1\n",
    ".dockerignore": ".env\n.git\n",
    "docker-compose.yml": "services:\n  x:\n    user: \"1000:1000\"\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `non-pinned fixture must fail (got ${result.status})`);
  });
});

// ── validate-container --docker: does a job process start? ────────────────
// No Docker here: a stand-in on PATH answers like a healthy image and shows
// one log per started container, so only the script's own judgement is tested.
const STAND_IN_DOCKER = `#!/usr/bin/env bash
dir="$(dirname "$0")"
echo "$*" >>"$dir/calls"
case "$1 $* " in
  "run "*" -d "*)
    case "$*" in
      *":/app/worker_main.py:ro"*) lane=control ;;
      *" --entrypoint python "*" phone_inbound_worker.py start") lane=inbound ;;
      *PHONE_AGENT_NAME*) lane=phone ;;
      *) lane=browser ;;
    esac
    echo "$lane" >"$dir/running" ;;
  "run "*" -u "*) echo 1000 ;;
  "run "*PYTHONPYCACHEPREFIX*) exit 1 ;;
  "inspect "*) echo "$(cat "$dir/$(cat "$dir/running").state" 2>/dev/null || echo running) (exit code 3)" ;;
  "logs "*) cat "$dir/$(cat "$dir/running").log" ;;
  "rm "*) rm -f "$dir/running" ;;
esac
`;
const sdkLine = (message, extra = "") =>
  `{"message": "${message}", "level": "INFO", "name": "livekit.agents", "pid": 41${extra}}\n`;
const JOB_READY = sdkLine("process initialized", ', "elapsed_time": 0.6');
const NOT_READY =
  sdkLine("process initialized", ', "inference": true, "elapsed_time": 0.6') +
  sdkLine("timed out waiting for idle processes to initialize") +
  sdkLine("registered worker");
const PARKED = JOB_READY + "phone_inbound inbound_loaded s=5.1\nphone_inbound inbound_parked sockets=0\n";
const IMPORT_HALTED =
  "ModuleNotFoundError: import of agent halted; None in sys.modules\n" + NOT_READY;

async function checkStarts(files, fn) {
  const healthy = { "browser.log": JOB_READY, "phone.log": JOB_READY, "inbound.log": PARKED, "control.log": IMPORT_HALTED };
  await withFixture({ docker: STAND_IN_DOCKER, ...healthy, ...files }, async (fixture) => {
    await chmod(path.join(fixture, "docker"), 0o755);
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, "--docker"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture}${path.delimiter}${process.env.PATH}`,
        VOICE_START_LIMIT_SEC: "2",
      },
    });
    const calls = (await readFile(path.join(fixture, "calls"), "utf8")).trim().split("\n");
    const starts = calls.filter((call) => call.startsWith("run -d "));
    assert.equal(starts.length, 4, calls.join("\n"));
    for (const start of starts) assert.match(start, / --network none /);
    assert.match(calls.at(-1), /^rm -f /, "a started container must always be removed");
    await assert.rejects(readFile(path.join(fixture, "running")), "no container may stay");
    fn(result, result.stdout + result.stderr);
  });
}

await checkAsync("validate-container --docker passes when every start command gets a job process ready", async () => {
  await checkStarts({}, (result, output) => {
    assert.equal(result.status, 0, output);
    assert.match(output, /PASS {2}browser lane: the ENTRYPOINT gets a job process ready/);
    assert.match(output, /PASS {2}phone lane: the ENTRYPOINT gets a job process ready/);
    assert.match(output, /PASS {2}inbound server: its start command gets a job process ready and parks/);
    assert.match(output, /PASS {2}control: the start check fails when agent cannot be imported/);
  });
});

await checkAsync("validate-container --docker rejects a worker without a job process, whatever it registers", async () => {
  await checkStarts({ "browser.log": NOT_READY, "phone.log": "still loading\n" }, (result, output) => {
    assert.notEqual(result.status, 0, output);
    assert.match(output, /FAIL {2}browser lane/);
    assert.match(output, / {2}\| .*timed out waiting for idle processes/);
    assert.match(output, /no job process was ready within 2 s/);
    assert.match(output, / {2}\| still loading/);
    assert.match(output, /FAIL {2}phone lane/);
  });
});

await checkAsync("validate-container --docker rejects an inbound server that never parks or starts over", async () => {
  await checkStarts({ "inbound.log": JOB_READY + "phone_inbound inbound_loaded s=5.1\n" }, (result, output) => {
    assert.notEqual(result.status, 0, output);
    assert.match(output, /no job process was ready within 2 s/);
    assert.match(output, /FAIL {2}inbound server/);
  });
  const again = "phone_inbound inbound_reload n=1 code=1 faults=1\n";
  await checkStarts({ "inbound.log": "ModuleNotFoundError: No module named 'phone'\n" + again }, (result, output) => {
    assert.notEqual(result.status, 0, output);
    assert.match(output, /the inbound server's worker ended before it was parked/);
    assert.match(output, / {2}\| ModuleNotFoundError/);
  });
});

await checkAsync("validate-container --docker reports a worker that ends, and a control that proves nothing", async () => {
  await checkStarts({ "phone.log": "boom\n", "phone.state": "exited", "control.log": JOB_READY }, (result, output) => {
    assert.notEqual(result.status, 0, output);
    assert.match(output, /the worker ended by itself: exited \(exit code 3\)/);
    assert.match(output, / {2}\| boom/);
    assert.match(output, /FAIL {2}control: the start check passed although agent cannot be imported/);
  });
  await checkStarts({ "control.log": NOT_READY }, (result, output) => {
    assert.notEqual(result.status, 0, output);
    assert.match(output, /FAIL {2}control: the start check failed, but not because of the import/);
  });
});

// ── import→COPY closure validator (the PR102 defect class) ────────────────
// A valid multi-stage Dockerfile parameterized only by its worker-source COPY
// line, so these fixtures isolate the closure rule from every other contract.
const closureDockerfile = (copyLine, opts = {}) => {
  const {
    workdir = "/app",
    entrypoint = 'ENTRYPOINT ["python","agent.py","start"]',
    // A WORKDIR emitted AFTER the COPY — the shape that lands every module in
    // /app and still starts the interpreter somewhere else.
    workdirAfterCopy = null,
    builderEntrypoint = null,
  } = opts;
  return (
    "FROM python:3.12-slim AS builder\n" +
    "RUN pip install --no-cache-dir -r requirements.txt\n" +
    (builderEntrypoint === null ? "" : builderEntrypoint + "\n") +
    "FROM python:3.12-slim AS runtime\n" +
    (workdir === null ? "" : `WORKDIR ${workdir}\n`) +
    "RUN groupadd --gid 1000 agent\nUSER 1000:1000\n" +
    copyLine + "\n" +
    (workdirAfterCopy === null ? "" : `WORKDIR ${workdirAfterCopy}\n`) +
    (entrypoint === null ? "" : entrypoint + "\n")
  );
};
const closureBaseFiles = {
  "requirements.txt": "livekit-agents==1.6.4\n",
  ".dockerignore": ".env\n.env.*\n.git\ntests\n.venv\n__pycache__\nDockerfile\n",
  "docker-compose.yml": 'services:\n  x:\n    user: "1000:1000"\n',
};

await checkAsync("validate-container passes when COPY covers the import closure (non-vacuity: green side)", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /import closure/);
  });
});

await checkAsync("validate-container rejects PYTHONPYCACHEPREFIX (it hides the image's compiled files)", async () => {
  await withFixture({
    ...closureBaseFiles,
    // The same green fixture as above, plus the one setting.
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./")
      .replace("WORKDIR /app\n", "ENV PYTHONPYCACHEPREFIX=/tmp/pycache\nWORKDIR /app\n"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, "PYTHONPYCACHEPREFIX must be rejected");
    assert.match(result.stderr, /must not set PYTHONPYCACHEPREFIX/);
  });
});

await checkAsync("validate-container rejects a removed first-party COPY (the phone.py regression)", async () => {
  await withFixture({
    ...closureBaseFiles,
    // agent.py imports helper, but the COPY omits helper.py — exactly the
    // shape of `import phone` shipping without phone.py.
    "Dockerfile": closureDockerfile("COPY agent.py ./"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `missing-COPY fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /MISSING_COPY helper\.py/);
  });
});

await checkAsync("validate-container rejects a new local import with no matching COPY", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./"),
    // A second local import (extra) is added but never COPY'd.
    "agent.py": "import helper\nimport extra\n",
    "helper.py": "X = 1\n",
    "extra.py": "Y = 2\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `new-import fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /MISSING_COPY extra\.py/);
  });
});

await checkAsync("validate-container rejects a COPY'd secret/env file", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py .env ./"),
    "agent.py": "X = 1\n",
    ".env": "LIVEKIT_API_SECRET=replace_me\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `env-COPY fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /FORBIDDEN_COPY \.env/);
  });
});

await checkAsync("validate-container catches a secret on a COPY continuation line", async () => {
  // A backslash-continued COPY must not hide a secret from the parser.
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py \\\n     id_rsa ./"),
    "agent.py": "X = 1\n",
    "id_rsa": "-----BEGIN OPENSSH PRIVATE KEY-----\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `continuation-secret fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /FORBIDDEN_COPY id_rsa/);
  });
});

// ── COPY destination must resolve under the runtime WORKDIR (L-1) ─────────
// Every module can be COPY'd and the container still dies with the PR102
// `ModuleNotFoundError` if the destination is outside the interpreter's search
// path. These are the controls for that failure mode.

await checkAsync("validate-container rejects a worker COPY whose destination is not /app", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py /elsewhere/"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `wrong-destination fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_COPY_DEST .*\/elsewhere\//);
  });
});

await checkAsync("validate-container rejects a relative worker COPY with no WORKDIR to resolve it", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", { workdir: null }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `unresolvable-destination fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_COPY_DEST .*WORKDIR unset/);
  });
});

await checkAsync("validate-container accepts an absolute /app worker COPY destination", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py /app/"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

await checkAsync("validate-container accepts a single-source COPY naming the destination file", async () => {
  // `COPY agent.py /app/agent.py` is a valid and common shape: the destination
  // names the FILE, so its parent is what must be /app. Rejecting it would be
  // fail-closed but wrong, and pressure to relax the rule later.
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py /app/agent.py\nCOPY helper.py /app/helper.py"),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
});

// ── The interpreter must START where the modules landed ───────────────────
// Proving the destination is /app is only half the property: a relative
// ENTRYPOINT script is resolved against the container's cwd, i.e. the
// EFFECTIVE FINAL WORKDIR. These are the controls for that half.

await checkAsync("validate-container rejects a final WORKDIR that moves off /app after the COPY", async () => {
  await withFixture({
    ...closureBaseFiles,
    // Every module lands in /app and every other rule stays green; the
    // container still dies with `python: can't open file '/srv/agent.py'`.
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", { workdirAfterCopy: "/srv" }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `moved-WORKDIR fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_WORKDIR .*\/srv\/agent\.py/);
    // ...and it must fail for THAT reason, not incidentally via another rule.
    assert.doesNotMatch(result.stdout, /MISSING_COPY|BAD_COPY_DEST/);
  });
});

await checkAsync("validate-container rejects a WORKDIR subdirectory reached by a ../ destination", async () => {
  // The same hole from the other side: the destination resolves to /app while
  // the interpreter starts in /app/x.
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ../", { workdir: "/app/x" }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `WORKDIR-subdir fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_WORKDIR .*\/app\/x\/agent\.py/);
  });
});

await checkAsync("validate-container rejects an absolute ENTRYPOINT script outside /app", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: 'ENTRYPOINT ["python","/opt/agent.py","start"]',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `absolute-outside-/app fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_WORKDIR .*\/opt\/agent\.py/);
  });
});

await checkAsync("validate-container accepts an absolute /app ENTRYPOINT script (positive control)", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: 'ENTRYPOINT ["python","/app/agent.py","start"]',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /FINAL_WORKDIR \/app/);
  });
});

await checkAsync("validate-container rejects a relative ENTRYPOINT with no WORKDIR to start in", async () => {
  await withFixture({
    ...closureBaseFiles,
    // The modules land in /app by absolute destination, but the start
    // directory is not knowable from the Dockerfile, so this is refused.
    "Dockerfile": closureDockerfile("COPY agent.py helper.py /app/", { workdir: null }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `no-WORKDIR fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /BAD_WORKDIR .*not statically knowable/);
  });
});

await checkAsync("validate-container ignores an ENTRYPOINT from a non-final stage", async () => {
  // FROM resets ENTRYPOINT. An entrypoint declared only in the builder is not
  // what the image runs, so rooting the closure at it would be a fail-open.
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: null,
      builderEntrypoint: 'ENTRYPOINT ["python","agent.py","start"]',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `builder-only-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_MISSING/);
  });
});

await checkAsync("validate-container does not count a first-party COPY made only in the builder stage", async () => {
  // A module copied into the builder never reaches the runtime image; counting
  // it as covered would be the PR102 crash with a green gate.
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile":
      "FROM python:3.12-slim AS builder\n" +
      "RUN pip install --no-cache-dir -r requirements.txt\n" +
      "COPY helper.py ./\n" +
      "FROM python:3.12-slim AS runtime\n" +
      "WORKDIR /app\nRUN groupadd --gid 1000 agent\nUSER 1000:1000\n" +
      "COPY agent.py ./\n" +
      'ENTRYPOINT ["python","agent.py","start"]\n',
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `builder-only-COPY fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /MISSING_COPY helper\.py/);
  });
});

// ── Closure root is derived from the ENTRYPOINT, not hardcoded (L-2) ───────
// A hardcoded `agent` root silently skips (renamed entrypoint) or roots the
// walk at a file that no longer starts the worker (wrong entrypoint). Both
// shapes are pinned here, plus the unparseable-entrypoint failures.

await checkAsync("validate-container follows a renamed entrypoint (closure root is derived)", async () => {
  await withFixture({
    ...closureBaseFiles,
    // No agent.py at all: the worker starts main.py, whose dependency is not
    // COPY'd. A hardcoded `agent` root would skip the rule entirely.
    "Dockerfile": closureDockerfile("COPY main.py ./", {
      entrypoint: 'ENTRYPOINT ["python","main.py","start"]',
    }),
    "main.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `renamed-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_ROOT main/);
    assert.match(result.stdout, /MISSING_COPY helper\.py/);
  });
});

await checkAsync("validate-container roots the closure at the ENTRYPOINT even when agent.py exists", async () => {
  await withFixture({
    ...closureBaseFiles,
    // agent.py is present and fully covered, but it is NOT what runs. The real
    // root, main.py, needs helper.py and does not get it.
    "Dockerfile": closureDockerfile("COPY agent.py main.py ./", {
      entrypoint: 'ENTRYPOINT ["python","main.py","start"]',
    }),
    "agent.py": "X = 1\n",
    "main.py": "import helper\n",
    "helper.py": "Y = 2\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `wrong-root fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_ROOT main/);
    assert.match(result.stdout, /MISSING_COPY helper\.py/);
  });
});

await checkAsync("validate-container rejects a Dockerfile with no ENTRYPOINT to root the closure at", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", { entrypoint: null }) + 'CMD ["python","agent.py","start"]\n',
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `no-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_MISSING/);
  });
});

await checkAsync("validate-container rejects a shell-form ENTRYPOINT", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: "ENTRYPOINT python agent.py start",
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `shell-form fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_NOT_EXEC_FORM/);
  });
});

await checkAsync("validate-container rejects a malformed JSON ENTRYPOINT", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: 'ENTRYPOINT ["python","agent.py",',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `malformed-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_UNPARSEABLE/);
  });
});

await checkAsync("validate-container rejects a script-less and an ambiguous ENTRYPOINT with truthful codes", async () => {
  // `python -m agent` has no .py argument and two .py arguments is ambiguous —
  // both fail closed, and the code must name the actual cause so a CI log
  // reads truthfully.
  for (const [entrypoint, code] of [
    ['ENTRYPOINT ["python","-m","agent"]', /ENTRYPOINT_NO_SCRIPT/],
    ['ENTRYPOINT ["python","agent.py","helper.py"]', /ENTRYPOINT_AMBIGUOUS/],
  ]) {
    await withFixture({
      ...closureBaseFiles,
      "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", { entrypoint }),
      "agent.py": "import helper\n",
      "helper.py": "X = 1\n",
    }, async (fixture) => {
      const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
      assert.notEqual(result.status, 0, `${entrypoint} must fail (got ${result.status})`);
      assert.match(result.stdout, code);
      assert.doesNotMatch(result.stdout, /ENTRYPOINT_NOT_PYTHON/);
    });
  }
});

await checkAsync("validate-container rejects a non-Python ENTRYPOINT", async () => {
  await withFixture({
    ...closureBaseFiles,
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: 'ENTRYPOINT ["/bin/sh","-c","start"]',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `non-python-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_NOT_PYTHON/);
  });
});

await checkAsync("validate-container rejects an ENTRYPOINT script outside the first-party source set", async () => {
  await withFixture({
    ...closureBaseFiles,
    // /opt/vendor/run.py is not in the build context, so no closure can be
    // computed from it — that is a failure, never a silent skip.
    "Dockerfile": closureDockerfile("COPY agent.py helper.py ./", {
      entrypoint: 'ENTRYPOINT ["python","/opt/vendor/run.py","start"]',
    }),
    "agent.py": "import helper\n",
    "helper.py": "X = 1\n",
  }, async (fixture) => {
    const result = spawnSync("bash", [CONTAINER_VALIDATOR, fixture], { encoding: "utf8" });
    assert.notEqual(result.status, 0, `foreign-entrypoint fixture must fail (got ${result.status})`);
    assert.match(result.stdout, /ENTRYPOINT_NOT_FIRST_PARTY/);
  });
});

// ── ADRs ──────────────────────────────────────────────────────────────────
await checkAsync("ADR-0010 present and accepted with required sections", async () => {
  const adr = await read("docs/adr/0010-hosting-topology.md");
  assert.match(adr, /^# ADR-0010: /m);
  assert.match(adr, /^\*\*Status:\*\* Accepted$/m);
  assert.match(adr, /^\*\*Decision owner:\*\* .+$/m);
  assert.match(adr, /^\*\*Plan references:\*\* .+$/m);
  for (const section of ["Context", "Decision", "Consequences", "Evidence", "Supersession"]) {
    assert.ok(adr.includes(`## ${section}\n`), `ADR-0010 missing ${section}`);
  }
});
await checkAsync("ADR-0010 supersedes scoped ADR-0007/FND-05 portions", async () => {
  const adr = await read("docs/adr/0010-hosting-topology.md");
  assert.match(adr, /ADR-0007/);
  assert.match(adr, /FND-05/);
  assert.match(adr, /not\s+production acceptance/i);
});
await checkAsync("ADR-0007 supersession updated narrowly", async () => {
  const adr7 = await read("docs/adr/0007-production-deployment-and-region.md");
  const supersession = adr7.split("## Supersession")[1] ?? "";
  assert.match(supersession, /0010-hosting-topology\.md/);
  assert.match(supersession, /superseded/i);
  // Only the Supersession section may mention ADR-0010 in ADR-0007.
  assert.equal((adr7.match(/0010-hosting-topology/g) ?? []).length, 1);
});
await checkAsync("ADR index includes ADR-0010", async () => {
  const index = await read("docs/adr/README.md");
  assert.match(index, /\(0010-hosting-topology\.md\)/);
});
await checkAsync("check-adrs.mjs passes", async () => {
  const result = spawnSync(process.execPath, ["scripts/check-adrs.mjs"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

// ── Runbooks ──────────────────────────────────────────────────────────────
const runbooks = [
  "docs/runbooks/hosting-livekit-cloud.md",
  "docs/runbooks/hosting-infisical.md",
  "docs/runbooks/hosting-vps-fallback.md",
  "docs/runbooks/hosting-e2-gateway.md",
];
await checkAsync("runbooks present, OWNER_VERIFY-marked, no production claims", async () => {
  for (const runbook of runbooks) {
    const content = await read(runbook);
    assert.ok(content.includes("OWNER_VERIFY") || content.includes("PENDING owner"),
      `${runbook} missing OWNER_VERIFY/PENDING owner marker`);
    assert.ok(content.includes("PENDING"), `${runbook} missing PENDING marker`);
    for (const forbidden of [/production-ready/i, /\bis deployed\b/i, /\blive in production\b/i, /\bdeployed and verified\b/i]) {
      assert.doesNotMatch(content, forbidden, `${runbook} contains a production claim`);
    }
    assert.doesNotMatch(content, /sk-(ant|live|proj)-/);
    assert.doesNotMatch(content, /-----BEGIN [A-Z ]*PRIVATE KEY-----/);
  }
});
await checkAsync("runbooks do not contain real credential shapes", async () => {
  for (const runbook of runbooks) {
    const content = await read(runbook);
    assert.doesNotMatch(content, /\b[A-Za-z0-9_-]{40,}\b/, `${runbook} contains a long token-shaped string`);
    assert.doesNotMatch(content, /LIVEKIT_API_SECRET=[^ \t\n]+/);
  }
});

// ── current-state invariants ──────────────────────────────────────────────
await checkAsync("current-state invariants unchanged", async () => {
  const state = JSON.parse(await read("config/current-state.json"));
  assert.equal(state.status.production, "pre-production");
  assert.equal(state.status.dataStage, "synthetic-only");
  assert.equal(state.status.scope, "browser-only");
  assert.equal(state.gates.launchGatesComplete, 0);
  assert.equal(state.gates.launchGatesTotal, 17);
  assert.equal(state.phases.acceptedPhasesComplete, 0);
  assert.equal(state.phases.acceptedPhasesTotal, 14);
  // Re-dated together with config/current-state.json when its 90-day freshness gate
  // (check-current-state.mjs) expired on 2026-10-28; the status values above are unchanged.
  assert.equal(state.evidenceDate, "2026-10-28");
});
await checkAsync("check-current-state.mjs passes", async () => {
  const result = spawnSync(process.execPath, ["scripts/check-current-state.mjs"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

// ── git diff --check ──────────────────────────────────────────────────────
await checkAsync("git diff --check clean", async () => {
  const result = spawnSync("git", ["diff", "--check"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

// ── summary ───────────────────────────────────────────────────────────────
if (failed > 0) {
  console.error(`\nvalidate-hosting-foundation: FAILED (${failed} failed, ${passed} passed)`);
  for (const message of failures) console.error(`- ${message}`);
  process.exit(1);
}
console.log(`\nvalidate-hosting-foundation: PASS (${passed} checks)`);
