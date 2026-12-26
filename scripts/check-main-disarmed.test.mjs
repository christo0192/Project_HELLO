#!/usr/bin/env node
// Wiring test for scripts/check-main-disarmed.mjs — runs on EVERY PR.
//
// The gate it guards (`check-main-disarmed.mjs`) runs on the DEFAULT BRANCH
// ONLY: it fails `main` if `app/api/src/lib/phone-canary1/arming.ts` ever
// carries an ARMED Canary-1 constant, which is what a merge of the never-merged
// activation branch `canary1/arm` would do. That asymmetry is deliberate — the
// activation artifact's own PR must stay green, and a MERGE of it must turn
// `main` red — but it has a cost: on a pull request nothing evaluates the gate,
// so nothing would notice if it were unwired, deleted, or quietly made
// conditional.
//
// This file is the other half. It runs unconditionally on pull requests and
// proves the WIRING **without ever evaluating the armed assertion against the
// tree**. It never reads `arming.ts` for a verdict; it imports the gate's pure
// predicate and drives it with FIXTURES.
//
// The second assertion is the point of the whole file: a SEEDED-RED CONTROL on
// a fixture, running on every PR. The gate is proved to bite without anyone
// having to arm a branch to find out — a control that only fires during a real
// incident is not a control, it is a hope.
//
// Assertions 4-8 read `.github/workflows/quality.yml` as text (no YAML
// dependency is available here), locating each step block by its `run:` body
// and inspecting the SIBLING KEYS of that same list item — so a guard added or
// removed on the correct step is seen, and a lookalike string elsewhere in the
// file is not mistaken for one. Each block also carries the NAME OF THE JOB it
// belongs to, because a step moved into a different (or never-triggered) job
// would otherwise satisfy every assertion about the step itself.
//
// Assertion 7 is the one the rest depend on and nothing else in the repository
// makes: the gate's `if:` is only ever TRUE on a push to the default branch, so
// if `quality.yml`'s `on:` block loses that trigger the gate becomes
// permanently vacuous — every PR stays green, this wiring test stays green, and
// `main` is silently unguarded. That is the "a safety assertion that cannot
// fire when the guarded thing changes" class this lane keeps paying for, so the
// trigger is pinned here alongside the guard that reads it.
//
// Assertion 9 pins the OTHER half of the same control, and they are here
// because of an OBSERVED fact rather than a hypothetical one: queried
// 2026-08-24, `GET /repos/.../branches/main/protection` returns HTTP 404
// ("Branch not protected") and `GET .../rulesets` returns `[]`. There is NO
// branch protection and `quality` is NOT a required status check.
//
// So everything above proves only that the gate DETECTS. With nothing required,
// a red check is a report and not a veto: an accidental merge of the activation
// artifact is reported on the next push to `main` and was never blocked. The
// control that actually PREVENTS it cannot be a CI result at all — it has to be
// something GitHub itself refuses to merge, which is a DRAFT pull request.
//
// That makes the runbook's "open it as a draft" line a load-bearing control
// rather than advice, and a control written only in prose is one edit away from
// being softened by someone who does not know what it is holding. Assertions
// 9 reads `docs/runbooks/phone-canary1.md` as text and fails if the draft
// requirement, the exact artifact title, the auto-merge-off requirement, the
// observed absence of branch protection, or the statement of what the gate can
// and cannot do ever leaves the file. Each is pinned as an EXACT phrase: a
// loose regex over a 1,200-line document matches something somewhere and stops
// being a control — a seeded removal of the claim survived the regex form while
// this file was being written.
//
// CHECK_MAIN_DISARMED_WORKFLOW / CHECK_MAIN_DISARMED_RUNBOOK: optional path
// overrides for the workflow and runbook files, used only to drive this file's
// own red controls against mutated copies. They default to the real files, so
// CI — which never sets them — is unaffected.
//
// Dependency-free: node builtins only.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { ARMING_PATH, isCanary1Disarmed } from "./check-main-disarmed.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wfPath = process.env.CHECK_MAIN_DISARMED_WORKFLOW
  ? path.resolve(process.env.CHECK_MAIN_DISARMED_WORKFLOW)
  : path.join(root, ".github/workflows/quality.yml");
const runbookRel = "docs/runbooks/phone-canary1.md";
const runbookPath = process.env.CHECK_MAIN_DISARMED_RUNBOOK
  ? path.resolve(process.env.CHECK_MAIN_DISARMED_RUNBOOK)
  : path.join(root, runbookRel);

