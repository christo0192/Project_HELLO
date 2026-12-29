#!/usr/bin/env node
// Deterministic contract tests for .github/workflows/deploy-fly.yml.
//
// This workflow is production security code (it holds deploy tokens and pushes
// to Fly). These tests lock its security-relevant contract so a future edit
// cannot silently weaken it. Dependency-free: text + per-job assertions only.

import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wfPath = path.join(root, ".github/workflows/deploy-fly.yml");
const wf = readFileSync(wfPath, "utf8");

const failures = [];
const ok = (cond, msg) => { if (!cond) failures.push(msg); };

// ── Split into top-level job blocks (2-space indented keys under jobs:) ──
function jobBlock(name) {
  const lines = wf.split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i]) || /^[A-Za-z]/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join("\n");
}
const detect = jobBlock("detect");
const migration = jobBlock("migrate-production");
const api = jobBlock("deploy-api");
const voice = jobBlock("deploy-browser-voice");
const phone = jobBlock("deploy-phone-voice");
ok(
  detect && migration && api && voice && phone,
  "expected detect, migrate-production, deploy-api, deploy-browser-voice, deploy-phone-voice jobs to exist",
);

// 1. main-success gating + failed-Quality → no deploy
ok(/workflow_run\.conclusion == 'success'/.test(detect), "gate must require Quality conclusion == success (failed/cancelled must not deploy)");
ok(/workflow_run\.event == 'push'/.test(detect), "gate must require the Quality run's event == push");
ok(/workflow_run\.head_branch == 'main'/.test(detect), "gate must require head_branch == main");

// 2. Trigger is the Quality workflow completing
ok(/workflow_run:/.test(wf) && /workflows:\s*\["Quality"\]/.test(wf), "must trigger on workflow_run of \"Quality\"");
ok(/types:\s*\[completed\]/.test(wf), "workflow_run must listen to completed");

// 3. Path selection
// The paths live in scripts/deploy-scope.mjs, which has its own self-test. Section 9 runs the real step.
ok(/^ {10}node \.deploy-tools\/scripts\/deploy-scope\.mjs$/m.test(detect), "detect must take the push-path decision from scripts/deploy-scope.mjs");
ok(!/deploy-scope\.mjs.*(?:\|\||;|\|)/.test(detect) && !/continue-on-error/.test(detect), "a decision that failed must stop the deploy, not be passed over");
{
  const steps = detect.split(/\n(?=      - )/);
  const tools = steps.find((s) => /sparse-checkout: scripts\/deploy-scope\.mjs\n/.test(s)) ?? "";
  ok(/ref: \$\{\{ github\.workflow_sha \}\}\n\s+path: \.deploy-tools\n/.test(tools) && /persist-credentials: false/.test(tools),
    "detect must take the decision script from the commit of the workflow file: the commit to deploy may be older than the script");
  const target = steps.find((s) => /ref: \$\{\{ steps\.sha\.outputs\.sha \}\}/.test(s)) ?? "";
  ok(/fetch-depth: 0/.test(target), "detect needs the whole history: the last deployed commit can be far back");
}
ok(/^ {10}TARGET_SHA: \$\{\{ steps\.sha\.outputs\.sha \}\}\r?\n {10}GH_TOKEN: \$\{\{ github\.token \}\}\r?$/m.test(detect), "the decision must be about the commit this run deploys, and must be able to ask GitHub");
ok(/^run-name: Deploy \(Fly\) \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}$/m.test(wf.replace(/\r/g, "")),
  "the run title must carry the deployed commit: later runs read it to know what is live");
ok(/^ {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}outputs:/m.test(detect.replace(/\r/g, "")), "detect may read the earlier runs, and nothing more");
ok((wf.match(/^ {4}permissions:/gm) || []).length === 1, "no other job may change its permissions");
ok((wf.match(/github\.token|GITHUB_TOKEN/g) || []).length === 1, "only the decision step may use the workflow's own token");
ok(/if:\s*needs\.detect\.outputs\.api == 'true'/.test(api), "deploy-api must gate on detect.outputs.api == true");
ok(/if:\s*needs\.detect\.outputs\.voice == 'true'/.test(voice), "deploy-browser-voice must gate on detect.outputs.voice == true");
ok(/if:\s*needs\.detect\.outputs\.phone == 'true'/.test(phone), "deploy-phone-voice must gate on detect.outputs.phone == true");
ok(/database=true/.test(detect), "application/manual deploys must request migration convergence");
// PR-SFU-1: the disposable/self-hosted SFU is intentionally manual-only. An
// infra/livekit-r1-only change must select no existing app, no migration, and
// no implicit fourth app/token. The executable detector has no matching path;
// keep that absence explicit so a broad '^infra/' condition cannot grow later.
ok(!/infra\/livekit-r1/.test(detect), "automatic deploy detection must not mention infra/livekit-r1; SFU deploys are manual-only");
ok(!/project-hello-r1-rtc/.test(wf), "automatic deploy workflow must not add an R1 SFU app or token");

// 3b. Shared voice source deploys BOTH voice apps (browser + phone), and the
// detect job declares both outputs.
ok(/api:\s*\$\{\{\s*steps\.decide\.outputs\.api\s*\}\}/.test(detect), "detect must output api");
ok(/voice:\s*\$\{\{\s*steps\.decide\.outputs\.voice\s*\}\}/.test(detect), "detect must output voice");
ok(/phone:\s*\$\{\{\s*steps\.decide\.outputs\.phone\s*\}\}/.test(detect), "detect must output phone");
// That a voice-livekit change selects BOTH voice apps in the push path is run for real in section 9.

