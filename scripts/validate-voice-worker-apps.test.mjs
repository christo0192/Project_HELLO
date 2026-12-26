#!/usr/bin/env node
// Tests for validate-voice-worker-apps.mjs: the REAL configs must pass, and a
// battery of synthetic negative controls must each be rejected. Each fixture
// lives in its own mkdtemp directory (isolated; never asserts over a shared
// namespace) and is run through the validator as a subprocess.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const validator = path.join(here, "validate-voice-worker-apps.mjs");

const failures = [];
const ok = (cond, msg) => { if (!cond) failures.push(msg); };

function run(dir) {
  const r = spawnSync(process.execPath, [validator, dir], { encoding: "utf8" });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}
function run2(voiceDir, apiDir) {
  const r = spawnSync(process.execPath, [validator, voiceDir, apiDir], { encoding: "utf8" });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

// 1. The real configs must pass (no dir arg → defaults to app/voice-livekit +
//    the real app/api). Since the §6 canary flip the API names the worker, so
//    the surfaced state is names_agree — worker-named / API-dispatching. (The
//    pre-flip pin here was api_silent_pre_canary; asserting the CURRENT posture
//    keeps this test truthful on the branch that runs it.)
{
  const r = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  ok(r.status === 0, `real voice worker configs must pass, got:\n${out}`);
  ok(/phone_agent_name_state=names_agree/.test(out),
    "real configs must SURFACE the worker<->API name agreement as a stable code");
  ok(/worker_regions_approved=sin/.test(out),
    "real configs must SURFACE the approved worker region allowlist as a stable code");
  ok(/region_configs_checked=fly\.toml,fly\.phone\.toml,app\/api\/fly\.toml/.test(out),
    "the region contract must cover ALL THREE Fly app configs, and say which it checked");
  ok(/region_configs_checked=[^\n]*app\/accent-scorer\/fly\.toml/.test(out),
    "the region contract must also cover the accent scorer's Fly config (M060)");
}

const GOOD_BROWSER = `app = "project-hello-voice"
primary_region = "sin"

[build]
  dockerfile = "Dockerfile"

[env]
  COMPANY_NAME = "Interview Kickstart"

[[vm]]
  cpus = 1
`;
// C9-1 (M009 PR-C): the phone app now REQUIRES kill_timeout and
// PHONE_DRAIN_TIMEOUT_SEC (the SDK drain budget), so the clean fixture carries
// the shipped defaults. Kill-timeout fixtures below REPLACE this line.
const GOOD_PHONE = `app = "project-hello-phone-voice"
primary_region = "sin"
kill_timeout = 300

[build]
  dockerfile = "Dockerfile"

[env]
  COMPANY_NAME = "Interview Kickstart"
  PHONE_AGENT_NAME = "phone-screener"
  PHONE_DRAIN_TIMEOUT_SEC = "90"

[[vm]]
  cpus = 1
`;

// M019: the named, orchestrated browser posture BROWSER_PER_MACHINE_AGENT_NAME
// requires (the shipped fly.toml has it).
const NAMED_BROWSER = GOOD_BROWSER.replace("[env]\n",
  '[env]\n  BROWSER_AGENT_NAME = "browser-screener"\n  WORKER_ORCHESTRATION = "worker"\n');
const withBrowserPerMachine = (browser, line) => browser.replace("[env]\n", `[env]\n  ${line}\n`);

function fixture(browser, phone) {
  const dir = mkdtempSync(path.join(tmpdir(), "voice-apps-"));
  if (browser !== null) writeFileSync(path.join(dir, "fly.toml"), browser);
  if (phone !== null) writeFileSync(path.join(dir, "fly.phone.toml"), phone);
  return dir;
}

// Positive control: a clean synthetic pair passes.
{
  const dir = fixture(GOOD_BROWSER, GOOD_PHONE);
  const r = run(dir);
  ok(r.code === 0, `clean synthetic pair should pass: ${r.out}`);
  rmSync(dir, { recursive: true, force: true });
}

// Negative controls — each must be rejected (non-zero exit).
const NEG = [
  ["browser names itself (would stop auto-dispatch)", GOOD_BROWSER.replace("[env]\n", '[env]\n  PHONE_AGENT_NAME = "oops"\n'), GOOD_PHONE],
  ["phone worker unnamed (empty)", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_AGENT_NAME = "phone-screener"', 'PHONE_AGENT_NAME = ""')],
  ["phone worker missing PHONE_AGENT_NAME", GOOD_BROWSER, GOOD_PHONE.replace('  PHONE_AGENT_NAME = "phone-screener"\n', "")],
  ["wrong browser app name", GOOD_BROWSER.replace("project-hello-voice", "project-hello-somethingelse"), GOOD_PHONE],
  ["wrong phone app name", GOOD_BROWSER, GOOD_PHONE.replace("project-hello-phone-voice", "project-hello-voice")],
  ["phone declares a public http_service", GOOD_BROWSER, GOOD_PHONE + '\n[http_service]\n  internal_port = 8080\n'],
  ["phone declares [[services]]", GOOD_BROWSER, GOOD_PHONE + '\n[[services]]\n  internal_port = 8080\n'],
  ["baked LIVEKIT_API_SECRET", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  LIVEKIT_API_SECRET = "sk_live_abc"\n')],
  ["baked SUPABASE_SERVICE_ROLE_KEY", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  SUPABASE_SERVICE_ROLE_KEY = "eyJ.secret"\n')],
  ["SIP trunk value baked", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  SIP_TRUNK_ID = "trunk-9998887776"\n')],
  ["PHONE_AGENT_NAME is a phone number", GOOD_BROWSER, GOOD_PHONE.replace('"phone-screener"', '"919876543210"')],
  ["missing phone config entirely", GOOD_BROWSER, null],
  // L-1: a REAL-shaped SIP trunk id has no 7+ digit run — the old value regex
  // missed it. The exact-key guard must reject it regardless of value shape.
  ["baked PHONE_SIP_TRUNK_ID (ST_ format, no digit run)", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_SIP_TRUNK_ID = "ST_a1b2c3d4e5f6"\n')],
  ["baked a future *_TRUNK_* key (arn value)", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  MY_TRUNK_ARN = "arn:aws:chime:trunk/abc"\n')],
  // ── PR104 region contract. The phone worker regressing to the deprecated
  // `bom` is the exact release failure this contract exists to prevent, so it
  // gets its own control in BOTH configs — the browser worker shares the image
  // and the same creation-time trap.
  ["phone worker regresses to deprecated bom", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "bom"')],
  ["browser worker regresses to deprecated bom", GOOD_BROWSER.replace('primary_region = "sin"', 'primary_region = "bom"'), GOOD_PHONE],
  ["both workers on deprecated bom", GOOD_BROWSER.replace('primary_region = "sin"', 'primary_region = "bom"'), GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "bom"')],
  // Allowlist, not denylist: a region that is merely absent from the approved
  // list must be rejected too, or the next region Fly deprecates sails through.
  ["phone worker on an unapproved (not-yet-deprecated) region", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "iad"')],
  ["browser worker on an unapproved region", GOOD_BROWSER.replace('primary_region = "sin"', 'primary_region = "fra"'), GOOD_PHONE],
  // Absence is not a pass: without primary_region Fly places new machines by
  // deploy-host proximity, so "not stated" must not equal "stated correctly".
  ["phone worker omits primary_region entirely", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"\n', "")],
  ["browser worker omits primary_region entirely", GOOD_BROWSER.replace('primary_region = "sin"\n', ""), GOOD_PHONE],
  // Fly matches the region code literally; a padded/upper-case value would not
  // resolve, and must not be laundered into "sin" by a lenient comparison.
  ["phone worker region is padded", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = " sin "')],
  ["phone worker region is upper-case", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "SIN"')],
  // A deprecated region must stay rejected even when its case is varied — the
  // evasion a case-sensitive denylist would miss.
  ["phone worker on upper-case BOM", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "BOM"')],
  // L-3: the scanner reads the FIRST match, so a good value followed by a bad
  // one would validate on the good one. Invalid TOML that flyctl would reject
  // outright — but a checker must never be the thing that calls it fine.
  ["phone worker declares primary_region twice (sin then bom)", GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "sin"\nprimary_region = "bom"')],
  ["browser worker declares primary_region twice (sin then bom)", GOOD_BROWSER.replace('primary_region = "sin"', 'primary_region = "sin"\nprimary_region = "bom"'), GOOD_PHONE],
  ["phone worker declares the app key twice", GOOD_BROWSER, GOOD_PHONE.replace('app = "project-hello-phone-voice"', 'app = "project-hello-phone-voice"\napp = "project-hello-voice"')],
  // ── E2 (M009): per-machine registration flag + kill_timeout ─────────────
  ["browser carries PHONE_PER_MACHINE_AGENT_NAME", GOOD_BROWSER.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "true"\n'), GOOD_PHONE],
  ["browser carries PHONE_PER_MACHINE_AGENT_NAME even as false", GOOD_BROWSER.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "false"\n'), GOOD_PHONE],
  ["phone PHONE_PER_MACHINE_AGENT_NAME is not exactly true (TRUE)", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "TRUE"\n')],
  ["phone PHONE_PER_MACHINE_AGENT_NAME is 1", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "1"\n')],
  ["phone PHONE_PER_MACHINE_AGENT_NAME is empty", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = ""\n')],
  // ── R1 (PR-LK-liveness): the opt-ins that must never ship in a fly.toml ──
  ["browser sets R1_READINESS_HOST (live Cloud lane would change)", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_READINESS_HOST = "on"\n'), GOOD_PHONE],
  ["browser sets R1_READINESS_HOST even as off", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_READINESS_HOST = "off"\n'), GOOD_PHONE],
  ["phone sets R1_READINESS_HOST", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_READINESS_HOST = "on"\n')],
  // ── R1 interview recording: capability flags are Fly secrets, the R2 credential is the API's ──
  ["browser sets R1_RECORDING in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_RECORDING = "on"\n'), GOOD_PHONE],
  ["browser sets R1_RECORDING even as off", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_RECORDING = "off"\n'), GOOD_PHONE],
  ["browser sets R1_VIDEO_RECORDING in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_VIDEO_RECORDING = "on"\n'), GOOD_PHONE],
  ["browser sets R1_VIDEO_RECORDING even as off", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_VIDEO_RECORDING = "off"\n'), GOOD_PHONE],
  // R1 voices (owner decision 2026-10-30): Fly secrets only, so the v3 rollback is never shadowed.
  ["browser sets R1_TTS_PROFILE in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_TTS_PROFILE = "v4"\n'), GOOD_PHONE],
  ["browser sets R1_TTS_PROFILE even as the v3 rollback", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_TTS_PROFILE = "v3"\n'), GOOD_PHONE],
  ["browser sets R1_TTS_INTERVIEWER_VOICE in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_TTS_INTERVIEWER_VOICE = "simran_en_customer"\n'), GOOD_PHONE],
  ["browser sets R1_TTS_LEARNER_VOICE in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_TTS_LEARNER_VOICE = "zarina_en_conversation"\n'), GOOD_PHONE],
  ["browser sets R1_STT_MODEL in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_STT_MODEL = "saaras:v4"\n'), GOOD_PHONE],
  ["browser sets R1_STT_MODEL even empty", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_STT_MODEL = ""\n'), GOOD_PHONE],
  ["phone sets R1_TTS_PROFILE", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_TTS_PROFILE = "v4"\n')],
  ["phone sets R1_STT_MODEL", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_STT_MODEL = "saaras:v4"\n')],
  // M034 S08: the Meet channel's worker flag is a Fly secret only, never [env] on either app.
  ["browser sets R1_MEET_VOICE_ENABLED in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_MEET_VOICE_ENABLED = "1"\n'), GOOD_PHONE],
  ["phone sets R1_MEET_VOICE_ENABLED", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_MEET_VOICE_ENABLED = "1"\n')],
  // M037: the staged role-play's mode switch is a Fly secret only, on both apps; residency fits a staged call.
  ["browser sets R1_STAGED_ROLEPLAY in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_STAGED_ROLEPLAY = "1"\n'), GOOD_PHONE],
  ["browser sets R1_STAGED_ROLEPLAY even as off", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_STAGED_ROLEPLAY = "0"\n'), GOOD_PHONE],
  ["phone sets R1_STAGED_ROLEPLAY", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_STAGED_ROLEPLAY = "1"\n')],
  ["browser residency at the legacy 2160 (a staged start refuses)", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = "2160"\n'), GOOD_PHONE],
  ["browser residency one second short of 2460", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = "2459"\n'), GOOD_PHONE],
  ["browser residency not a whole number", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = "2460.5"\n'), GOOD_PHONE],
  ["browser residency not a number", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = "long"\n'), GOOD_PHONE],
  // A bare TOML value (not a double-quoted string) is still an [env] value Fly ships: refused the same way.
  ["browser sets R1_STAGED_ROLEPLAY as a bare number", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_STAGED_ROLEPLAY = 1\n'), GOOD_PHONE],
  ["browser sets R1_STAGED_ROLEPLAY as a literal string", GOOD_BROWSER.replace("[env]\n", "[env]\n  R1_STAGED_ROLEPLAY = '1'\n"), GOOD_PHONE],
  ["browser residency as a bare number at the legacy 2160", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = 2160\n'), GOOD_PHONE],
  ["browser sets R1_VIDEO_X264_PRESET in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_VIDEO_X264_PRESET = "veryfast"\n'), GOOD_PHONE],
  ["browser sets R1_VIDEO_X264_PRESET even at its default", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_VIDEO_X264_PRESET = "superfast"\n'), GOOD_PHONE],
  ["phone sets R1_VIDEO_X264_PRESET", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_VIDEO_X264_PRESET = "superfast"\n')],
  ["browser sets R1_RECORDER_KEEP_PAUSES in fly.toml", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_RECORDER_KEEP_PAUSES = "1"\n'), GOOD_PHONE],
  ["phone sets R1_RECORDER_KEEP_PAUSES", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_RECORDER_KEEP_PAUSES = "1"\n')],
  ["phone sets R1_RECORDING", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_RECORDING = "on"\n')],
  ["phone sets R1_VIDEO_RECORDING", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_VIDEO_RECORDING = "on"\n')],
  ["browser bakes the R2 access key id", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_RECORDING_S3_ACCESS_KEY_ID = "AKIAFAKEFAKEFAKEFAKE"\n'), GOOD_PHONE],
  ["browser bakes the R2 secret access key", GOOD_BROWSER.replace("[env]\n", '[env]\n  R1_RECORDING_S3_SECRET_ACCESS_KEY = "fake-secret-value"\n'), GOOD_PHONE],
  ["phone bakes the R2 access key id", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_RECORDING_S3_ACCESS_KEY_ID = "AKIAFAKEFAKEFAKEFAKE"\n')],
  ["phone bakes the R2 secret access key", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  R1_RECORDING_S3_SECRET_ACCESS_KEY = "fake-secret-value"\n')],
  ["browser sets BROWSER_WORKER_ONE_JOB", GOOD_BROWSER.replace("[env]\n", '[env]\n  BROWSER_WORKER_ONE_JOB = "on"\n'), GOOD_PHONE],
  ["phone sets BROWSER_WORKER_ONE_JOB", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  BROWSER_WORKER_ONE_JOB = "on"\n')],
  ["phone kill_timeout below the 90 s drain floor", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 5\n')],
  ["phone kill_timeout above Fly's 300 s max", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 301\n')],
  ["phone kill_timeout quoted / not a bare integer", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = "300s"\n')],
  ["phone kill_timeout declared twice", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 300\nkill_timeout = 5\n')],
  ["phone kill_timeout nested in a table", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', "").replace("[[vm]]\n", "[[vm]]\n  kill_timeout = 300\n")],
  // ── C9-1 (M009 PR-C): the SDK drain budget ──────────────────────────────
  //   PHONE_DRAIN_TIMEOUT_SEC + 2 x PHONE_SHUTDOWN_PROCESS_TIMEOUT + 30 <= kill_timeout
  ["phone kill_timeout absent (the drain budget has nothing to fit in)", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', "")],
  ["phone kill_timeout = 240 cannot hold 90 + 2 x 90 + 30 = 300", GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 240\n')],
  ["phone drain = 120 with kill_timeout 300 (120 + 180 + 30 = 330)", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "120"')],
  ["phone PHONE_DRAIN_TIMEOUT_SEC absent (SDK default 1800 s)", GOOD_BROWSER, GOOD_PHONE.replace('  PHONE_DRAIN_TIMEOUT_SEC = "90"\n', "")],
  ["phone PHONE_DRAIN_TIMEOUT_SEC below the 30 s clamp", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "20"')],
  ["phone PHONE_DRAIN_TIMEOUT_SEC not a whole number", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "90s"')],
  ["phone PHONE_SHUTDOWN_PROCESS_TIMEOUT = 120 overflows the budget (90 + 240 + 30)", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "90"\n  PHONE_SHUTDOWN_PROCESS_TIMEOUT = "120"')],
  ["phone PHONE_SHUTDOWN_PROCESS_TIMEOUT outside the worker clamp", GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "90"\n  PHONE_SHUTDOWN_PROCESS_TIMEOUT = "5"')],
  ["browser carries PHONE_DRAIN_TIMEOUT_SEC", GOOD_BROWSER.replace("[env]\n", '[env]\n  PHONE_DRAIN_TIMEOUT_SEC = "90"\n'), GOOD_PHONE],
  // ── M019: per-machine BROWSER registration flag ─────────────────────────
  // fly.toml: absent or exactly "true" (the worker reads only that literal).
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is TRUE", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "TRUE"'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is 1", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "1"'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is on", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "on"'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is padded", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = " true"'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is empty", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = ""'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is false (absent is the off state)", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "false"'), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME is an unquoted TOML boolean", withBrowserPerMachine(NAMED_BROWSER, "BROWSER_PER_MACHINE_AGENT_NAME = true"), GOOD_PHONE],
  ["browser BROWSER_PER_MACHINE_AGENT_NAME declared twice", withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "true"\n  BROWSER_PER_MACHINE_AGENT_NAME = "false"'), GOOD_PHONE],
  // "true" without the named, orchestrated posture would be silently inert.
  ["browser per-machine flag with no BROWSER_AGENT_NAME", withBrowserPerMachine(GOOD_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "true"\n  WORKER_ORCHESTRATION = "worker"'), GOOD_PHONE],
  ["browser per-machine flag with an empty BROWSER_AGENT_NAME", withBrowserPerMachine(NAMED_BROWSER.replace('BROWSER_AGENT_NAME = "browser-screener"', 'BROWSER_AGENT_NAME = ""'), 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE],
  ["browser per-machine flag without orchestration", withBrowserPerMachine(NAMED_BROWSER.replace('  WORKER_ORCHESTRATION = "worker"\n', ""), 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE],
  ["browser per-machine flag with a 65-character base (API rejects the composed name)", withBrowserPerMachine(NAMED_BROWSER.replace('"browser-screener"', `"${"b".repeat(65)}"`), 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE],
  ["browser per-machine flag with a dotted base", withBrowserPerMachine(NAMED_BROWSER.replace('"browser-screener"', '"browser.screener"'), 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE],
  // fly.phone.toml: never, in any form.
  ["phone carries BROWSER_PER_MACHINE_AGENT_NAME", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  BROWSER_PER_MACHINE_AGENT_NAME = "true"\n')],
  ["phone carries BROWSER_PER_MACHINE_AGENT_NAME even as false", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  BROWSER_PER_MACHINE_AGENT_NAME = "false"\n')],
  ["phone carries BROWSER_PER_MACHINE_AGENT_NAME unquoted", GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", "[env]\n  BROWSER_PER_MACHINE_AGENT_NAME = true\n")],
];
for (const [label, browser, phone] of NEG) {
  const dir = fixture(browser, phone);
  const r = run(dir);
  ok(r.code !== 0, `negative control should FAIL but passed: ${label}`);
  rmSync(dir, { recursive: true, force: true });
}

// ── M037: residency positives, and the SHIPPED value ─────────────────────
{
  for (const value of ["2460", "3600"]) {
    const dir = fixture(GOOD_BROWSER.replace("[env]\n", `[env]\n  R1_SESSION_MAX_RESIDENCY_SEC = "${value}"\n`), GOOD_PHONE);
    const r = run(dir);
    ok(r.code === 0 && new RegExp(`r1_session_max_residency_sec=${value}`).test(r.out),
      `residency ${value} must PASS and be surfaced: ${r.out}`);
    rmSync(dir, { recursive: true, force: true });
  }
  const shipped = readFileSync(path.join(here, "..", "app/voice-livekit/fly.toml"), "utf8");
  ok(/^  R1_SESSION_MAX_RESIDENCY_SEC = "2460"\r?$/m.test(shipped),
    'the SHIPPED fly.toml must set R1_SESSION_MAX_RESIDENCY_SEC = "2460" (staged needs it; legacy clamps to 2160)');
  ok(!/^\s*R1_STAGED_ROLEPLAY/m.test(shipped), "the SHIPPED fly.toml must not set R1_STAGED_ROLEPLAY (a Fly secret)");
}

// ── E2 (M009) positive controls: the PR-B flag value and kill_timeout pass ──
{
  const POS = [
    ["phone PHONE_PER_MACHINE_AGENT_NAME = \"true\" (PR-B posture)",
      GOOD_BROWSER, GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "true"\n'), /phone_per_machine_agent_name=on/],
    ["phone kill_timeout = 300 (PR-A posture)",
      GOOD_BROWSER, GOOD_PHONE, /phone_per_machine_agent_name=off/],
    ["phone kill_timeout = 300 with a trailing comment",
      GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 300 # drain\n'), null],
    // C9-1 budget positives: exactly at the bound passes.
    ["phone drain 90 + 2 x 90 + 30 = 300 at kill_timeout 300 (shipped defaults)",
      GOOD_BROWSER, GOOD_PHONE, /phone_drain_timeout_sec=90/],
    ["phone drain 30 + 2 x 90 + 30 = 240 at kill_timeout 240",
      GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 240\n').replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "30"'), null],
    ["phone drain 120 fits once the shutdown grace is lowered (120 + 2 x 60 + 30 = 270)",
      GOOD_BROWSER, GOOD_PHONE.replace('PHONE_DRAIN_TIMEOUT_SEC = "90"', 'PHONE_DRAIN_TIMEOUT_SEC = "120"\n  PHONE_SHUTDOWN_PROCESS_TIMEOUT = "60"'), null],
    ["browser kill_timeout accepted",
      GOOD_BROWSER.replace('primary_region = "sin"\n', 'primary_region = "sin"\nkill_timeout = 30\n'), GOOD_PHONE, null],
  ];
  for (const [label, browser, phone, note] of POS) {
    const dir = fixture(browser, phone);
    const r = run(dir);
    ok(r.code === 0, `E2 positive control should PASS: ${label}\n${r.out}`);
    if (note) ok(note.test(r.out), `E2 positive control must surface ${note}: ${label}\n${r.out}`);
    rmSync(dir, { recursive: true, force: true });
  }
}
// ── M019 positive controls: the per-machine browser flag ──────────────────
{
  const POS = [
    ["browser BROWSER_PER_MACHINE_AGENT_NAME absent (the shipped, inert default)",
      NAMED_BROWSER, GOOD_PHONE, /browser_per_machine_agent_name=off/],
    ["browser BROWSER_PER_MACHINE_AGENT_NAME = \"true\" on the named, orchestrated posture",
      withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE,
      /browser_per_machine_agent_name=on/],
    ["browser per-machine flag with a 64-character base (the API's bound)",
      withBrowserPerMachine(NAMED_BROWSER.replace('"browser-screener"', `"${"b".repeat(64)}"`), 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'),
      GOOD_PHONE, /browser_per_machine_agent_name=on/],
    // Independent of the phone flag in both directions.
    ["browser flag on with the phone flag on",
      withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'),
      GOOD_PHONE.replace("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "true"\n'),
      /phone_per_machine_agent_name=on[\s\S]*browser_per_machine_agent_name=on/],
  ];
  for (const [label, browser, phone, note] of POS) {
    const dir = fixture(browser, phone);
    const r = run(dir);
    ok(r.code === 0, `M019 positive control should PASS: ${label}\n${r.out}`);
    ok(note.test(r.out), `M019 positive control must surface ${note}: ${label}\n${r.out}`);
    rmSync(dir, { recursive: true, force: true });
  }
  // Mutation isolation: a passing named fixture and one whose ONLY change is
  // "true" → "TRUE" must differ by EXACTLY the flag failure.
  const good = fixture(withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "true"'), GOOD_PHONE);
  const bad = fixture(withBrowserPerMachine(NAMED_BROWSER, 'BROWSER_PER_MACHINE_AGENT_NAME = "TRUE"'), GOOD_PHONE);
  const rg = run(good);
  const rb = run(bad);
  ok(rg.code === 0 && rb.code !== 0, `a single-character flag change must flip the verdict (good=${rg.code}, bad=${rb.code})`);
  ok(/voice worker app config contract FAILED \(1\)/.test(rb.out)
    && /BROWSER_PER_MACHINE_AGENT_NAME must be absent or exactly "true" \(got "TRUE"\)/.test(rb.out),
  `"TRUE" must produce EXACTLY the flag failure, naming the value, got:\n${rb.out}`);
  rmSync(good, { recursive: true, force: true });
  rmSync(bad, { recursive: true, force: true });
}
// The SHIPPED browser config turns the flag ON: R1 concurrency rollout step 2
// (docs/runbooks/r1-operations.md), after #378's API dispatches to reported
// per-machine names. Rolling it back (API flag off first) must update this
// expectation again.
{
  const r = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  ok(r.status === 0 && /browser_per_machine_agent_name=on/.test(out),
    `the shipped fly.toml must set BROWSER_PER_MACHINE_AGENT_NAME = "true" (rollout step 2), got:\n${out}`);
}
// The SHIPPED phone config: PR-B (M009 B6) flips the per-machine flag ON —
// only after PR-A's API that accepts and stores names is live — and PR-A's
// kill_timeout stays set. The shipped manifest must also pass the validator.
{
  const r = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  ok(r.status === 0, `the shipped voice-worker configs must validate, got:\n${out}`);
  ok(/phone_per_machine_agent_name=on/.test(out),
    `PR-B ships PHONE_PER_MACHINE_AGENT_NAME = "true" (flipped once the API stores names), got:\n${out}`);
  const phoneText = readFileSync(path.join(here, "..", "app/voice-livekit/fly.phone.toml"), "utf8");
  ok(/^kill_timeout = 300\r?$/m.test(phoneText),
    "fly.phone.toml must set a top-level kill_timeout = 300 so a stop drains a live call");
  // C9-1: the shipped drain bound, and the budget it must satisfy.
  ok(/^  PHONE_DRAIN_TIMEOUT_SEC = "90"\r?$/m.test(phoneText),
    "fly.phone.toml must set PHONE_DRAIN_TIMEOUT_SEC = \"90\" (C9-1 SDK drain bound)");
  ok(/phone_drain_timeout_sec=90/.test(out), `the validator must surface the shipped drain bound, got:\n${out}`);
  const browserText = readFileSync(path.join(here, "..", "app/voice-livekit/fly.toml"), "utf8");
  ok(!/PHONE_DRAIN_TIMEOUT_SEC/.test(browserText),
    "fly.toml (browser) must not carry PHONE_DRAIN_TIMEOUT_SEC (browser options stay byte-identical)");
}

// ── C9-1: the drain budget is EFFECTIVE, and its failure names the sum ────
{
  const mod = await import(pathToFileURL(validator).href);
  const B = mod.checkPhoneDrainBudget;
  ok(typeof B === "function", "validate-voice-worker-apps.mjs must export checkPhoneDrainBudget");
  if (typeof B === "function") {
    ok(B({ killTimeout: "300", drain: "90", shutdown: undefined }).length === 0,
      "defaults (90 + 2 x 90 + 30 = 300 <= 300) must pass");
    ok(B({ killTimeout: "240", drain: "90", shutdown: undefined }).some((p) => /= 300 > kill_timeout 240/.test(p)),
      "kill_timeout 240 must fail and name the 300 s requirement");
    ok(B({ killTimeout: "300", drain: "120", shutdown: undefined }).some((p) => /= 330 > kill_timeout 300/.test(p)),
      "drain 120 with kill_timeout 300 must fail and name the 330 s requirement");
    ok(B({ killTimeout: undefined, drain: "90", shutdown: undefined }).some((p) => /kill_timeout/.test(p)),
      "an absent kill_timeout must fail");
    ok(B({ killTimeout: "300", drain: undefined, shutdown: undefined }).some((p) => /1800/.test(p)),
      "an absent drain must fail and name the SDK's 1800 s default");
    ok(mod.PHONE_DRAIN_BUDGET_MARGIN_SEC === 30 && mod.PHONE_SHUTDOWN_PROCESS_TIMEOUT_DEFAULT_SEC === 90,
      "the budget constants must match agent.py (margin 30, shutdown default 90)");
  }
  // Mutation isolation: the ONLY difference is the kill_timeout, and the
  // failure is exactly one (the budget), so it cannot be attributed elsewhere.
  const bad = fixture(GOOD_BROWSER, GOOD_PHONE.replace('kill_timeout = 300\n', 'kill_timeout = 240\n'));
  const rb = run(bad);
  ok(rb.code !== 0 && /voice worker app config contract FAILED \(1\)/.test(rb.out) && /drain budget exceeds kill_timeout/.test(rb.out),
    `kill_timeout 240 must produce EXACTLY the drain-budget failure, got:\n${rb.out}`);
  rmSync(bad, { recursive: true, force: true });
}

// ── PR104: the region guard must be EFFECTIVE, not merely present ───────
// A negative control proves the validator rejects a bad region; these prove the
// guard is load-bearing — that the rejection comes from the region and nothing
// else, and that the failure names the region and its replacement so an operator
// is told what to write. A guard whose message does not identify the defect is
// how "bom" survived a review in the first place.
{
  const dir = fixture(GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "bom"'));
  const r = run(dir);
  ok(r.code !== 0, "deprecated-region fixture must fail");
  ok(/fly\.phone\.toml primary_region "bom" is DEPRECATED/.test(r.out),
    `the failure must name the offending config AND region, got:\n${r.out}`);
  ok(/use "sin"/.test(r.out), `the failure must name the replacement region, got:\n${r.out}`);
  ok(!/fly\.toml primary_region/.test(r.out.replace(/fly\.phone\.toml primary_region/g, "")),
    "only the offending config may be reported — a blanket region failure would hide which file is wrong");
  rmSync(dir, { recursive: true, force: true });
}
// Isolation of the mutation: the ONLY difference between the passing and the
// failing fixture is the region string, so the rejection cannot be attributed to
// anything else in the config.
{
  const good = fixture(GOOD_BROWSER, GOOD_PHONE);
  const bad = fixture(GOOD_BROWSER, GOOD_PHONE.replace('primary_region = "sin"', 'primary_region = "bom"'));
  const rg = run(good);
  const rb = run(bad);
  ok(rg.code === 0 && rb.code !== 0,
    `a single region character change must flip the verdict (good=${rg.code}, bad=${rb.code})`);
  ok(/voice worker app config contract FAILED \(1\)/.test(rb.out),
    `the region mutation must produce EXACTLY one failure, got:\n${rb.out}`);
  rmSync(good, { recursive: true, force: true });
  rmSync(bad, { recursive: true, force: true });
}
// The policy itself must be internally consistent, and must keep naming `bom`
// as deprecated: the cheapest way to "fix" a region failure is to allowlist the
// deprecated region, and that must be impossible rather than merely discouraged.
{
  const policy = await import(pathToFileURL(path.join(here, "fly-region-policy.mjs")).href);
  ok(policy.assertPolicyConsistent().length === 0,
    `the shipped region policy must be self-consistent: ${policy.assertPolicyConsistent().join("; ")}`);
  ok(policy.APPROVED_WORKER_REGIONS.includes("sin"), "sin must be an approved worker region");
  ok(!policy.APPROVED_WORKER_REGIONS.includes("bom"), "bom must never be an approved worker region");
  ok(Object.prototype.hasOwnProperty.call(policy.DEPRECATED_REGIONS, "bom"),
    "bom must stay recorded as deprecated — dropping the record is how the regression returns");
  ok(policy.DEPRECATED_REGIONS.bom.superseded_by === "sin", "the bom record must name sin as its replacement");

  // L-2: a REAL positive control on assertPolicyConsistent itself. The check
  // above can only ever run against a policy that passes, so on its own it
  // cannot tell "no problems" from "cannot report problems". These feed it
  // deliberately broken policies and require the SPECIFIC diagnosis — the
  // failure mode, not merely a non-empty array.
  const fires = (label, approved, deprecated, pattern) => {
    const problems = policy.assertPolicyConsistent(approved, deprecated);
    ok(problems.some((p) => pattern.test(p)),
      `assertPolicyConsistent must fire on ${label}, got: ${JSON.stringify(problems)}`);
  };
  fires("a deprecated region that is also allowlisted", ["sin", "bom"], policy.DEPRECATED_REGIONS,
    /bom is both APPROVED and DEPRECATED/);
  fires("bom dropped from the deprecated record", policy.APPROVED_WORKER_REGIONS, {},
    /bom must stay recorded as DEPRECATED/);
  fires("an empty allowlist", [], policy.DEPRECATED_REGIONS,
    /APPROVED_WORKER_REGIONS is empty/);
  fires("a non-region-code entry", ["singapore"], { bom: { superseded_by: "singapore" } },
    /is not a Fly region code/);
  fires("a deprecated region pointing at an unapproved replacement", ["sin"], { bom: { superseded_by: "xyz" } },
    /must name an APPROVED superseded_by region/);
  // …and must NOT fire on a well-formed alternative policy, or it would be
  // firing on everything rather than on contradictions.
  ok(policy.assertPolicyConsistent(["sin", "iad"], { bom: { superseded_by: "sin" } }).length === 0,
    "assertPolicyConsistent must accept a well-formed policy it did not ship with");

  const contradictory = policy.checkPrimaryRegion("probe", "bom");
  ok(contradictory.length === 1 && /DEPRECATED/.test(contradictory[0]),
    "checkPrimaryRegion must reject a deprecated region with a DEPRECATED verdict");
  ok(policy.checkPrimaryRegion("probe", "sin").length === 0, "checkPrimaryRegion must accept an approved region");
  ok(policy.checkPrimaryRegion("probe", null).length === 1, "checkPrimaryRegion must reject an ABSENT region");
}

// ── M-B: the region contract covers app/api/fly.toml too ────────────────
// The API app carries the identical creation-time trap. Sweeping two configs
// out of three is how a class survives a sweep, so the third is driven here
// through the same checker, in both directions.
{
  const API_FLY = (region) => `app = "project-hello-api"\nprimary_region = "${region}"\n\n[env]\n  NODE_ENV = "production"\n\n[http_service]\n  internal_port = 8787\n`;
  const withApiFly = (apiFly) => {
    const voice = mkdtempSync(path.join(tmpdir(), "voice-apps-v-"));
    writeFileSync(path.join(voice, "fly.toml"), GOOD_BROWSER);
    writeFileSync(path.join(voice, "fly.phone.toml"), GOOD_PHONE);
    const api = mkdtempSync(path.join(tmpdir(), "voice-apps-api-"));
    writeFileSync(path.join(api, ".env.example"), "PHONE_AGENT_NAME=\n");
    if (apiFly !== null) writeFileSync(path.join(api, "fly.toml"), apiFly);
    return { voice, api };
  };
  const drive = (apiFly) => {
    const { voice, api } = withApiFly(apiFly);
    const r = run2(voice, api);
    rmSync(voice, { recursive: true, force: true });
    rmSync(api, { recursive: true, force: true });
    return r;
  };
  const good = drive(API_FLY("sin"));
  ok(good.code === 0, `an API config on an approved region must PASS: ${good.out}`);
  ok(/region_configs_checked=fly\.toml,fly\.phone\.toml,app\/api\/fly\.toml/.test(good.out),
    "the API config must be named among the region-checked configs");
  const bad = drive(API_FLY("bom"));
  ok(bad.code !== 0, `an API config on the deprecated region must FAIL: ${bad.out}`);
  ok(/app\/api\/fly\.toml primary_region "bom" is DEPRECATED/.test(bad.out),
    `the failure must name app/api/fly.toml specifically, got:\n${bad.out}`);
  ok(/voice worker app config contract FAILED \(1\)/.test(bad.out),
    `the API region mutation must produce EXACTLY one failure, got:\n${bad.out}`);
  const unapproved = drive(API_FLY("iad"));
  ok(unapproved.code !== 0, "an API config on an unapproved region must FAIL");
  const dup = drive(`app = "project-hello-api"\nprimary_region = "sin"\nprimary_region = "bom"\n\n[env]\n  NODE_ENV = "production"\n`);
  ok(dup.code !== 0, "an API config declaring primary_region twice must FAIL");
  // M037: the API's staged switch is a Fly secret only (an [env] value would undo `fly secrets unset`).
  const API_FLY_ENV = (line) => API_FLY("sin").replace("[env]\n", `[env]\n  ${line}\n`);
  for (const line of ['R1_STAGED_ROLEPLAY_ENABLED = "true"', 'R1_STAGED_ROLEPLAY_ENABLED = "false"', 'R1_STAGED_ROLEPLAY = "1"',
    'R1_STAGED_ROLEPLAY_ENABLED = true', 'R1_STAGED_ROLEPLAY = 1']) {
    const staged = drive(API_FLY_ENV(line));
    ok(staged.code !== 0 && /app\/api\/fly\.toml must (?:leave|not set) R1_STAGED_ROLEPLAY/.test(staged.out),
      `an API config setting ${line} must FAIL and say why, got:\n${staged.out}`);
  }
  ok(drive(API_FLY_ENV('R1_ENABLED = "true"')).code === 0, "an unrelated API [env] key must still pass");
  ok(!/^\s*R1_STAGED_ROLEPLAY/m.test(readFileSync(path.join(here, "..", "app/api/fly.toml"), "utf8")),
    "the SHIPPED app/api/fly.toml must not set a staged switch");
  // The real repo's API config must actually be on the approved region — the
  // synthetic controls above would pass even if the shipped file were stale.
  const realApiFly = readFileSync(path.join(here, "..", "app/api/fly.toml"), "utf8");
  ok(/^primary_region = "sin"$/m.test(realApiFly),
    "the SHIPPED app/api/fly.toml must declare primary_region = \"sin\"");
  ok(!/^primary_region = "bom"$/m.test(realApiFly),
    "the SHIPPED app/api/fly.toml must not declare the deprecated region");
}

// ── H-1: worker <-> API dispatch-name agreement ─────────────────────────
// These drive BOTH the voice-livekit dir AND a synthetic API dir (argv[3]),
// so the agreement can be exercised in every state without touching real files.
function fixture2(browser, phone, apiEnvExample, apiFlyToml) {
  const voice = mkdtempSync(path.join(tmpdir(), "voice-apps-v-"));
  writeFileSync(path.join(voice, "fly.toml"), browser);
  writeFileSync(path.join(voice, "fly.phone.toml"), phone);
  const api = mkdtempSync(path.join(tmpdir(), "voice-apps-api-"));
  if (apiEnvExample !== null) writeFileSync(path.join(api, ".env.example"), apiEnvExample);
  if (apiFlyToml) writeFileSync(path.join(api, "fly.toml"), apiFlyToml);
  return { voice, api };
}
const PHONE_NAMED_DIFF = GOOD_PHONE.replace('"phone-screener"', '"totally-different-name"');
// The synthetic API config carries an approved primary_region because the real
// one must: the region contract covers all three Fly app configs (M-B), and a
// fixture that omitted it would be testing a file shape the validator rejects.
const API_FLY_WITH = (name) => `app = "project-hello-api"\nprimary_region = "sin"\n\n[env]\n  PHONE_AGENT_NAME = "${name}"\n\n[http_service]\n  internal_port = 8080\n  min_machines_running = 1\n`;

// Positive: the CURRENT state — worker named, API .env.example silent — passes
// AND surfaces the code (H-1 requires the pre-canary state be visible).
{
  const { voice, api } = fixture2(GOOD_BROWSER, GOOD_PHONE, "PHONE_AGENT_NAME=\n", null);
  const r = run2(voice, api);
  ok(r.code === 0, `api_silent_pre_canary must PASS: ${r.out}`);
  ok(/phone_agent_name_state=api_silent_pre_canary/.test(r.out), "api_silent_pre_canary must be surfaced");
  rmSync(voice, { recursive: true, force: true }); rmSync(api, { recursive: true, force: true });
}
// Positive: API names the SAME worker (canary-ready) — via .env.example.
{
  const { voice, api } = fixture2(GOOD_BROWSER, GOOD_PHONE, "PHONE_AGENT_NAME=phone-screener\n", null);
  const r = run2(voice, api);
  ok(r.code === 0, `names_agree (.env.example) must PASS: ${r.out}`);
  ok(/phone_agent_name_state=names_agree/.test(r.out), "names_agree must be surfaced");
  rmSync(voice, { recursive: true, force: true }); rmSync(api, { recursive: true, force: true });
}
// Positive: agreement asserted through the API fly.toml [env] AUTHORITY, even
// when .env.example is still silent (deploy authority wins).
{
  const { voice, api } = fixture2(GOOD_BROWSER, GOOD_PHONE, "PHONE_AGENT_NAME=\n", API_FLY_WITH("phone-screener"));
  const r = run2(voice, api);
  ok(r.code === 0, `names_agree via fly.toml authority must PASS: ${r.out}`);
  rmSync(voice, { recursive: true, force: true }); rmSync(api, { recursive: true, force: true });
}
// Negative controls — mismatched non-empty names, BOTH directions, and both API sources.
const AGREE_NEG = [
  ["mismatch: worker named, API .env.example names a DIFFERENT worker", GOOD_PHONE, "PHONE_AGENT_NAME=some-other-name\n", null],
  ["mismatch: worker named, API fly.toml AUTHORITY names a different worker", GOOD_PHONE, "PHONE_AGENT_NAME=phone-screener\n", API_FLY_WITH("wrong-name")],
  ["mismatch: worker named X, API named Y (both via .env.example)", PHONE_NAMED_DIFF, "PHONE_AGENT_NAME=phone-screener\n", null],
  ["other direction: API names a worker that is silent (worker empty)", GOOD_PHONE.replace('"phone-screener"', '""'), "PHONE_AGENT_NAME=phone-screener\n", null],
];
for (const [label, phone, apiEnv, apiFly] of AGREE_NEG) {
  const { voice, api } = fixture2(GOOD_BROWSER, phone, apiEnv, apiFly);
  const r = run2(voice, api);
  ok(r.code !== 0, `agreement negative control should FAIL but passed: ${label}\n${r.out}`);
  rmSync(voice, { recursive: true, force: true }); rmSync(api, { recursive: true, force: true });
}

// ── Orchestration posture (deliverable 2) ───────────────────────────────
// The invariant: an app declaring on-demand orchestration (WORKER_ORCHESTRATION
// = "worker") must be able to scale to zero (no always-on pin), and an always-on
// worker (OFF) must not be pinned to zero — the deploy gate's always-on proof
// depends on it staying up. Driven both as UNIT tests on the exported function
// (so each direction is isolated) and as end-to-end fixture rejections through
// the real validator subprocess (so the wiring is proven, not just the logic).
{
  const policy = await import(pathToFileURL(validator).href).catch(() => null);
  // validate-voice-worker-apps.mjs runs top-level code on import (it validates
  // the REAL configs), so import it only for its export by giving it a dir arg
  // is not possible; instead re-import the module and read the named export.
  // The module exports checkOrchestrationPosture without side effects that fail
  // on the real configs (they are valid), so this is safe.
  ok(policy && typeof policy.checkOrchestrationPosture === "function",
    "validate-voice-worker-apps.mjs must export checkOrchestrationPosture");
  if (policy && policy.checkOrchestrationPosture) {
    const P = policy.checkOrchestrationPosture;
    // ON + always-on pin ⇒ misconfig (min-1 defeats scale-to-zero).
    ok(P("fly.phone.toml", '[env]\n  WORKER_ORCHESTRATION = "worker"\n[[vm]]\n  min_machines_running = 1\n', true)
        .some((p) => /must scale to zero|min_machines_running/.test(p)),
      "ON + min_machines_running=1 must be rejected");
    // ON + auto_stop disabled ⇒ misconfig.
    ok(P("fly.phone.toml", '  WORKER_ORCHESTRATION = "worker"\n  auto_stop_machines = false\n', true)
        .some((p) => /auto_stop/.test(p)),
      "ON + auto_stop_machines=false must be rejected");
    // ON + can-reach-zero (no pin / explicit stop) ⇒ clean.
    ok(P("fly.phone.toml", '  WORKER_ORCHESTRATION = "worker"\n', true).length === 0,
      "ON with no always-on pin must PASS");
    ok(P("fly.phone.toml", '  WORKER_ORCHESTRATION = "worker"\n  min_machines_running = 0\n  auto_stop_machines = "stop"\n', true).length === 0,
      "ON pinned to zero / auto-stop must PASS");
    // OFF + scale-to-zero pin ⇒ misconfig (nothing starts it for the proof).
    ok(P("fly.toml", '  min_machines_running = 0\n', false)
        .some((p) => /always-on|min_machines_running = 0/.test(p)),
      "OFF + min_machines_running=0 must be rejected");
    ok(P("fly.toml", '  auto_stop_machines = true\n', false)
        .some((p) => /auto_stop|always-on/.test(p)),
      "OFF + auto_stop_machines=true must be rejected");
    // OFF + always-on (absent keys = Fly always-on default, or explicit min-1)
    // ⇒ clean. Silence must be a pass, or every current worker would fail.
    ok(P("fly.toml", '  COMPANY_NAME = "IK"\n', false).length === 0,
      "OFF with no scale-to-zero keys (always-on default) must PASS");
    ok(P("fly.toml", '  min_machines_running = 1\n', false).length === 0,
      "OFF + min_machines_running=1 (explicit always-on) must PASS");
  }
}
// End-to-end: a synthetic ON config pinned always-on must be REJECTED by the
// real validator subprocess (proves the check is wired, not only exported).
{
  const ON_PINNED_PHONE = GOOD_PHONE.replace("[[vm]]\n", '[[vm]]\n  min_machines_running = 1\n')
    .replace('PHONE_AGENT_NAME = "phone-screener"', 'PHONE_AGENT_NAME = "phone-screener"\n  WORKER_ORCHESTRATION = "worker"');
  const dir = fixture(GOOD_BROWSER, ON_PINNED_PHONE);
  const r = run(dir);
  ok(r.code !== 0, `an orchestration-ON config pinned always-on (min-1) must FAIL the validator: ${r.out}`);
  ok(/must scale to zero|min_machines_running/.test(r.out),
    `the posture failure must name the scale-to-zero conflict, got:\n${r.out}`);
  rmSync(dir, { recursive: true, force: true });
}
// End-to-end: an orchestration-ON config that CAN scale to zero passes.
{
  const ON_OK_PHONE = GOOD_PHONE.replace('PHONE_AGENT_NAME = "phone-screener"', 'PHONE_AGENT_NAME = "phone-screener"\n  WORKER_ORCHESTRATION = "worker"');
  const dir = fixture(GOOD_BROWSER, ON_OK_PHONE);
  const r = run(dir);
  ok(r.code === 0, `an orchestration-ON config with no always-on pin must PASS: ${r.out}`);
  ok(/orchestration_state=browser:off,phone:worker/.test(r.out),
    `the validator must SURFACE the per-app orchestration state, got:\n${r.out}`);
  rmSync(dir, { recursive: true, force: true });
}
// End-to-end: an OFF worker pinned to zero must be REJECTED (its always-on proof
// would fail closed with nothing to keep it up).
{
  const OFF_ZEROED_BROWSER = GOOD_BROWSER.replace("[[vm]]\n", '[[vm]]\n  min_machines_running = 0\n');
  const dir = fixture(OFF_ZEROED_BROWSER, GOOD_PHONE);
  const r = run(dir);
  ok(r.code !== 0, `an OFF worker pinned to zero must FAIL the validator: ${r.out}`);
  ok(/always-on|min_machines_running = 0/.test(r.out),
    `the OFF-zeroed failure must name the always-on-proof hazard, got:\n${r.out}`);
  rmSync(dir, { recursive: true, force: true });
}
// The SHIPPED configs must be posture-consistent AND currently OFF (the branch
// this task lands on keeps orchestration off until the owner activates).
{
  const r = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  ok(r.status === 0, `shipped configs must pass the posture check: ${out}`);
  // PLAN B ACTIVATION (2026-09-06): the phone lane ships orchestration ON
  // (fly.phone.toml WORKER_ORCHESTRATION="worker"). BROWSER ACTIVATION
  // (2026-09-06): the browser lane now also ships orchestration ON
  // (fly.toml WORKER_ORCHESTRATION="worker") + API BROWSER_AGENT_NAME set.
  // This pin is the deliberate activation friction — flipping a lane's posture
  // must update this expectation in the same reviewed PR.
  ok(/orchestration_state=browser:worker,phone:worker/.test(out),
    `the shipped configs must SURFACE both lanes on WORKER, got:\n${out}`);
}

// R1 owns a separate worker drain budget. It is enabled only on the browser
// app, but its declared values must still fit Fly's kill budget before launch.
{
  const mod = await import(pathToFileURL(validator).href);
  const R = mod.checkR1DrainBudget;
  ok(typeof R === "function", "validator must export checkR1DrainBudget");
  if (typeof R === "function") {
    ok(R({ killTimeout: "300", drain: "60", shutdown: "90" }).length === 0,
      "R1 60 + 2 x 90 + 30 = 270 fits kill_timeout 300");
    ok(R({ killTimeout: "240", drain: "60", shutdown: "90" }).some((p) => /exceeds kill_timeout/.test(p)),
      "R1 budget overflow must fail");
    ok(R({ killTimeout: "300", drain: undefined, shutdown: undefined }).length === 0,
      "absent R1 settings keep the dormant browser lane valid");
    ok(R({ killTimeout: undefined, drain: undefined, shutdown: undefined, mode: "off" }).length === 0,
      "a dormant browser app declares no kill_timeout and no R1 drain settings");
    for (const mode of ["r1_only", " r1_only "]) {
      ok(R({ killTimeout: undefined, drain: undefined, shutdown: undefined, mode })
        .some((p) => /requires kill_timeout/.test(p)),
      `mode ${JSON.stringify(mode)} must require kill_timeout plus both drain settings`);
      ok(R({ killTimeout: "300", drain: "60", shutdown: undefined, mode })
        .some((p) => /requires kill_timeout/.test(p)),
      `mode ${JSON.stringify(mode)} must require BOTH drain settings`);
      ok(R({ killTimeout: "300", drain: "60", shutdown: "90", mode }).length === 0,
        `mode ${JSON.stringify(mode)} with the full budget is valid`);
    }
    ok(R({ killTimeout: undefined, drain: undefined, shutdown: undefined, mode: "garbage" }).length === 0,
      "an unknown mode is not R1, so it demands nothing");
  }
}

// Rule 13 (M065): the inbound phone app equals the outbound one except the named list.
{
  const mod = await import(pathToFileURL(validator).href);
  const real = (name) => readFileSync(path.join(here, "../app/voice-livekit", name), "utf8").replace(/\r/g, "");
  const inbound = real("fly.phone-inbound.toml");
  const phone = real("fly.phone.toml");
  const check = (text, phoneText = phone, apiName) => mod.checkInboundConfig({ text, phoneText, apiName });
  const all = check(inbound);
  ok(all.length === 0, `the shipped inbound config must pass, got: ${all.join(" | ")}`);
  ok(check(inbound, phone, "phone-inbound").length === 0, "an API that names the inbound worker agrees");

  const out = spawnSync(process.execPath, [validator], { encoding: "utf8" });
  ok(/region_configs_checked=[^\n]*fly\.phone-inbound\.toml/.test(out.stderr), "the region rule must cover the inbound config");
  ok(/phone_inbound_agent_name_state=(api_silent|names_agree)/.test(out.stderr), "the inbound name state must be surfaced");

  const swap = (from, to) => { ok(inbound.includes(from), `fixture text is gone: ${from}`); return inbound.replace(from, to); };
  for (const [what, text, pattern] of [
    ["another app name", swap("project-hello-phone-inbound", "project-hello-phone-voice"), /app must be project-hello-phone-inbound/],
    ["another region", swap('primary_region = "sin"', 'primary_region = "ams"'), /top-level keys must equal/],
    ["a shorter kill_timeout", swap("kill_timeout = 300", "kill_timeout = 60"), /top-level keys must equal/],
    ["another machine size", swap("memory_mb = 2048", "memory_mb = 4096"), /\[\[vm\]\] must equal/],
    ["another build", swap('dockerfile = "Dockerfile"', 'dockerfile = "Other"'), /\[build\] must equal/],
    ["swap memory", swap("[build]", "swap_size_mb = 512\n\n[build]"), /top-level keys must equal/],
    ["a public service", `${inbound}\n[http_service]\n  internal_port = 8080\n`, /must not declare \[http_service\]/],
    ["agent.py as entry", swap('"phone_inbound_worker.py"', '"agent.py"'), /must start phone_inbound_worker\.py/],
    ["a machine that can never stay stopped", swap('policy = "on-failure"', 'policy = "always"'), /must restart on-failure/],
    ["Fly's own number of restarts", swap('  retries = 100\n', ""), /must restart on-failure/],
    ["few restarts", swap("retries = 100", "retries = 10"), /must restart on-failure/],
    ["no restart", swap('policy = "on-failure"', 'policy = "never"'), /must restart on-failure/],
    ["orchestration", swap("[env]\n", '[env]\n  WORKER_ORCHESTRATION = "worker"\n'), /must NOT set WORKER_ORCHESTRATION/],
    ["a per-machine name", swap("[env]\n", '[env]\n  PHONE_PER_MACHINE_AGENT_NAME = "true"\n'), /must NOT set PHONE_PER_MACHINE_AGENT_NAME/],
    ["inbound mode off", swap('PHONE_INBOUND_MODE = "true"', 'PHONE_INBOUND_MODE = "false"'), /PHONE_INBOUND_MODE has a value/],
    ["the outbound name", swap('PHONE_AGENT_NAME = "phone-inbound"', 'PHONE_AGENT_NAME = "phone-screener"'), /PHONE_AGENT_NAME has a value/],
    ["a screening value of its own", swap('SARVAM_TTS_VOICE = "simran"', 'SARVAM_TTS_VOICE = "other"'), /SARVAM_TTS_VOICE must be the same/],
    ["a key the outbound app lacks", swap("[env]\n", '[env]\n  PHONE_NEW_SWITCH = "on"\n'), /PHONE_NEW_SWITCH must be the same/],
    ["a bare value", swap('SARVAM_TTS_VOICE = "simran"', "SARVAM_TTS_VOICE = 1"), /cannot read: SARVAM_TTS_VOICE/],
  ]) {
    const got = check(text);
    ok(got.some((p) => pattern.test(p)), `the inbound config with ${what} must be refused, got: ${got.join(" | ")}`);
  }
  // The other direction: a setting changed on the outbound app only.
  ok(check(inbound, phone.replace('PHONE_TURN_MODE = "toolless"', 'PHONE_TURN_MODE = "tools"')).some((p) => /PHONE_TURN_MODE must be the same/.test(p)),
    "a setting changed only in fly.phone.toml must be refused");
  ok(check(inbound, phone, "phone-screener").some((p) => /phone_inbound_agent_name_mismatch/.test(p)),
    "an API that dispatches inbound calls to another name must be refused");

  // A secret or a public service in the inbound file is caught by the rules the three files share.
  const dir = fixture(GOOD_BROWSER, phone);
  writeFileSync(path.join(dir, "fly.phone-inbound.toml"), swap("[env]\n", '[env]\n  SARVAM_API_KEY = "x"\n  PHONE_SIP_TRUNK = "x"\n'));
  const bad = run(dir);
  ok(bad.code !== 0 && /fly\.phone-inbound\.toml must not bake secret env SARVAM_API_KEY/.test(bad.out)
    && /fly\.phone-inbound\.toml must not carry a SIP trunk key/.test(bad.out), `secrets in the inbound config must be refused, got:\n${bad.out}`);
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`validate-voice-worker-apps.test FAILED (${failures.length}):`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log(`validate-voice-worker-apps.test OK (real configs + ${NEG.length} negative + region/mutation + agreement + orchestration-posture controls).`);