const failures = [];
const ok = (cond, msg) => { if (!cond) failures.push(msg); };

// ── 1-2. The predicate, on fixtures. Green control, then RED control. ─────
ok(isCanary1Disarmed("export const CANARY1_ARMED: boolean = false;") === true,
  "the disarmed literal must be recognised as disarmed — the gate would fail main forever otherwise");
ok(isCanary1Disarmed("export const CANARY1_ARMED: boolean = true;") === false,
  "SEEDED-RED CONTROL FAILED: the gate accepted an ARMED constant. It cannot catch a merge of "
  + "canary1/arm and must be repaired, not deleted.");

// ── 3. The path the gate reads is the file that actually exists ───────────
ok(existsSync(path.join(root, ARMING_PATH)),
  `ARMING_PATH names a file that does not exist: ${ARMING_PATH}. A gate pointed at a missing `
  + "file is not a gate — it would read as green on a tree with no arming constant at all.");

// ── Step-block parsing: locate a list item by its `run:` line ─────────────
// Anchored to the indentation of the `steps:` key, so a `- ` line inside a
// multi-line `run: |` body (deeper indent) can never be mistaken for a step.
const wf = readFileSync(wfPath, "utf8");
const wfLines = wf.split("\n");

function stepBlocks(lines) {
  const blocks = [];
  let itemIndent = null;
  let cur = null;
  let inJobs = false;
  let job = null;
  const indentOf = (l) => l.match(/^(\s*)/)[1].length;
  for (const line of lines) {
    // Job tracking: a job key is a two-space-indented mapping key under the
    // top-level `jobs:`. Recorded so a step can be attributed to the job that
    // actually runs it.
    if (/^jobs:\s*$/.test(line)) { inJobs = true; job = null; continue; }
    if (inJobs && /^\S/.test(line)) { inJobs = false; job = null; }
    if (inJobs) {
      const jobKey = line.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
      if (jobKey) {
        if (cur) { blocks.push(cur); cur = null; }
        itemIndent = null;
        job = jobKey[1];
      }
    }
    const stepsKey = line.match(/^(\s*)steps:\s*$/);
    if (stepsKey) {
      if (cur) { blocks.push(cur); cur = null; }
      itemIndent = stepsKey[1].length + 2;
      continue;
    }
    if (itemIndent === null) continue;
    if (line.trim() === "") { if (cur) cur.lines.push(line); continue; }
    const ind = indentOf(line);
    if (ind === itemIndent && /^\s*- \S/.test(line)) {
      if (cur) blocks.push(cur);
      // Normalise the "- " marker into a plain key line so sibling-key
      // matching below treats the first key like any other.
      cur = { job, lines: [" ".repeat(itemIndent + 2) + line.slice(itemIndent + 2)] };
      continue;
    }
    if (ind > itemIndent) { if (cur) cur.lines.push(line); continue; }
    if (cur) { blocks.push(cur); cur = null; }
    if (ind < itemIndent) itemIndent = null;
  }
  if (cur) blocks.push(cur);
  return blocks.map((b) => ({ job: b.job, text: b.lines.join("\n") }));
}

/** The value of a top-level sibling key of one step, or null when absent. */
function stepKey(block, key) {
  const m = block.text.match(new RegExp(`^\\s*${key}:[ \\t]*(.*)$`, "m"));
  return m ? m[1].trim() : null;
}

// Matched anywhere in the step's body rather than only on a single-line `run:`,
// because the gate step's `run:` is a multi-line block that asserts the gate's
// verdict LINE (see assertion 8). The negative lookahead is what keeps
// `check-main-disarmed.mjs` from also matching `check-main-disarmed.test.mjs`.
const blocks = stepBlocks(wfLines);
const gateBlocks = blocks.filter((b) => /node scripts\/check-main-disarmed\.mjs(?![\w.])/.test(b.text));
const wiringBlocks = blocks.filter((b) => /node scripts\/check-main-disarmed\.test\.mjs(?![\w.])/.test(b.text));

// ── 4. The gate is invoked at all ─────────────────────────────────────────
ok(gateBlocks.length === 1,
  `expected exactly one quality.yml step running \`node scripts/check-main-disarmed.mjs\` `
  + `(found ${gateBlocks.length}). Without it the default branch is unguarded.`);