// 4. Database-before-application ordering and secret isolation
ok(/needs:\s*\[detect, migrate-production\]/.test(api), "deploy-api must require successful production migrations");
ok(/needs:\s*\[detect, migrate-production\]/.test(voice), "deploy-browser-voice must require successful production migrations");
ok(/needs:\s*\[detect, migrate-production\]/.test(phone), "deploy-phone-voice must require successful production migrations");
ok(/if:\s*needs\.detect\.outputs\.database == 'true'/.test(migration), "migration job must gate on detect.outputs.database");
ok(/secrets\.SUPABASE_DB_URL\b/.test(migration), "migration job must use SUPABASE_DB_URL");
ok(/test -n "\$SUPABASE_DB_URL"/.test(migration), "migration job must fail closed when DB URL is absent");
ok(/"\$RUNNER_TEMP\/supabase-cli\/2\.110\.0\/supabase" db push/.test(migration) && /--include-all/.test(migration), "migration job must run the checked Supabase CLI for db push");
{
  // The command line that gets the database password is fetched and checked in a step that has no credential.
  const steps = migration.split(/\n(?=      - )/);
  const fetch = steps.findIndex((s) => /bash \.deploy-tools\/scripts\/fetch-supabase-cli\.sh/.test(s));
  const firstSecret = steps.findIndex((s) => /secrets\./.test(s));
  ok(fetch > 0 && fetch < firstSecret && !/secrets\.|SUPABASE_DB_URL/.test(steps[fetch]), "the CLI must be fetched before, and apart from, any step that holds a credential");
  // The deploy of an older commit runs this workflow file: the script must come from the file's own commit.
  ok(/ref: \$\{\{ github\.workflow_sha \}\}\n\s+path: \.deploy-tools\n/.test(steps[fetch - 1] ?? "") && !/bash scripts\/fetch-supabase-cli/.test(migration),
    "the fetch script must come from the commit of the workflow file");
  // Without this line the drift check falls back to npx while it holds the database password.
  const drift = steps.find((s) => /verify-prod-function-drift\.sh/.test(s) && /secrets\.SUPABASE_DB_URL/.test(s)) ?? "";
  ok(/SUPABASE_CLI_BIN: \$\{\{ runner\.temp \}\}\/supabase-cli\/2\.118\.0\/supabase\n/.test(drift), "the drift check must run the checked Supabase CLI");
  // supabase-check rehearses the same versions.
  const versions = (text) => [...text.matchAll(/fetch-supabase-cli\.sh (\d+\.\d+\.\d+) /g)].map((m) => m[1]).sort().join();
  ok(versions(steps[fetch]) !== "" && versions(steps[fetch]) === versions(readFileSync(new URL("./supabase-test.sh", import.meta.url), "utf8")),
    "the rehearsal in supabase-test.sh must fetch the versions the deploy fetches");
  ok(!/\bnpx\b|\bnpm\b|\bcurl\b/.test(migration.replace(/^\s*#.*$/gm, "")), "no step of the migration job may download code by itself");
  const script = readFileSync(new URL("./fetch-supabase-cli.sh", import.meta.url), "utf8");
  for (const [, version] of migration.matchAll(/supabase-cli\/(\d+\.\d+\.\d+)\/supabase/g)) {
    ok(new RegExp(`fetch-supabase-cli\\.sh ${version.replace(/\./g, "\\.")} `).test(steps[fetch]) && new RegExp(`${version.replace(/\./g, "\\.")}\\) sha256=[0-9a-f]{64} ;;`).test(script),
      `Supabase CLI ${version} must be fetched and have a recorded checksum`);
  }
  ok(script.indexOf("sha256sum --check") > 0 && script.indexOf("sha256sum --check") < script.indexOf("tar -xzf"), "the archive must be checked before it is unpacked");
}
ok(!/SUPABASE_DB_URL/.test(api) && !/SUPABASE_DB_URL/.test(voice) && !/SUPABASE_DB_URL/.test(phone), "application jobs must not receive the database credential");
ok(/group:\s*supabase-production-migrations/.test(migration) && /cancel-in-progress:\s*false/.test(migration), "migrations must be globally serialized and never cancelled in flight");

// 5. Per-app secret separation across THREE tokens (the core hardening ask).
//    Each app job may use ONLY its own token and no other.
ok(/secrets\.FLY_API_TOKEN_API\b/.test(api), "deploy-api must use FLY_API_TOKEN_API");
ok(!/FLY_API_TOKEN_VOICE/.test(api) && !/FLY_API_TOKEN_PHONE_VOICE/.test(api), "deploy-api must NOT reference any voice token");
ok(/secrets\.FLY_API_TOKEN_VOICE\b/.test(voice), "deploy-browser-voice must use FLY_API_TOKEN_VOICE");
ok(!/FLY_API_TOKEN_API/.test(voice) && !/FLY_API_TOKEN_PHONE_VOICE/.test(voice), "deploy-browser-voice must NOT reference the api or phone token");
ok(/secrets\.FLY_API_TOKEN_PHONE_VOICE\b/.test(phone), "deploy-phone-voice must use FLY_API_TOKEN_PHONE_VOICE");
ok(!/FLY_API_TOKEN_API/.test(phone) && !/FLY_API_TOKEN_VOICE\b/.test(phone), "deploy-phone-voice must NOT reference the api or the BROWSER voice token");
// The phone token name contains the browser token name as a prefix-free suffix;
// assert the browser job never grabs the phone token by loose matching.
ok(!/secrets\.FLY_API_TOKEN\b(?!_)/.test(wf), "the single cross-app secrets.FLY_API_TOKEN must not be used anywhere");

// 6. Concurrency: top-level + per-app groups, never cancel in-flight
ok(/^concurrency:/m.test(wf), "must declare top-level concurrency");
ok(/group:\s*fly-deploy-api/.test(api) && /cancel-in-progress:\s*false/.test(api), "deploy-api needs its own concurrency group with cancel-in-progress: false");
ok(/group:\s*fly-deploy-browser-voice/.test(voice) && /cancel-in-progress:\s*false/.test(voice), "deploy-browser-voice needs its own concurrency group with cancel-in-progress: false");
ok(/group:\s*fly-deploy-phone-voice/.test(phone) && /cancel-in-progress:\s*false/.test(phone), "deploy-phone-voice needs its own concurrency group with cancel-in-progress: false");

// 7. Immutable action pins — every `uses:` must be a full 40-hex commit SHA
const uses = [...wf.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
ok(uses.length >= 3, "expected pinned action references");
for (const u of uses) {
  ok(/@[0-9a-f]{40}$/.test(u), `action not pinned to a 40-hex SHA: ${u}`);
  ok(!/@master\b/.test(u) && !/@v?\d+(\.\d+)*$/.test(u), `action uses a floating ref, must be a SHA: ${u}`);
}
ok(/superfly\/flyctl-actions\/setup-flyctl@[0-9a-f]{40}/.test(wf), "setup-flyctl must be SHA-pinned");

// 8. Health / current-registration verification, PER APP and policy-aware.
ok(/\/api\/health/.test(api) && /"200"/.test(api), "deploy-api must verify /api/health returns 200");
// Browser voice: ALWAYS_ON — watermark + CURRENT registration on the correct app.
// These assertions pin the LIVE check, not prose: each string below appears only
// in the executable verification, so deleting the guard fails the test.
ok(/date -u \+/.test(voice) && /echo "watermark=/.test(voice), "deploy-browser-voice must capture a pre-release watermark");
ok(/flyctl logs -a project-hello-voice[\s\S]*?grep 'registered worker'/.test(voice), "deploy-browser-voice must grep a CURRENT 'registered worker' line from project-hello-voice logs");
// The anti-stale-log core: the extracted timestamp MUST be compared >= the
// pre-release watermark. Deleting this comparison (accepting any line) must fail.
ok(/sort \| tail -1\)" = "\$ts"/.test(voice), "deploy-browser-voice must compare the log timestamp against the watermark (no stale-log acceptance)");
ok(/printf '%s\\n%s\\n' "\$WATERMARK" "\$ts"/.test(voice), "deploy-browser-voice watermark comparison must use the captured WATERMARK");
// Fail-closed: an absent current registration must exit non-zero (a true
// worker-down incident is surfaced, never swallowed).
ok(/::error::no current 'registered worker'[\s\S]*?exit 1/.test(voice), "deploy-browser-voice must FAIL CLOSED (exit 1) when no current registration is found");
ok(!/project-hello-phone-voice/.test(voice) && !/fly\.phone\.toml/.test(voice), "deploy-browser-voice must not touch the phone app or its config");
ok(/ALWAYS_ON/.test(voice), "deploy-browser-voice must document its ALWAYS_ON run policy");
// An EMPTY watermark would degrade the >= comparison into accepting ANY
// historical line; both lanes must refuse to verify on one.
ok(/empty pre-release watermark[\s\S]*?exit 1/.test(voice), "deploy-browser-voice must FAIL CLOSED on an empty watermark (else the anti-stale comparison is vacuous)");
// The failure path must surface one UNSUPPRESSED flyctl logs attempt, so a
// logs-transport/credential failure is distinguishable from an unregistered
// worker (the M-1 misattribution class).
ok(/flyctl logs -a project-hello-voice --no-tail \|\| true/.test(voice), "deploy-browser-voice failure path must run one unsuppressed flyctl logs attempt before the fail-closed error");
// Phone voice: ALWAYS_ON since the §6 canary flip
// (docs/runbooks/phone-worker-deployment.md §6) — the SAME watermark +
// CURRENT-registration contract as the browser job, against the phone app.
ok(/fly\.phone\.toml/.test(phone), "deploy-phone-voice must deploy with fly.phone.toml");
ok(/date -u \+/.test(phone) && /echo "watermark=/.test(phone), "deploy-phone-voice must capture a pre-release watermark");
ok(/flyctl logs -a project-hello-phone-voice[\s\S]*?grep 'registered worker'/.test(phone), "deploy-phone-voice must grep a CURRENT 'registered worker' line from project-hello-phone-voice logs");
// The anti-stale-log core: the extracted timestamp MUST be compared >= the
// pre-release watermark. Deleting this comparison (accepting any line) must fail.
ok(/sort \| tail -1\)" = "\$ts"/.test(phone), "deploy-phone-voice must compare the log timestamp against the watermark (no stale-log acceptance)");
ok(/printf '%s\\n%s\\n' "\$WATERMARK" "\$ts"/.test(phone), "deploy-phone-voice watermark comparison must use the captured WATERMARK");
// Fail-closed: an absent current registration must exit non-zero — a
// dispatchable phone lane with no registered worker is dispatch-into-silence.
ok(/::error::no current 'registered worker'[\s\S]*?exit 1/.test(phone), "deploy-phone-voice must FAIL CLOSED (exit 1) when no current registration is found");
ok(/status -a project-hello-phone-voice/.test(phone), "deploy-phone-voice must verify status on project-hello-phone-voice");
ok(/empty pre-release watermark[\s\S]*?exit 1/.test(phone), "deploy-phone-voice must FAIL CLOSED on an empty watermark (else the anti-stale comparison is vacuous)");
ok(/flyctl logs -a project-hello-phone-voice --no-tail \|\| true/.test(phone), "deploy-phone-voice failure path must run one unsuppressed flyctl logs attempt before the fail-closed error");
// The §6 flip REMOVED the stopped-era scale-to-zero. Guard that REMOVAL
// two-sided: the scale lines coming back would re-zero a live canary window on
// every unrelated shared-source merge (runbook §6a names that failure mode),
// so their absence is part of the reviewed posture, not an accident.
{
  const phoneCode = phone
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  ok(/flyctl deploy --remote-only --config fly\.phone\.toml/.test(phoneCode),
    "comment-stripping must leave the executable deploy line intact (else the ban below is vacuous)");
  ok(!/flyctl\s+(scale|machine)\b/.test(phoneCode),
    "deploy-phone-voice must contain NO flyctl scale/machine command — the §6 flip made it ALWAYS_ON, and any re-zeroing (scale count 0 under either flag spelling, machine stop/destroy) silently kills a live canary window (runbook §6a); reverting to STOPPED is a reviewed posture change, not a line edit");
}
ok(/ALWAYS_ON/.test(phone), "deploy-phone-voice must document its ALWAYS_ON run policy");
ok(!/project-hello-voice\b/.test(phone.replace(/project-hello-phone-voice/g, "")), "deploy-phone-voice must not target the browser app");


// ── 8b. BEHAVIOUR: run the phone verify step's real shell against a stub ──
// Text assertions prove the guards are written; only executing the shell
// proves they fire. The step's script is extracted verbatim and run with stub
// `flyctl` and `sleep` binaries on a REPLACED PATH (hermetic — asserted, not
// assumed; no token is provided, so nothing can reach Fly).
function stepScript(jobText, nameFragment) {
  const lines = jobText.split("\n");
  const at = lines.findIndex((l) => l.includes("- name:") && l.includes(nameFragment));
  if (at === -1) return null;
  const runAt = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
  if (runAt === -1) return null;
  const indent = lines[runAt + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "") { body.push(""); continue; }
    if (l.match(/^\s*/)[0].length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join("\n");
}
{
  const script = stepScript(phone, "Verify CURRENT worker registration");
  ok(script !== null && /registered worker/.test(script || ""),
    "must be able to extract the phone verify step's shell script for behavioural testing");
  if (script) {
    const stubDirFor = (logsMode) => {
      const dir = mkdtempSync(path.join(tmpdir(), "fly-stub-"));
      const bin = path.join(dir, "flyctl");
      writeFileSync(bin, [
        "#!/usr/bin/env bash",
        'if [ "$1" = "logs" ]; then',
        `  case "${logsMode}" in`,
        "    registered) echo '2099-01-01T00:00:00 registered worker id=stub' ;;",
        "    silent) : ;;",
        "  esac",
        "  exit 0",
        "fi",
        'echo "STUB flyctl $*"',
        "exit 0",
      ].join("\n"));
      chmodSync(bin, 0o755);
      // No-op sleep so the 24-attempt failure loop completes instantly.
      const slp = path.join(dir, "sleep");
      writeFileSync(slp, "#!/usr/bin/env bash\nexit 0\n");
      chmodSync(slp, 0o755);
      return dir;
    };
    const runWithStub = (logsMode, watermark) => {
      const dir = stubDirFor(logsMode);
      const env = { ...process.env, PATH: `${dir}:/usr/bin:/bin`, WATERMARK: watermark };
      const which = spawnSync("bash", ["-c", "command -v flyctl"], { encoding: "utf8", env });
      const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env });
      const resolved = (which.stdout || "").trim();
      rmSync(dir, { recursive: true, force: true });
      return { code: r.status, out: (r.stdout || "") + (r.stderr || ""), resolved, stubBin: path.join(dir, "flyctl") };
    };

    // (a) Current registration at/after the watermark → verify passes.
    const okRun = runWithStub("registered", "2020-01-01T00:00:00");
    ok(okRun.code === 0, `current registration: verify must pass, got ${okRun.code}:\n${okRun.out}`);
    ok(/re-registered at 2099-01-01T00:00:00/.test(okRun.out),
      "current registration: the accepted timestamp must be the one from the log line");

    // (b) No registration ever → FAILS CLOSED with the named error.
    const silent = runWithStub("silent", "2020-01-01T00:00:00");
    ok(silent.code !== 0, `no registration: verify must FAIL CLOSED, got exit ${silent.code}:\n${silent.out}`);
    ok(/::error::no current 'registered worker'/.test(silent.out),
      "no registration: must raise the named workflow error");

    // (c) EMPTY watermark → refuse BEFORE consulting logs; a stale line must
    //     not be given the chance to satisfy a vacuous comparison.
    const empty = runWithStub("registered", "");
    ok(empty.code !== 0, `empty watermark: verify must FAIL CLOSED, got exit ${empty.code}:\n${empty.out}`);
    ok(/empty pre-release watermark/.test(empty.out),
      "empty watermark: must name the refusal (not report an unregistered worker)");
    ok(!/re-registered/.test(empty.out),
      "empty watermark: must never accept a registration line");

    // (d) A registration line OLDER than the watermark is STALE evidence and
    //     must be rejected — this is the entire point of the watermark.
    const stale = runWithStub("registered", "2100-01-01T00:00:00");
    ok(stale.code !== 0, `stale registration: verify must FAIL CLOSED, got exit ${stale.code}:\n${stale.out}`);
    ok(!/re-registered/.test(stale.out),
      "stale registration: a pre-watermark line must never be accepted");

    // Hermetic: flyctl must resolve to the throwaway stub in every mode.
    for (const [label, r] of [["registered", okRun], ["silent", silent], ["empty-watermark", empty], ["stale", stale]]) {
      ok(r.resolved === r.stubBin,
        `${label}: flyctl must resolve to the test stub (${r.stubBin}), got ${JSON.stringify(r.resolved)} — this harness runs the real workflow shell and must never reach Fly`);
    }
    ok(!/\$\{\{\s*secrets\./.test(script),
      "the extracted verify step must not interpolate a `secrets.` expression into the shell");
  }
}

// 9. Least privilege
const perm = (wf.match(/permissions:\n((?:\s+\S.*\n)+)/) || [, ""])[1];
ok(/contents:\s*read/.test(perm), "permissions must grant contents: read");
ok(!/\bwrite\b/.test(perm), "permissions must not grant any write scope");

// 10. Manual recovery valve exposes the full service matrix
ok(/workflow_dispatch:/.test(wf), "must expose a workflow_dispatch recovery valve");
ok(/options:\s*\[api, browser-voice, phone-voice, phone-inbound, both, all\]/.test(wf), "manual dispatch must offer api|browser-voice|phone-voice|phone-inbound|both|all");
// 'both' = api + browser-voice (no phone); 'all' = every app including phone.
ok(/both\)\s*api=true; voice=true ;;/.test(detect), "'both' must select api + browser-voice only (never phone)");
ok(/all\)\s*api=true; voice=true; phone=true; phone_inbound=true ;;/.test(detect), "'all' must select api + browser-voice + phone-voice + phone-inbound");
ok(/phone-voice\)\s*phone=true ;;/.test(detect), "'phone-voice' must select only the phone app");

// ── 11. On-demand orchestration deploy reconciliation ────────────────────
// The always-on registration proof must stay EXACTLY as today when orchestration
// is OFF, and switch to start->verify->deploy->stop when ON. These assertions
// prove: (a) the OFF path is still gated + present (byte-identical safety), (b)
// the signal is the config flag read at detect time, (c) an ON branch exists and
// delegates to the shared script, (d) the ON branch does NOT require a
// pre-existing current registration in the workflow YAML.

// (a) OFF path unchanged: the historical always-on deploy+verify steps still
//     exist, and are now GATED to run only when orchestration != 'worker'. The
//     full always-on verification contract (§8 above) already asserts their
//     bodies are intact; here we assert the guard that keeps them the OFF path.
ok(/name: Deploy browser voice worker\n\s*id: deploy\n\s*if: needs\.detect\.outputs\.voice_orchestration != 'worker'/.test(voice),
  "the browser always-on deploy step must be gated to orchestration OFF (voice_orchestration != 'worker')");
ok(/name: Verify CURRENT worker registration[\s\S]*?if: needs\.detect\.outputs\.voice_orchestration != 'worker'/.test(voice),
  "the browser always-on verify step must be gated to orchestration OFF");
ok(/if: needs\.detect\.outputs\.phone_orchestration != 'worker'/.test(phone),
  "the phone always-on steps must be gated to orchestration OFF (phone_orchestration != 'worker')");

// (b) The signal is the config flag, read in detect from the checked-out tree,
//     and emitted per voice app. Absent/"off"/other must resolve to "off".
ok(/voice_orchestration:\s*\$\{\{\s*steps\.decide\.outputs\.voice_orchestration\s*\}\}/.test(detect), "detect must output voice_orchestration");
ok(/phone_orchestration:\s*\$\{\{\s*steps\.decide\.outputs\.phone_orchestration\s*\}\}/.test(detect), "detect must output phone_orchestration");
ok(/WORKER_ORCHESTRATION\[\[:space:\]\]\*=\[\[:space:\]\]\*"worker"/.test(detect),
  "detect must read the orchestration signal from the config's WORKER_ORCHESTRATION = \"worker\" flag");
ok(/orch fly\.toml/.test(detect) && /orch fly\.phone\.toml/.test(detect),
  "detect must evaluate the flag against BOTH voice configs");
ok(/echo "voice_orchestration=off"/.test(detect) && /echo "phone_orchestration=off"/.test(detect),
  "the manual-dispatch branch must also emit the orchestration signal (default off)");

// (c) An ON branch exists for BOTH voice apps, gated to orchestration ON, and
//     delegates to the shared reconciliation script (start->verify->deploy->stop).
ok(/name: Deploy browser voice worker on-demand \(orchestration ON\)\n\s*if: needs\.detect\.outputs\.voice_orchestration == 'worker'/.test(voice),
  "the browser job must have an ON-demand branch gated to orchestration ON");
ok(/name: Deploy phone voice worker on-demand \(orchestration ON\)\n\s*if: needs\.detect\.outputs\.phone_orchestration == 'worker'/.test(phone),
  "the phone job must have an ON-demand branch gated to orchestration ON");
ok(/scripts\/deploy-voice-orchestration\.sh/.test(voice) && /scripts\/deploy-voice-orchestration\.sh/.test(phone),
  "both ON-demand branches must delegate to scripts/deploy-voice-orchestration.sh");
ok(/APP: project-hello-voice\b/.test(voice) && /FLY_CONFIG: fly\.toml\b/.test(voice),
  "the browser ON-demand branch must target project-hello-voice / fly.toml");
ok(/APP: project-hello-phone-voice\b/.test(phone) && /FLY_CONFIG: fly\.phone\.toml\b/.test(phone),
  "the phone ON-demand branch must target project-hello-phone-voice / fly.phone.toml");
// Token isolation must hold in the ON branches too (each app, only its token).
ok(!/FLY_API_TOKEN_API/.test(voice) && !/FLY_API_TOKEN_PHONE_VOICE/.test(voice),
  "the browser ON-demand branch must not reference the api or phone token");
ok(!/FLY_API_TOKEN_API/.test(phone) && !/FLY_API_TOKEN_VOICE\b/.test(phone),
  "the phone ON-demand branch must not reference the api or browser token");

// (d) The ON branch does NOT require a pre-existing current registration in the
//     workflow YAML: the ON branch body carries no in-YAML "no current
//     'registered worker'" fail-closed loop — that logic moved into the script,
//     which starts a machine FIRST. Assert the ON branch is just the delegation.
{
  const onBranch = (voice.match(/name: Deploy browser voice worker on-demand[\s\S]*?bash "\$GITHUB_WORKSPACE\/scripts\/deploy-voice-orchestration\.sh"/) || [""])[0];
  ok(onBranch && !/for i in \$\(seq 1 24\)/.test(onBranch),
    "the ON-demand branch must not inline the always-on 24-attempt registration loop (it starts a machine first, in the script)");
}

// ── 11b. BEHAVIOUR: run the shared reconciliation SCRIPT against stubs ────
// Prove the ON-path mechanism executes start->verify->deploy->stop and that its
// cleanup returns ONLY a machine it started, on success AND on failure. Runs the
// real script with stub flyctl/date/sleep on a replaced PATH; no token reaches
// Fly (the stub never calls out).
{
  const scriptPath = path.join(root, "scripts/deploy-voice-orchestration.sh");
  const scriptSrc = readFileSync(scriptPath, "utf8");
  ok(/machine start/.test(scriptSrc) && /machine stop/.test(scriptSrc) && /flyctl deploy/.test(scriptSrc),
    "the reconciliation script must start a machine, deploy, and stop a machine");
  ok(/trap cleanup EXIT/.test(scriptSrc),
    "the reconciliation script must clean up (stop the started machine) via an EXIT trap");
  ok(/registered worker/.test(scriptSrc) && /WATERMARK/.test(scriptSrc),
    "the reconciliation script must carry the same watermarked current-registration proof");

  const makeStub = ({ logsMode = "registered", deployRc = 0, pool = "one" }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "orch-stub-"));
    // flyctl stub: records each machine start/stop into a call log; emits a
    // registration line for logs in "registered" mode; deploy exits deployRc.
    //
    // The `machine list` stub MODELS REAL flyctl OUTPUT: a box-drawing bordered
    // TABLE for a plain list (where STATE is an interior column and $NF is the
    // SIZE), and JSON for `--json`. This is deliberate — the prior stub emitted
    // a 3-field "m1 app stopped" line where state WAS $NF, so the shipped
    // `awk '$NF=="stopped"'` parse passed here yet returned EMPTY against real
    // flyctl and silently failed every orchestration deploy (RCA 2026-09-06).
    // A stub that does not model the real wire format is worse than no test.
    //   pool: "one"     -> one machine m1 (stopped, or started after a start)
    //         "started" -> one machine m1 ALREADY started (no stopped machine),
    //                      modelling a lane whose only machine is always-on
    //         "none"    -> empty pool (no machine to start -> must fail closed)
    //   logsMode "stale" models an always-on machine registered in the PAST
    //   (2019, before any watermark) that emits a FRESH registration only AFTER
    //   a deploy (the deploy restarts the worker). This is essential: the old
    //   stub's "registered" mode emitted a future-dated line ALWAYS, so the
    //   watermarked pre-deploy proof always passed here yet failed in production
    //   against a real already-started machine (RCA 2026-09-06). A stub that
    //   cannot reproduce a stale pre-deploy registration is a false green.
    const calls = path.join(dir, "calls.log");
    const bin = path.join(dir, "flyctl");
    const started = JSON.stringify(path.join(dir, "started"));
    const deployed = JSON.stringify(path.join(dir, "deployed"));
    writeFileSync(bin, [
      "#!/usr/bin/env bash",
      `echo "$@" >> ${JSON.stringify(calls)}`,
      // Does the invocation ask for --json?
      'want_json=false; for a in "$@"; do [ "$a" = "--json" ] && want_json=true; done',
      'case "$1" in',
      '  logs)',
      `    case "${logsMode}" in`,
      "      registered) echo '2099-01-01T00:00:00 registered worker id=stub' ;;",
      // Stale pre-deploy (2019 < any watermark); a deploy restarts the worker →
      // a fresh (2099) registration the post-deploy proof accepts.
      `      stale) if [ -f ${deployed} ]; then echo '2099-01-01T00:00:00 registered worker id=stub'; else echo '2019-01-01T00:00:00 registered worker id=stub'; fi ;;`,
      "      silent) : ;;",
      "    esac ;;",
      "  machine)",
      '    if [ "$2" = "list" ]; then',
      `      st=stopped; [ -f ${started} ] && st=started`,
      `      [ "${pool}" = "started" ] && st=started`,
      `      if [ "${pool}" = "none" ]; then`,
      '        if $want_json; then echo "[]"; else echo "ID  NAME  STATE  REGION  SIZE"; fi',
      "      elif $want_json; then",
      '        echo "[{\\"id\\":\\"m1\\",\\"state\\":\\"$st\\",\\"region\\":\\"sin\\"}]"',
      "      else",
      // Real bordered table: STATE is interior; $NF is the SIZE column. A parse
      // anchored to $NF (the old bug) reads "performance-1x:2048MB", not $st.
      '        echo "ID    NAME  STATE    REGION  SIZE"',
      '        echo "m1    app   $st      sin     performance-1x:2048MB"',
      "      fi",
      `    elif [ "$2" = "start" ]; then touch ${started}; `,
      `    elif [ "$2" = "stop" ]; then rm -f ${started}; `,
      "    fi ;;",
      `  deploy) touch ${deployed}; exit ${deployRc} ;;`,
      "esac",
      "exit 0",
    ].join("\n"));
    chmodSync(bin, 0o755);
    const slp = path.join(dir, "sleep"); writeFileSync(slp, "#!/usr/bin/env bash\nexit 0\n"); chmodSync(slp, 0o755);
    return { dir, calls };
  };
  const runScript = (stub, env = {}) => {
    const r = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${stub.dir}:/usr/bin:/bin`,
        APP: "project-hello-phone-voice",
        FLY_CONFIG: "fly.phone.toml",
        WATERMARK: "2020-01-01T00:00:00",
        READY_ATTEMPTS: "3", START_ATTEMPTS: "3", SLEEP_SECONDS: "0",
        ...env,
      },
    });
    const callLog = (() => { try { return readFileSync(stub.calls, "utf8"); } catch { return ""; } })();
    return { code: r.status, out: (r.stdout || "") + (r.stderr || ""), callLog };
  };

  // (i) Happy path: registers, deploys, and STOPS the machine it started.
  {
    const stub = makeStub({ logsMode: "registered", deployRc: 0 });
    const r = runScript(stub);
    ok(r.code === 0, `on-demand happy path must succeed, got ${r.code}:\n${r.out}`);
    ok(/machine start m1/.test(r.callLog), "on-demand must START a pool machine");
    ok(/deploy --remote-only --config fly\.phone\.toml/.test(r.callLog), "on-demand must deploy the config");
    ok(/machine stop m1/.test(r.callLog), "on-demand must STOP the machine it started (cleanup)");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (ii) Deploy fails ⇒ non-zero exit, but the started machine is STILL stopped
  //      (the trap cleans up on failure — never leaves a started machine).
  {
    const stub = makeStub({ logsMode: "registered", deployRc: 7 });
    const r = runScript(stub);
    ok(r.code !== 0, `on-demand must FAIL when deploy fails, got ${r.code}:\n${r.out}`);
    ok(/machine start m1/.test(r.callLog) && /machine stop m1/.test(r.callLog),
      "on a failed deploy the started machine must STILL be stopped (fail-safe cleanup)");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (iii) Worker never registers ⇒ FAIL CLOSED, and still cleans up. This is the
  //       registration safety: ON does not mean "skip the proof".
  {
    const stub = makeStub({ logsMode: "silent", deployRc: 0 });
    const r = runScript(stub);
    ok(r.code !== 0, `on-demand must FAIL CLOSED when the worker never registers, got ${r.code}:\n${r.out}`);
    ok(/machine stop m1/.test(r.callLog),
      "even on a registration failure the started machine must be stopped");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (iv) Empty watermark ⇒ refuse before doing anything (no machine started).
  {
    const stub = makeStub({ logsMode: "registered", deployRc: 0 });
    const r = runScript(stub, { WATERMARK: "" });
    ok(r.code !== 0, "on-demand must refuse an empty watermark");
    ok(/empty pre-release watermark/.test(r.out), "must name the empty-watermark refusal");
    ok(!/machine start/.test(r.callLog), "an empty watermark must refuse BEFORE starting any machine");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (v) Empty pool ⇒ FAIL CLOSED with an accurate error, and start NOTHING.
  //     RCA 2026-09-06: an empty picker used to fall through to a misleading
  //     "start did not register" proof failure. When orchestration is ON and no
  //     pool machine is stopped OR started, the deploy must say so plainly.
  {
    const stub = makeStub({ logsMode: "registered", deployRc: 0, pool: "none" });
    const r = runScript(stub);
    ok(r.code !== 0, "on-demand must FAIL CLOSED when the pool has no machine to start");
    ok(/no pool machine to start/.test(r.out),
      "empty pool must name the true cause (no pool machine), not a registration miss");
    ok(!/machine start/.test(r.callLog), "an empty pool must not attempt to start a machine");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (vi) RELY-ON-STARTED with a STALE pre-deploy registration must SUCCEED.
  //      RCA 2026-09-06: a lane whose only machine is already-started (always-on)
  //      has a registration that PREDATES the watermark, so the pre-deploy proof
  //      can never pass. We skip it (we started nothing) and let the post-deploy
  //      proof (fresh registration after the deploy restart) gate the new image.
  //      This exact case failed EVERY browser orchestration deploy.
  {
    const stub = makeStub({ pool: "started", logsMode: "stale", deployRc: 0 });
    const r = runScript(stub);
    ok(r.code === 0, `rely-on-started with a stale pre-deploy registration must SUCCEED, got ${r.code}:\n${r.out}`);
    ok(!/machine start/.test(r.callLog), "rely-on-started must NOT start a machine (none stopped)");
    ok(/deploy --remote-only --config/.test(r.callLog), "rely-on-started must still deploy the new image");
    ok(/skipping the watermarked pre-deploy proof/.test(r.out),
      "must explain it skipped the pre-deploy proof for an already-started machine");
    rmSync(stub.dir, { recursive: true, force: true });
  }
  // (vii) …but the POST-deploy proof STILL fails closed if the deployed image
  //       never registers — the skip is pre-deploy-only, the new-image gate holds.
  {
    const stub = makeStub({ pool: "started", logsMode: "silent", deployRc: 0 });
    const r = runScript(stub);
    ok(r.code !== 0, `rely-on-started must STILL fail closed if the deployed image never registers, got ${r.code}:\n${r.out}`);
    ok(/deployed image did not register/.test(r.out),
      "the failure must be the POST-deploy new-image gate, not the skipped pre-proof");
    rmSync(stub.dir, { recursive: true, force: true });
  }

  // ── 11c. REGRESSION: the machine-state parse must read a NAMED field, not a
  // positional column of the human table. This is the exact production bug.
  ok(/machine list -a "\$APP" --json/.test(scriptSrc),
    "the machine picker/poll must read `flyctl machine list --json`, not the bordered human table");
  ok(!/tolower\(\$NF\)=="stopped"/.test(scriptSrc) && !/\$NF.*started/.test(scriptSrc),
    "the parse must NOT be anchored to awk $NF (the SIZE column in flyctl's table) — that returned empty in production");
  // Behavioural fixtures: prove the OLD parse is empty on a real bordered table
  // while the NEW json parse picks the stopped id. Locks in the regression so a
  // future revert to table-parsing fails here instead of in a live deploy.
  {
    const table = [
      "ID              NAME              STATE      REGION  SIZE",
      "287d073f569398  frosty-sun-9042   stopped    sin     performance-1x:2048MB",
      "d8d9564b50e908  wispy-fog-1180    started    sin     performance-1x:2048MB",
    ].join("\n");
    const json = JSON.stringify([
      { id: "287d073f569398", state: "stopped", region: "sin" },
      { id: "d8d9564b50e908", state: "started", region: "sin" },
    ]);
    const oldAwk = spawnSync("awk", ['tolower($NF)=="stopped"{print $1; exit}'], { input: table, encoding: "utf8" });
    ok((oldAwk.stdout || "").trim() === "",
      "the OLD $NF-anchored awk must return EMPTY on a real bordered table (this is why it failed in prod)");
    const newJq = spawnSync("jq", ["-r", 'map(select(.state=="stopped")) | .[0].id // empty'], { input: json, encoding: "utf8" });
    ok((newJq.stdout || "").trim() === "287d073f569398",
      "the NEW jq parse must pick the stopped machine id from --json");
  }
}

// ── 12. M019: browser-voice refuses while R1 sessions are live ─────────────
// The count is taken where the DB credential already is (migrate-production),
// read-only, and only the number reaches deploy-browser-voice. These harnesses
// PREPEND the stub dir to the real PATH (path.delimiter), so they run on Linux
// CI and in Git Bash on Windows alike.
const prependPath = (dir) => `${dir}${path.delimiter}${process.env.PATH ?? ""}`;
const posixPath = (p) => p.replace(/\\/g, "/");
{
  // Text: the count step, its outputs, and the credential boundary.
  ok(/outputs:\s*\n\s*r1_live_sessions:\s*\$\{\{\s*steps\.r1live\.outputs\.count\s*\}\}\s*\n\s*r1_live_checked_at:\s*\$\{\{\s*steps\.r1live\.outputs\.checked_at\s*\}\}/.test(migration),
    "migrate-production must export the live-R1 count and its timestamp as job outputs");
  ok(/name: Count live R1 sessions[\s\S]*?id: r1live\s*\n\s*if: needs\.detect\.outputs\.voice == 'true'/.test(migration),
    "the live-R1 count must run only when browser-voice deploys");
  const countScript = stepScript(migration, "Count live R1 sessions") || "";
  ok(/interview_round_id is not null/.test(countScript) && /status in \('created','waiting','in_progress'\)/.test(countScript),
    "the live-R1 count must count call_sessions with an interview round in created/waiting/in_progress");
  ok(/^select count\(\*\)/m.test(countScript.replace(/^\s*sql="/m, "")) && !/\b(insert|update|delete|alter|drop|truncate)\b/i.test(countScript.replace(/--db-url|"\$sql"/g, "")),
    "the live-R1 count must be a read-only SELECT");
  ok(/"\$RUNNER_TEMP\/supabase-cli\/2\.118\.0\/supabase" db query --db-url "\$SUPABASE_DB_URL"/.test(countScript),
    "the live-R1 count must reuse the checked `supabase db query --db-url` read path of the drift check");
  ok(!/exit 1/.test(countScript),
    "the live-R1 count must NEVER fail migrate-production (api and phone deploys must not wait on R1)");

  // Behaviour: run the count step against a stub command line.
  const runCount = (npxMode, dbUrl = "postgres://stub") => {
    const dir = mkdtempSync(path.join(tmpdir(), "r1count-stub-"));
    const outFile = path.join(dir, "github_output");
    writeFileSync(outFile, "");
    const cliDir = path.join(dir, "supabase-cli", "2.118.0");
    mkdirSync(cliDir, { recursive: true });
    const cli = path.join(cliDir, "supabase");
    writeFileSync(cli, [
      "#!/usr/bin/env bash",
      `echo "$*" >> ${JSON.stringify(posixPath(path.join(dir, "cli.log")))}`,
      `case ${JSON.stringify(npxMode)} in`,
      "  three) echo '[{\"live_r1\": 3}]' ;;",
      "  zero) echo '[{\"live_r1\":0}]' ;;",
      "  garbage) echo 'connection refused' ;;",
      "  fail) exit 1 ;;",
      "esac",
      "exit 0",
    ].join("\n"));
    chmodSync(cli, 0o755);
    const env = { ...process.env, RUNNER_TEMP: posixPath(dir), SUPABASE_DB_URL: dbUrl, GITHUB_OUTPUT: posixPath(outFile) };
    const r = spawnSync("bash", ["-c", countScript], { encoding: "utf8", env });
    const outputs = {};
    for (const row of readFileSync(outFile, "utf8").split("\n")) {
      const eq = row.indexOf("=");
      if (eq > 0) outputs[row.slice(0, eq)] = row.slice(eq + 1).trim();
    }
    let cliLog = "";
    try { cliLog = readFileSync(path.join(dir, "cli.log"), "utf8"); } catch { /* not called */ }
    rmSync(dir, { recursive: true, force: true });
    return {
      code: r.status, out: (r.stdout || "") + (r.stderr || ""), outputs, cliLog,
    };
  };
  const three = runCount("three");
  ok(three.code === 0 && three.outputs.count === "3" && /^\d+$/.test(three.outputs.checked_at || ""),
    `three live sessions: count=3 with a timestamp, got ${three.code} ${JSON.stringify(three.outputs)}\n${three.out}`);
  ok(/select count\(\*\)::int as live_r1/.test(three.cliLog), "the count must send its SELECT through db query");
  const zero = runCount("zero");
  ok(zero.code === 0 && zero.outputs.count === "0", `zero live sessions: count=0, got ${JSON.stringify(zero.outputs)}`);
  for (const mode of ["garbage", "fail"]) {
    const r = runCount(mode);
    ok(r.code === 0 && r.outputs.count === "unknown",
      `an unreadable answer (${mode}) must record count=unknown without failing the job, got ${r.code} ${JSON.stringify(r.outputs)}`);
  }
  const noUrl = runCount("three", "");
  ok(noUrl.code === 0 && noUrl.outputs.count === "unknown" && noUrl.cliLog === "",
    "with no DB URL the count must be unknown and must not run a query");

  // Text: the guard is the FIRST step of deploy-browser-voice, ahead of any
  // checkout or deploy, and it reads the count, never the credential.
  const voiceSteps = voice.split("\n").filter((l) => /^\s*- (name|uses):/.test(l));
  ok(voiceSteps.length > 0 && /Refuse while R1 sessions are live/.test(voiceSteps[0]),
    `the live-R1 guard must be the first step of deploy-browser-voice, got: ${voiceSteps[0]}`);
  ok(/R1_LIVE:\s*\$\{\{\s*needs\.migrate-production\.outputs\.r1_live_sessions\s*\}\}/.test(voice),
    "the guard must read the count from migrate-production's outputs");
  ok(!/Refuse while R1 sessions are live/.test(phone) && !/Refuse while R1 sessions are live/.test(api),
    "only browser-voice carries the R1 guard (phone and api never wait on R1)");

  // Behaviour: the guard refuses anything but a fresh, exact 0.
  const guard = stepScript(voice, "Refuse while R1 sessions are live") || "";
  ok(guard !== "", "must be able to extract the live-R1 guard's shell script");
  const nowSec = Math.floor(Date.now() / 1000);
  const runGuard = (live, checkedAt) => {
    const r = spawnSync("bash", ["-c", guard], {
      encoding: "utf8",
      env: { ...process.env, R1_LIVE: live, R1_LIVE_CHECKED_AT: checkedAt, R1_LIVE_MAX_AGE_SEC: "900" },
    });
    return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
  };
  const pass = runGuard("0", String(nowSec - 30));
  ok(pass.code === 0 && /no live R1 sessions/.test(pass.out), `a fresh 0 must pass, got ${pass.code}:\n${pass.out}`);
  const busy = runGuard("2", String(nowSec - 30));
  ok(busy.code === 1 && /2 R1 session\(s\) are live/.test(busy.out), `live sessions must refuse, got ${busy.code}:\n${busy.out}`);
  for (const [label, live, at, pattern] of [
    ["unknown count", "unknown", String(nowSec), /could not read the live R1 session count/],
    ["empty count", "", String(nowSec), /could not read the live R1 session count/],
    ["no timestamp", "0", "", /has no timestamp/],
    ["stale count", "0", String(nowSec - 1000), /is \d+s old/],
  ]) {
    const r = runGuard(live, at);
    ok(r.code === 1 && pattern.test(r.out), `${label}: the guard must refuse (fail closed), got ${r.code}:\n${r.out}`);
  }
}

// ── 13. M019: the on-demand deploy converges a multi-machine pool ──────────
// VERIFY_POOL is set by the browser job only; phone (whose pool may carry live
// calls on started machines) keeps today's behaviour.
{
  const onBrowser = (voice.match(/name: Deploy browser voice worker on-demand[\s\S]*?bash "\$GITHUB_WORKSPACE\/scripts\/deploy-voice-orchestration\.sh"/) || [""])[0];
  ok(/VERIFY_POOL:\s*"true"/.test(onBrowser), "the browser on-demand deploy must set VERIFY_POOL=\"true\"");
  ok(!/VERIFY_POOL/.test(phone), "the phone deploy must not turn on pool convergence");
  const scriptSrc = readFileSync(path.join(root, "scripts/deploy-voice-orchestration.sh"), "utf8");
  ok(/machine update "\$id" -a "\$APP" --image "\$ref" --skip-start --yes/.test(scriptSrc),
    "a stale stopped pool machine must be updated WITHOUT being started (--skip-start)");

  // Behaviour against a stateful multi-machine flyctl stub. Each machine is a
  // file "<state> <image>"; deploy moves every machine to the new image except
  // those listed in `skip`, and leaves those in `leaveStarted` started. Each
  // `claimOn` entry "<stop|update> <id> <target> [n]" starts <target> (an
  // interview claim) right after the n-th (default first) such flyctl call on
  // <id>, so the pool changes mid-run.
  const scriptPath = path.join(root, "scripts/deploy-voice-orchestration.sh");
  const makePool = ({ ids = ["m1", "m2", "m3"], skip = [], leaveStarted = [], updateFails = false, initial = "stopped", claimOn = [] } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "pool-stub-"));
    const D = posixPath(dir);
    mkdirSync(path.join(dir, "m"));
    for (const id of ids) writeFileSync(path.join(dir, "m", id), `${initial} registry/app:old\n`);
    writeFileSync(path.join(dir, "skip"), skip.map((s) => s + "\n").join(""));
    writeFileSync(path.join(dir, "leave_started"), leaveStarted.map((s) => s + "\n").join(""));
    if (updateFails) writeFileSync(path.join(dir, "update_fails"), "");
    writeFileSync(path.join(dir, "claim_on"), claimOn.map((s) => s + "\n").join(""));
    const bin = path.join(dir, "flyctl");
    writeFileSync(bin, [
      "#!/usr/bin/env bash",
      `D=${JSON.stringify(D)}`,
      'echo "$*" >> "$D/calls.log"',
      'case "$1" in',
      "  logs) echo '2099-01-01T00:00:00 registered worker id=stub' ;;",
      "  machine)",
      '    case "$2" in',
      "      list)",
      "        printf '['; first=1",
      '        for f in "$D"/m/*; do id=$(basename "$f"); read -r st img < "$f"',
      "          [ $first = 1 ] || printf ','; first=0",
      '          printf \'{"id":"%s","state":"%s","region":"sin","config":{"image":"%s"}}\' "$id" "$st" "$img"',
      "        done; printf ']\\n' ;;",
      '      start) read -r st img < "$D/m/$3"; echo "started $img" > "$D/m/$3" ;;',
      '      stop) read -r st img < "$D/m/$3"; echo "stopped $img" > "$D/m/$3" ;;',
      "      update)",
      '        [ -f "$D/update_fails" ] && exit 1',
      '        img=""; prev=""; for a in "$@"; do [ "$prev" = "--image" ] && img="$a"; prev="$a"; done',
      '        read -r st old < "$D/m/$3"; echo "$st $img" > "$D/m/$3" ;;',
      "    esac",
      '    n=$(( $(cat "$D/n.$2.$3" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$D/n.$2.$3"',
      '    while read -r verb on target nth; do',
      '      if [ "$verb" = "$2" ] && [ "$on" = "$3" ] && [ "${nth:-1}" = "$n" ]; then read -r st img < "$D/m/$target"; echo "started $img" > "$D/m/$target"; fi',
      '    done < "$D/claim_on" ;;',
      "  deploy)",
      '    for f in "$D"/m/*; do id=$(basename "$f"); read -r st img < "$f"',
      '      grep -qx "$id" "$D/skip" || img="registry/app:new"',
      '      grep -qx "$id" "$D/leave_started" && st=started',
      '      echo "$st $img" > "$f"',
      "    done ;;",
      "esac",
      "exit 0",
    ].join("\n"));
    chmodSync(bin, 0o755);
    const slp = path.join(dir, "sleep"); writeFileSync(slp, "#!/usr/bin/env bash\nexit 0\n"); chmodSync(slp, 0o755);
    return { dir, D };
  };
  const runPool = (pool, env = {}) => {
    const full = {
      ...process.env, PATH: prependPath(pool.dir),
      APP: "project-hello-voice", FLY_CONFIG: "fly.toml", WATERMARK: "2020-01-01T00:00:00",
      READY_ATTEMPTS: "3", START_ATTEMPTS: "3", STOP_ATTEMPTS: "3", POOL_ATTEMPTS: "3", SLEEP_SECONDS: "0",
      ...env,
    };
    const which = spawnSync("bash", ["-c", "command -v flyctl; command -v jq"], { encoding: "utf8", env: full });
    const [flyResolved = "", jqResolved = ""] = (which.stdout || "").trim().split("\n");
    const r = spawnSync("bash", [posixPath(scriptPath)], { encoding: "utf8", env: full });
    const read = (f) => { try { return readFileSync(path.join(pool.dir, f), "utf8"); } catch { return ""; } };
    const machines = {};
    for (const id of ["m1", "m2", "m3"]) {
      const s = read(path.join("m", id)).trim();
      if (s) machines[id] = s;
    }
    const result = {
      code: r.status, out: (r.stdout || "") + (r.stderr || ""), calls: read("calls.log"), machines,
      stubbed: posixPath(flyResolved).endsWith(`${path.basename(pool.dir)}/flyctl`), hasJq: jqResolved !== "",
    };
    rmSync(pool.dir, { recursive: true, force: true });
    return result;
  };

  // The pool cases need jq, as the script does (ubuntu-latest ships it). Where
  // it is missing (a bare Windows shell) they are SKIPPED and said so, never
  // counted as passing.
  const probe = runPool(makePool({ ids: ["m1"] }));
  if (!probe.hasJq) {
    console.log("deploy-fly workflow contract: section 13 pool-convergence behaviour SKIPPED (no jq on PATH)");
  } else {
    ok(probe.stubbed, "the pool harness must resolve flyctl to the stub (it must never reach Fly)");

    // (a) Every machine updated by the deploy: converged, all stopped on the new image.
    const a = runPool(makePool(), { VERIFY_POOL: "true" });
    ok(a.code === 0, `a pool the deploy fully updated must converge, got ${a.code}:\n${a.out}`);
    ok(/pool of project-hello-voice converged: 3 machines on registry\/app:new, none started/.test(a.out),
      `the converged pool must be reported, got:\n${a.out}`);
    ok(Object.values(a.machines).every((s) => s === "stopped registry/app:new"),
      `every machine must end stopped on the new image, got ${JSON.stringify(a.machines)}`);
    ok(!/machine update/.test(a.calls), "an already-converged pool must not be updated");

    // (b) The rollout skipped m3: it is updated in place, never started.
    const b = runPool(makePool({ skip: ["m3"] }), { VERIFY_POOL: "true" });
    ok(b.code === 0, `a stale stopped machine must be converged, got ${b.code}:\n${b.out}`);
    ok(/machine update m3 -a project-hello-voice --image registry\/app:new --skip-start --yes/.test(b.calls),
      `the stale machine must be updated with --skip-start, got calls:\n${b.calls}`);
    ok(!/machine start m3/.test(b.calls), "the stale machine must never be started");
    ok(b.machines.m3 === "stopped registry/app:new", `m3 must end stopped on the new image, got ${b.machines.m3}`);

    // (c) The rollout left m2 started: the deploy FAILS and m2 is not touched.
    const c = runPool(makePool({ leaveStarted: ["m2"] }), { VERIFY_POOL: "true" });
    ok(c.code !== 0, `a machine left started must fail the deploy, got ${c.code}:\n${c.out}`);
    ok(/did not converge[\s\S]*m2 state=started/.test(c.out), `the failure must name the started machine, got:\n${c.out}`);
    ok(!/machine stop m2/.test(c.calls) && !/machine update m2/.test(c.calls),
      "a started machine this run did not start must never be stopped or updated (it may be a live interview)");

    // (d) The in-place update fails: the deploy FAILS (no silent stale machine).
    const d = runPool(makePool({ skip: ["m3"], updateFails: true }), { VERIFY_POOL: "true" });
    ok(d.code !== 0 && /m3 state=stopped/.test(d.out), `a failed update must fail the deploy naming m3, got ${d.code}:\n${d.out}`);

    // (e) Inert by default: without VERIFY_POOL a stale machine is left exactly as today.
    const e = runPool(makePool({ skip: ["m3"] }));
    ok(e.code === 0 && !/machine update/.test(e.calls) && !/converg/.test(e.out),
      `VERIFY_POOL unset must keep today's behaviour (no update, no pool check), got ${e.code}:\n${e.out}`);

    // (f) A one-machine pool with VERIFY_POOL: the registration proofs carry it, as before.
    const f = runPool(makePool({ ids: ["m1"] }), { VERIFY_POOL: "true" });
    ok(f.code === 0 && /pool of project-hello-voice has 1 machine\(s\); the registration proof above covers it/.test(f.out),
      `a one-machine pool must pass on the registration proofs alone, got ${f.code}:\n${f.out}`);
    ok(/machine start m1/.test(f.calls) && /deploy --remote-only --config fly\.toml/.test(f.calls) && /machine stop m1/.test(f.calls),
      "the one-machine path must still start, deploy and stop");
    ok(!/machine update/.test(f.calls), "a one-machine pool must not be updated in place");

    // (g) No stopped machine at all in a multi-machine pool (rely-on-started):
    //     convergence cannot be proved, so the deploy FAILS; a one-machine
    //     always-on lane keeps today's rely-on-started success.
    const g = runPool(makePool({ ids: ["m1", "m2"], initial: "started" }), { VERIFY_POOL: "true" });
    ok(g.code !== 0 && /has 2 machines and none was stopped/.test(g.out),
      `a fully started multi-machine pool must fail the pool check, got ${g.code}:\n${g.out}`);
    ok(!/machine stop m[12]/.test(g.calls), "rely-on-started must never stop a machine it did not start");
    const g1 = runPool(makePool({ ids: ["m1"], initial: "started" }), { VERIFY_POOL: "true" });
    ok(g1.code === 0, `a one-machine started lane must keep today's rely-on-started success, got ${g1.code}:\n${g1.out}`);

    // (h) m3 is stopped and stale in the FIRST list, but an interview claim starts it
    //     while the proven machine is being stopped (converge step a, m1's second stop;
    //     the first is the post-deploy proof's restart): it must NOT be updated (that
    //     would restart a live interview). The deploy fails and says to re-run at zero live.
    const h = runPool(makePool({ skip: ["m3"], claimOn: ["stop m1 m3 2"] }), { VERIFY_POOL: "true" });
    ok(!/machine update m3/.test(h.calls), `a machine started after the first list must never be updated, got calls:\n${h.calls}`);
    ok(h.machines.m3 === "started registry/app:old", `m3 must be left as the claim made it, got ${h.machines.m3}`);
    ok(h.code !== 0, `a stale machine busy at update time must fail the deploy (never cut the interview), got ${h.code}:\n${h.out}`);
    ok(/skipping pool machine m3[\s\S]*m3 state=started[\s\S]*m3 on project-hello-voice were busy[\s\S]*re-run the deploy at a zero-live moment/.test(h.out),
      `the failure must name the busy machine and say to re-run at a zero-live moment, got:\n${h.out}`);

    // (i) m2 and m3 are both stale and stopped at the re-list; updating m2 is when the
    //     claim starts m3. Its state is re-read right before its own update: skipped.
    const i = runPool(makePool({ skip: ["m2", "m3"], claimOn: ["update m2 m3"] }), { VERIFY_POOL: "true" });
    ok(/machine update m2 -a project-hello-voice --image registry\/app:new --skip-start --yes/.test(i.calls),
      `the still-stopped stale machine must be updated, got calls:\n${i.calls}`);
    ok(!/machine update m3/.test(i.calls), `a machine started just before its own update must never be updated, got calls:\n${i.calls}`);
    ok(i.machines.m2 === "stopped registry/app:new" && i.machines.m3 === "started registry/app:old",
      `m2 must be converged and m3 left alone, got ${JSON.stringify(i.machines)}`);
    ok(i.code !== 0 && /m3 on project-hello-voice were busy[\s\S]*zero-live moment/.test(i.out),
      `the deploy must fail naming the busy machine, got ${i.code}:\n${i.out}`);
  }
}

// ── 9. A merge that touches app/voice-livekit is ALSO a phone release ──
// The two voice apps share that source, so ANY such merge redeploys the phone worker from
// main HEAD. Round-5 review of PR #343 (the R1 worker core): the merge would have shipped
// the not-yet-deployed phone changes of #334 (fd40050c) without saying so. (a) Run the REAL
// push-path step on throwaway commits, with GitHub's answers from a file, and prove the
// premise, and that the decision is not constant. (b) Pin the runbook procedure for that
// consequence: the PR body cannot be tested, the runbook it points at can.
{
  const decide = (stepScript(detect, "Decide which services changed") || "").replace(/\r/g, "");

  // Commits: base (live on every app), then one per entry of `merges`. The last one is deployed.
  const select = (merges, { answers = true } = {}) => {
    const repo = mkdtempSync(path.join(tmpdir(), "detect-repo-"));
    const scratch = mkdtempSync(path.join(tmpdir(), "detect-out-"));
    try {
      const git = (...args) => spawnSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
        { cwd: repo, encoding: "utf8" },
      );
      const commit = (files) => {
        for (const changed of files) {
          mkdirSync(path.dirname(path.join(repo, changed)), { recursive: true });
          writeFileSync(path.join(repo, changed), "changed\n");
        }
        git("add", "-A");
        git("commit", "-q", "-m", "change");
        return (git("rev-parse", "HEAD").stdout || "").trim();
      };
      git("init", "-q");
      const live = commit(["README.md"]);
      let sha = live;
      for (const files of merges) sha = commit(files);
      mkdirSync(path.join(repo, ".deploy-tools/scripts"), { recursive: true });
      writeFileSync(path.join(repo, ".deploy-tools/scripts/deploy-scope.mjs"), readFileSync(path.join(root, "scripts/deploy-scope.mjs")));
      const jobs = ["migrate-production", "deploy-api", "deploy-browser-voice", "deploy-phone-voice", "deploy-phone-inbound"].map((name) => (
        { name, status: "completed", conclusion: "success", completed_at: "2026-01-01T00:00:00Z", run_attempt: 1, steps: [{}] }));
      const github = path.join(scratch, "github.mjs");
      writeFileSync(github, `globalThis.setTimeout = ((real) => (fn, ms) => real(fn, Math.min(ms, 5)))(globalThis.setTimeout);
globalThis.fetch = async (url) => (${answers} ? { ok: true, json: async () => (url.includes("/jobs?") ? ${JSON.stringify({ jobs })}
  : { workflow_runs: url.includes("status=success&") ? [{ id: 1, updated_at: "2026-01-01T00:00:00Z", display_title: "Deploy (Fly) ${live}" }] : [] }) }
  : { ok: false, status: 500 });
`);
      const scriptPath = path.join(scratch, "decide.sh").replace(/\\/g, "/");
      const outPath = path.join(scratch, "github_output").replace(/\\/g, "/");
      writeFileSync(scriptPath, decide.split("${{ steps.sha.outputs.sha }}").join(sha));
      writeFileSync(outPath, "");
      const run = spawnSync("bash", [scriptPath], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env, SVC: "", EVENT: "workflow_run", GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: "", TARGET_SHA: sha, GH_TOKEN: "t",
          GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "9", GITHUB_RUN_ATTEMPT: "1", NODE_OPTIONS: `--import ${pathToFileURL(github).href}`,
        },
      });
      if (run.status !== 0) return null;
      const outputs = {};
      for (const row of readFileSync(outPath, "utf8").split("\n")) {
        const eq = row.indexOf("=");
        if (eq > 0) outputs[row.slice(0, eq)] = row.slice(eq + 1).trim();
      }
      return outputs;
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  const chosen = (outputs) => (outputs === null ? "the step failed"
    : ["api", "voice", "phone", "phone_inbound", "database"].filter((key) => outputs[key] === "true").join(" ") || "nothing");
  const expect = (merges, wanted, why, options) => {
    const got = chosen(select(merges, options));
    ok(got === wanted, `${why} (wanted ${wanted}, got ${got})`);
  };

  expect([["app/voice-livekit/r1_session.py"]], "voice phone phone_inbound database",
    "a merge that changes only an R1 module under app/voice-livekit must select BOTH voice apps and the inbound phone app, which runs the same image (and not the api): it is a phone release");
  expect([["app/api/src/app.ts"]], "api database", "an api-only merge must NOT select the voice apps (the decision is not constant)");
  expect([["docs/runbooks/r1-operations.md"]], "nothing", "a docs-only merge must select no app");
  expect([["app/supabase/migrations/0300_x.sql"]], "database", "a migration-only merge must run the migrations and no app");
  expect([["infra/livekit-r1/fly.toml"]], "nothing", "the SFU is deployed by hand only");
  expect([["app/voice-livekit/phone.py", "app/supabase/migrations/0300_x.sql"], ["app/web/src/App.tsx"]], "voice phone phone_inbound database",
    "a merge that was never deployed must ride along with the next one");
  expect([["app/voice-livekit/tests/test_x.py", "app/api/src/__tests__/x.test.ts"]], "nothing", "a merge of tests alone must select no app");
  expect([["app/web/src/App.tsx"]], "api voice phone phone_inbound database", "when the earlier deployments cannot be read, everything must be selected", { answers: false });

  const runbook = readFileSync(path.join(root, "docs/runbooks/r1-operations.md"), "utf8").replace(/\r/g, "");
  const heading = "### PR-4a (#343) is also the production release of #334";
  const at = runbook.indexOf(heading);
  ok(at !== -1, "the R1 runbook must carry the section that treats the PR-4a merge as a phone release");
  if (at !== -1) {
    const after = runbook.slice(at + heading.length);
    const next = after.search(/^#{2,3} /m);
    const section = (next === -1 ? after : after.slice(0, next)).replace(/\s+/g, " ");
    const required = [
      [/fd40050c/, "name the undeployed commit"],
      [/#334/, "name the PR whose phone changes ride along"],
      [/BOTH voice apps/, "say that both voice apps redeploy"],
      [/commit each app was last deployed from/, "say why: whatever was not deployed yet rides along"],
      [/never attributed to R1/, "say a phone regression is not charged to R1"],
      [/service=phone-voice/, "give the release-#334-first path as a dispatch"],
      [/explicitly accepts/, "give the owner-accepts path"],
      [/phone-impact section/, "require the choice in the PR body's phone-impact section"],
      [/zero-live-call/, "require the zero-live-call window"],
      [/current-registration proof for BOTH voice apps/, "require the registration proof"],
      [/Canary-1 dry run/, "require the phone Canary-1 dry run"],
      [/phone-worker-deployment\.md/, "point at the phone rollback"],
    ];
    for (const [pattern, what] of required) {
      ok(pattern.test(section), `the PR-4a phone-release section must ${what}`);
    }
  }
}

// ── 14. M065: the inbound phone app ───────────────────────────────────────
{
  const inbound = jobBlock("deploy-phone-inbound");
  ok(Boolean(inbound), "deploy-phone-inbound must exist");
  const job = inbound || "";
  ok(/phone_inbound:\s*\$\{\{\s*steps\.decide\.outputs\.phone_inbound\s*\}\}/.test(detect), "detect must output phone_inbound");
  ok(/phone-inbound\)\s*phone_inbound=true ;;/.test(detect), "'phone-inbound' must select only the inbound app");

  // It waits for the API (its worker needs the API's route), and a failed API deploy stops it.
  ok(/needs:\s*\[detect, migrate-production, deploy-api\]/.test(job), "deploy-phone-inbound must wait for the migrations and the API");
  const cond = (job.match(/\n    if: >-\n([\s\S]*?)\n    runs-on:/) || ["", ""])[1].replace(/\s+/g, " ").trim();
  ok(cond !== "", "deploy-phone-inbound must carry a condition of its own");
  // Evaluate the real condition: GitHub's operators are JavaScript's for these strings.
  const runs = (selected, migrate, apiResult, cancelled = false, { hold = "", event = "workflow_run" } = {}) => {
    const js = cond.replace(/!cancelled\(\)/g, String(!cancelled))
      .replace(/needs\.detect\.outputs\.phone_inbound/g, JSON.stringify(selected))
      .replace(/needs\.migrate-production\.result/g, JSON.stringify(migrate))
      .replace(/needs\.deploy-api\.result/g, JSON.stringify(apiResult));
    if (/needs\.|\(\)/.test(js)) return null;
    // DEPLOY_HOLD: format puts the names between spaces, contains looks for one whole name.
    return new Function("github", "vars", "contains", "format", `return (${js});`)(
      { event_name: event }, { DEPLOY_HOLD: hold }, (all, part) => all.includes(part), (pattern, value) => pattern.replace("{0}", value));
  };
  ok(runs("true", "success", "success") === true, "it must run after a successful API deploy");
  ok(runs("true", "success", "skipped") === true, "it must run when the API had nothing to deploy");
  ok(runs("true", "success", "failure") === false, "it must NOT run after a failed API deploy");
  ok(runs("true", "success", "cancelled") === false, "it must NOT run after a cancelled API deploy");
  ok(runs("true", "failure", "skipped") === false, "it must NOT run after a failed migration");
  ok(runs("false", "success", "success") === false && runs("", "success", "success") === false, "it must NOT run when it is not selected");
  ok(runs("true", "success", "success", true) === false, "it must NOT run in a cancelled workflow");
  ok(runs("true", "success", "success", false, { hold: "api phone-inbound" }) === false, "an automatic run must NOT deploy it while it is held");
  ok(runs("true", "success", "success", false, { hold: "phone-voice" }) === true, "a hold on another app must not hold it");
  ok(runs("true", "success", "success", false, { hold: "phone-inbound", event: "workflow_dispatch" }) === true, "a manual run must deploy it in spite of a hold");
  ok(runs("true", "failure", "skipped", false, { event: "workflow_dispatch" }) === false, "a manual run must NOT deploy it after a failed migration");

  // Token isolation, both ways, and its own queue.
  ok(/secrets\.FLY_API_TOKEN_PHONE_INBOUND\b/.test(job), "deploy-phone-inbound must use FLY_API_TOKEN_PHONE_INBOUND");
  ok([...job.matchAll(/secrets\.(\w+)/g)].every((m) => m[1] === "FLY_API_TOKEN_PHONE_INBOUND"), "deploy-phone-inbound must reference no other secret");
  ok(!/FLY_API_TOKEN_PHONE_INBOUND/.test(api + voice + phone + migration + detect), "no other job may reference the inbound token");
  ok(!/SUPABASE_DB_URL/.test(job), "deploy-phone-inbound must not receive the database credential");
  ok(/group:\s*fly-deploy-phone-inbound\n/.test(job) && /cancel-in-progress:\s*false/.test(job), "deploy-phone-inbound needs its own concurrency group with cancel-in-progress: false");
  ok(/flyctl deploy --remote-only --config fly\.phone-inbound\.toml -a project-hello-phone-inbound/.test(job), "it must deploy its own config to its own app");
  ok(!/deploy-voice-orchestration|WORKER_ORCHESTRATION/.test(job), "it must never run the on-demand orchestration script");
  ok(!/project-hello-(voice|phone-voice|api)\b/.test(job), "it must not name another app");

  // The count: read-only, never failing the migration job.
  ok(/phone_inbound_live:\s*\$\{\{\s*steps\.inboundlive\.outputs\.count\s*\}\}\s*\n\s*phone_inbound_live_checked_at:\s*\$\{\{\s*steps\.inboundlive\.outputs\.checked_at\s*\}\}/.test(migration),
    "migrate-production must export the inbound count and its timestamp");
  ok(/id: inboundlive\s*\n\s*if: needs\.detect\.outputs\.phone_inbound == 'true'/.test(migration), "the inbound count must run when the inbound app deploys");
  const count = stepScript(migration, "Count live inbound calls") || "";
  ok(/kind = 'inbound'/.test(count) && /'admitted','ringing','answered_unclassified','human','machine'/.test(count) && /ended_at > now\(\) - interval '5 minutes'/.test(count),
    "the inbound count must count live calls and calls whose recording may still be uploading");
  ok(!/\b(insert|update|delete|alter|drop|truncate)\b/i.test(count.replace(/--db-url/g, "")) && !/exit 1/.test(count), "the inbound count must be a SELECT that never fails the job");
  const runScript = (script, files, env) => {
    const dir = mkdtempSync(path.join(tmpdir(), "inbound-stub-"));
    try {
      for (const [name, body] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), body);
        chmodSync(path.join(dir, name), 0o755);
      }
      writeFileSync(path.join(dir, "github_output"), "");
      const full = { ...process.env, PATH: prependPath(dir), STUB: posixPath(dir), RUNNER_TEMP: posixPath(dir), GITHUB_OUTPUT: posixPath(path.join(dir, "github_output")), ...env };
      const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: full });
      let calls = "";
      try { calls = readFileSync(path.join(dir, "calls"), "utf8"); } catch { /* none */ }
      return { code: r.status, out: (r.stdout || "") + (r.stderr || ""), outputs: readFileSync(path.join(dir, "github_output"), "utf8"), calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const cli = (answer) => ({ "supabase-cli/2.118.0/supabase": `#!/usr/bin/env bash\n${answer}\n` });
  for (const [answer, want] of [["echo '[{\"live_inbound\": 2}]'", "2"], ["echo '[{\"live_inbound\":0}]'", "0"], ["echo nonsense", "unknown"], ["exit 1", "unknown"]]) {
    const r = runScript(count, cli(answer), { SUPABASE_DB_URL: "postgres://stub" });
    ok(r.code === 0 && new RegExp(`^count=${want}$`, "m").test(r.outputs) && /^checked_at=\d+$/m.test(r.outputs),
      `inbound count for [${answer}] must be ${want}, got ${r.code}: ${r.outputs}`);
  }

  // The guard comes first and passes only a fresh, exact 0.
  const steps = job.split("\n").filter((l) => /^\s*- (name|uses):/.test(l));
  ok(/Refuse while an inbound call is live/.test(steps[0] || ""), `the inbound guard must be the first step, got: ${steps[0]}`);
  ok(/INBOUND_LIVE:\s*\$\{\{\s*needs\.migrate-production\.outputs\.phone_inbound_live\s*\}\}/.test(job), "the guard must read the count of migrate-production");
  const guard = stepScript(job, "Refuse while an inbound call is live") || "exit 9";
  const now = Math.floor(Date.now() / 1000);
  for (const [live, at, pass] of [["0", now - 30, true], ["1", now - 30, false], ["unknown", now, false], ["", now, false], ["0", "", false], ["0", now - 901, false], ["-1", now, false]]) {
    const r = runScript(guard, {}, { INBOUND_LIVE: live, INBOUND_LIVE_CHECKED_AT: String(at), INBOUND_LIVE_MAX_AGE_SEC: "900" });
    ok((r.code === 0) === pass, `inbound guard with live=${live || "(empty)"} at=${at}: expected ${pass ? "pass" : "refusal"}, got ${r.code}: ${r.out}`);
  }

  // The proof: started if asleep, parked AFTER the release, then suspended by the API.
  const verify = stepScript(job, "Verify the new image parks and is suspended") || "exit 9";
  const hasJq = spawnSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).status === 0;
  // Where jq is missing (a Windows checkout) a stand-in answers the two filters this step uses.
  const jq = hasJq ? {} : { jq: [
    "#!/usr/bin/env bash", 'm=""; [ "$2" = "--arg" ] && m="$4"',
    'r=""; case "$*" in *restart*) r=1 ;; esac',
    "node -e 'const l=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));const m=process.argv[1];const r=process.argv[2];for(const x of l){if(r){if(x.id===m)console.log((x.config?.restart?.policy??\"none\")+\" \"+(x.config?.restart?.max_retries??\"none\"))}else if(m){if(x.id===m)console.log(x.state)}else if(x.state!==\"destroyed\")console.log(x.id)}' \"$m\" \"$r\"",
  ].join("\n") };
  const prove = ({ first, after, log, sleepsAt = 3, watermark = "2026-01-01T00:00:00", wait = "90", restart = { policy: "on-failure", max_retries: 100 }, refuses = 0 }) => runScript(verify, {
    ...jq,
    sleep: "#!/usr/bin/env bash\nexec /usr/bin/sleep 0.2\n",
    flyctl: [
      "#!/usr/bin/env bash",
      'echo "$*" >> "$STUB/calls"',
      'n=$(cat "$STUB/n" 2>/dev/null || echo 0)',
      'case "$1 $2" in',
      `  "machine list") echo $((n+1)) > "$STUB/n"; s=${JSON.stringify(first)}; if [ "$n" -ge 2 ]; then s=started; fi; if [ "$n" -ge ${sleepsAt} ]; then s=${JSON.stringify(after)}; fi`,
      `    if [ ! -e "$STUB/up" ] && [ ${refuses} -gt 0 ]; then s=${JSON.stringify(first)}; fi`,
      '    if [ "$s" = none ]; then echo "[]"; else printf \'[{"id":"m1","state":"%s","config":%s}]\\n\' "$s" "$CONFIG"; fi ;;',
      `  "machine start") r=$(cat "$STUB/r" 2>/dev/null || echo 0); echo $((r+1)) > "$STUB/r"; [ "$r" -ge ${refuses} ] || exit 1; touch "$STUB/up" ;;`,
      `  logs*) if [ -e "$STUB/up" ] || [ ${refuses} -eq 0 ]; then printf '%b\\n' ${JSON.stringify(log)}; fi ;;`,
      "esac",
    ].join("\n"),
  }, { WATERMARK: watermark, APP: "stub-app", WAIT_SEC: wait, POLL_SEC: "1", CONFIG: JSON.stringify(restart ? { restart } : {}) });
  const parkedLine = "2026-02-01T00:00:00Z app[m1] sin [info] phone_inbound inbound_parked sockets=0";
  const asleep = prove({ first: "suspended", after: "suspended", log: parkedLine });
  ok(asleep.code === 0 && /machine start m1 -a stub-app/.test(asleep.calls), `a machine that was asleep must be started and proven, got ${asleep.code}: ${asleep.out}`);
  // Fly can refuse a start (412, "machine still active"): it is sent again until the machine is up, and then no more.
  for (const first of ["suspended", "stopped"]) {
    const refused = prove({ first, after: "suspended", log: parkedLine, refuses: 2 });
    ok(refused.code === 0 && (refused.calls.match(/machine start/g) || []).length === 3, `a refused start of a ${first} machine must be sent again, got ${refused.code}: ${refused.calls} ${refused.out}`);
  }
  const awake = prove({ first: "started", after: "suspended", log: parkedLine });
  ok(awake.code === 0 && !/machine start/.test(awake.calls), `a machine that is up must not be started again, got ${awake.code}: ${awake.out}`);
  const old = prove({ first: "suspended", after: "suspended", log: parkedLine, watermark: "2026-03-01T00:00:00", wait: "2" });
  ok(old.code !== 0 && /did not park and go to sleep/.test(old.out), `a parking of the previous image must not count, got ${old.code}: ${old.out}`);
  const stays = prove({ first: "suspended", after: "started", log: parkedLine, wait: "2" });
  ok(stays.code !== 0 && /state: started/.test(stays.out), `a machine that never sleeps must fail the job, got ${stays.code}: ${stays.out}`);
  const none = prove({ first: "none", after: "none", log: "" });
  // What the machine runs with, not what the file says: without a number Fly's own 3 applied.
  const toml = readFileSync(path.join(root, "app/voice-livekit/fly.phone-inbound.toml"), "utf8");
  const written = `${(toml.match(/^\s*policy = "([^"]+)"/m) || [])[1]} ${(toml.match(/^\s*retries = (\d+)/m) || [])[1]}`;
  ok(written === "on-failure 100" && verify.includes(`!= "${written}"`), `the job must compare with what the file says (${written})`);
  for (const [name, restart] of [["3 restarts", { policy: "on-failure", max_retries: 3 }], ["another policy", { policy: "always", max_retries: 100 }],
    ["no number", { policy: "on-failure" }], ["no setting", null]]) {
    const r = prove({ first: "suspended", after: "suspended", log: parkedLine, restart });
    ok(r.code !== 0 && /runs with restart/.test(r.out) && !/machine start/.test(r.calls), `a machine with ${name} must fail the job before it is started, got ${r.code}: ${r.out}`);
  }
  // The Actions log is public: of the machine's log only the worker's own code lines are printed.
  const noisy = prove({ first: "suspended", after: "started", wait: "2",
    log: `2026-02-01T00:00:00Z app[m1] sin [info] secret-looking text\n2026-02-01T00:00:00Z app[m1] sin [info] {\"message\": \"phone_inbound words and more\"}\n${parkedLine}` });
  ok(noisy.code !== 0 && /^phone_inbound inbound_parked sockets=0$/m.test(noisy.out), `a failed proof must show the worker's own lines, got ${noisy.out}`);
  ok(!/secret-looking|words and more|app\[m1\]/.test(noisy.out), `a failed proof must print nothing else of the log, got ${noisy.out}`);
  // A caller who takes the machine during the proof has proven it, and is not disturbed.
  const taken = prove({ first: "suspended", after: "started", log: `${parkedLine}\n2026-02-01T00:00:09Z app[m1] sin [info] phone_inbound inbound_claim_seen after_ms=9`, wait: "2" });
  ok(taken.code === 0 && /has a caller/.test(taken.out), `a machine that got a caller must pass, got ${taken.code}: ${taken.out}`);

  // M3: whatever fails after the release began, no machine is left running.
  ok(/- name: Stop every machine when the deploy or its proof failed\n\s*if: \(failure\(\) \|\| cancelled\(\)\) && steps\.deploy\.outcome != 'skipped'\n/.test(job)
    && job.indexOf("Stop every machine when") > job.indexOf("Verify the new image parks"), "a last step must stop the machines after a failed or cancelled deploy, and never after a refusal");
  const cleanup = stepScript(job, "Stop every machine when the deploy or its proof failed") || "exit 9";
  const stop = ({ list = '[{"id":"m1","state":"started"},{"id":"m2","state":"suspended"},{"id":"m3","state":"destroyed"}]', log = parkedLine, fails = 0, watermark = "2026-01-01T00:00:00" }) => runScript(cleanup, {
    ...jq,
    sleep: "#!/usr/bin/env bash\n",
    flyctl: [
      "#!/usr/bin/env bash", 'echo "$*" >> "$STUB/calls"', 'case "$1 $2" in',
      `  "machine list") echo '${list}' ;;`,
      `  "machine stop") n=$(cat "$STUB/s" 2>/dev/null || echo 0); echo $((n+1)) > "$STUB/s"; [ "$n" -ge ${fails} ] ;;`,
      `  logs*) printf '%b\\n' ${JSON.stringify(log)} ;;`, "esac",
    ].join("\n"),
  }, { WATERMARK: watermark, APP: "stub-app" });
  const stopped = (r) => [...r.calls.matchAll(/machine stop (\w+) -a stub-app/g)].map((m) => m[1]).join(",");
  const both = stop({});
  ok(both.code === 0 && stopped(both) === "m1,m2", `every machine must be stopped, got ${both.code} ${stopped(both)}: ${both.out}`);
  const again = stop({ fails: 2 });
  ok(again.code === 0 && stopped(again) === "m1,m1,m1,m2", `a refused stop must be tried again, got ${again.code} ${stopped(again)}`);
  const cannot = stop({ fails: 99 });
  ok(cannot.code !== 0 && /could not stop m1/.test(cannot.out) && /m2/.test(stopped(cannot)), `a machine that cannot be stopped must be named, and the next one tried, got ${cannot.code}: ${cannot.out}`);
  const live = stop({ log: "2026-02-01T00:00:09Z app[m1] sin [info] phone_inbound inbound_claim_seen after_ms=9" });
  ok(live.code === 0 && stopped(live) === "", `a machine that got a caller since the release is never stopped, got ${stopped(live)}`);
  const before = stop({ log: "2025-12-01T00:00:09Z app[m1] sin [info] phone_inbound inbound_claim_seen after_ms=9" });
  ok(stopped(before) === "m1,m2", `a caller of the previous image does not spare it, got ${stopped(before)}`);
  const dark = stop({ list: "nonsense" });
  ok(dark.code !== 0 && /could not read the machines/.test(dark.out), `an unreadable list must be said, got ${dark.code}: ${dark.out}`);

  ok(none.code !== 0 && /has no machine/.test(none.out), `an app without a machine must fail the job, got ${none.code}: ${none.out}`);
  const blank = prove({ first: "suspended", after: "suspended", log: parkedLine, watermark: "" });
  ok(blank.code !== 0 && blank.calls === "", `an empty watermark must be refused before anything is touched, got ${blank.code}: ${blank.out}`);
}

if (failures.length) {
  console.error(`deploy-fly workflow contract FAILED (${failures.length}):`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log("deploy-fly workflow contract valid (three-app matrix, token isolation, policy-aware ALWAYS_ON verification on both voice apps; on-demand orchestration reconciliation start->verify->deploy->stop with fail-safe cleanup; OFF path byte-identical).");