// ── 5. Its `if:` is EXACTLY the push-to-main guard ────────────────────────
// Asserted as text, and asserted NOT to be any of the ways this guard rots:
// widened to always(), stubbed to true, or deleted so the gate runs on the
// activation artifact's own PR (which would make the artifact's PR red and the
// gate the obvious thing to delete).
const PUSH_TO_MAIN = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
if (gateBlocks.length === 1) {
  const guard = stepKey(gateBlocks[0], "if");
  ok(guard !== null,
    "the disarm gate step has NO `if:` guard — it would then run on every pull request, including "
    + "canary1/arm's own PR, turning a legitimate review branch red.");
  ok(guard === PUSH_TO_MAIN,
    `the disarm gate's guard must be exactly \`${PUSH_TO_MAIN}\`; found \`${guard}\`.`);
  ok(guard !== "always()" && !/\balways\(\)/.test(guard || ""),
    "the disarm gate's guard must not be always() — that runs it on pull requests too.");
  ok(guard !== "true" && guard !== "${{ true }}",
    "the disarm gate's guard must not be a stubbed-true condition.");
}

// ── 6. The wiring check itself is unconditional ───────────────────────────
// If THIS step could be made conditional, everything above could be switched
// off in one line without any check going red.
ok(wiringBlocks.length === 1,
  `expected exactly one quality.yml step running \`node scripts/check-main-disarmed.test.mjs\` `
  + `(found ${wiringBlocks.length}). Without it nothing on a pull request proves the gate is wired.`);
if (wiringBlocks.length === 1) {
  ok(stepKey(wiringBlocks[0], "if") === null,
    "the disarm-gate WIRING step must carry no `if:` guard — a conditional wiring check can be "
    + "switched off in one line, and then nothing on a PR proves the gate still exists.");
}

// ── 7. The TRIGGER that makes the gate's guard reachable at all ──────────
// The guard asserted in 5 is only ever true for `on: push: branches: [main]`.
// Delete or narrow that trigger and the gate never runs again: it is skipped on
// every pull request by design, so nothing goes red, this file stays green, and
// the default branch is unguarded. Nothing else in the repository reads
// `quality.yml`, so if it is not pinned here it is not pinned.
const onBlock = (() => {
  const start = wfLines.findIndex((l) => /^on:\s*$/.test(l));
  if (start === -1) return null;
  const rest = wfLines.slice(start + 1);
  const end = rest.findIndex((l) => /^\S/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
})();
ok(onBlock !== null,
  "quality.yml has no top-level `on:` block — the workflow's triggers cannot be verified, and the "
  + "disarm gate's push-to-main guard may never be reachable.");
if (onBlock !== null) {
  ok(/^\s*push:\s*$/m.test(onBlock),
    "quality.yml's `on:` block has no `push:` trigger. The disarm gate's `if:` tests "
    + "`github.event_name == 'push'`, so without it the gate is permanently skipped — green "
    + "everywhere, guarding nothing.");
  ok(/^\s*branches:\s*\[[^\]]*\bmain\b[^\]]*\]\s*$/m.test(onBlock)
    || /^\s*-\s*main\s*$/m.test(onBlock),
    "quality.yml's push trigger does not include `main`. The disarm gate's `if:` tests "
    + "`github.ref == 'refs/heads/main'`, so the gate would never run on the branch it exists to "
    + "guard.");
}

// ── 8. The gate lives in the unconditional `node` job, feeding `quality` ─
// A step moved into a different job — or into one that never runs for this
// event — satisfies every assertion about the step itself while evaluating
// nothing. And a gate module that declines to run its assertion exits 0 too, so
// the exit code alone cannot distinguish a pass from a no-op: the step must
// require the verdict line.
const GATE_JOB = "node";
const nodeJob = wf.match(/^  node:\n([\s\S]*?)(?=^  [\w-]+:|$(?![\s\S]))/m)?.[1] ?? "";
const qualityJob = wf.match(/^  quality:\n([\s\S]*)/m)?.[1] ?? "";
ok(!/^    if:/m.test(nodeJob) && /^    needs: scope$/m.test(nodeJob),
  "the node job must run unconditionally after scope");
ok(/^    needs: \[scope, node, web, voice-worker, voice-rigs, voice-r1, voice-shards, voice-collect, voice-union, r1-watch, hiku-brain, accent-scorer\]$/m.test(qualityJob)
  && /^    if: always\(\)$/m.test(qualityJob)
  && qualityJob.includes('NODE_RESULT: ${{ needs.node.result }}')
  && qualityJob.includes('test "$NODE_RESULT" = success'),
  "quality must always require the node job (including the disarm gate) to succeed");
const GATE_VERDICT = "main disarmed OK";
if (gateBlocks.length === 1) {
  ok(gateBlocks[0].job === GATE_JOB,
    `the disarm gate step must live in the \`${GATE_JOB}\` job; found `
    + `\`${gateBlocks[0].job}\`. A step in another job can be skipped, gated or never triggered `
    + "while every assertion about the step itself still passes.");
  ok(gateBlocks[0].text.includes(GATE_VERDICT),
    `the disarm gate step must assert the gate's verdict line (\`${GATE_VERDICT}\`). Exit code 0 `
    + "is also what a module that evaluated NOTHING returns, so the exit code alone is not "
    + "evidence that the gate ran.");
}
if (wiringBlocks.length === 1) {
  ok(wiringBlocks[0].job === GATE_JOB,
    `the disarm-gate WIRING step must live in the \`${GATE_JOB}\` job; found `
    + `\`${wiringBlocks[0].job}\`.`);
}

// ── 9. The artifact is opened as a DRAFT, and the runbook still says so ───
// The pre-merge control, pinned so it cannot be softened back into advice. Each
// phrase carries the reason it is required, because a bare "string must be
// present" assertion teaches the next editor nothing about what they are about
// to delete.
ok(existsSync(runbookPath),
  `${runbookRel} is missing. The activation artifact's pre-merge control — that it is opened as a `
  + "DRAFT pull request — is written there and nowhere else.");

const ARTIFACT_TITLE = "ACTIVATION ARTIFACT — DO NOT MERGE";
if (existsSync(runbookPath)) {
  const rb = readFileSync(runbookPath, "utf8");
  const required = [
    ["gh pr create --draft",
      "the artifact must be OPENED as a draft. GitHub refuses to merge a draft PR outright, which "
      + "is the only pre-merge control that does not depend on a repository setting — and there is "
      + "no branch protection on this repository, so no CI result blocks a merge."],
    [ARTIFACT_TITLE,
      "the artifact's title must stay exactly `" + ARTIFACT_TITLE + "`. It is the one thing a "
      + "reviewer sees before clicking, on a PR whose whole purpose is never to be clicked."],
    ["Never mark it ready for review",
      "un-drafting the artifact removes the ONLY control that prevents its merge. Nothing reviews "
      + "it into anything; there is no state after draft."],
    ["auto-merge is **off**",
      "auto-merge must be explicitly confirmed off. This lane has already been bitten once by an "
      + "auto-merge dropping a gate."],
    ["no branch protection",
      "the runbook must record the OBSERVED absence of branch protection. Without it a reader "
      + "assumes a red `quality` blocks the merge, which is exactly the false belief that makes "
      + "the draft requirement look optional."],
    // ── 10. What the GATE cannot do — the honest half ──────────────────
    // Pinned as two EXACT sentences rather than as a loose "detect…cannot
    // prevent" regex. A regex spread over a 1,200-line document matches
    // something somewhere and quietly stops being a control: while writing this
    // file, a seeded mutation that removed the claim still passed the regex
    // form. Exact phrases fail when the phrase goes, which is the only thing
    // this assertion is for.
    ["**The gate still DETECTS.**",
      "the runbook must keep saying that the default-branch gate DETECTS an accidental merge of "
      + "the activation artifact — that half is real and needs no repository setting."],
    ["**The gate CANNOT PREVENT.**",
      "the runbook must keep saying that the gate CANNOT PREVENT that merge. With no required "
      + "status check a red `quality` is a report, not a veto. Delete this sentence and the gate "
      + "reads as a door lock when it is a smoke alarm — and the draft requirement, which is the "
      + "actual door lock, starts to look like belt-and-braces."],
  ];
  for (const [needle, why] of required) {
    ok(rb.includes(needle),
      `${runbookRel} no longer contains \`${needle}\`. ${why}`);
  }

}

if (failures.length) {
  console.error(`main-disarmed gate wiring FAILED (${failures.length}):`);
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
console.log(
  "main-disarmed gate wiring OK (predicate green + seeded-red on fixtures; "
  + `${ARMING_PATH} present; quality.yml triggers on push to main, runs the gate in the `
  + `\`${GATE_JOB}\` job under \`${PUSH_TO_MAIN}\` asserting \`${GATE_VERDICT}\`, `
  + `and runs the wiring check unconditionally; ${runbookRel} still requires the activation `
  + `artifact to be a DRAFT PR titled \`${ARTIFACT_TITLE}\` with auto-merge off, and still says `
  + "the gate detects an accidental merge but cannot prevent one).",
);
