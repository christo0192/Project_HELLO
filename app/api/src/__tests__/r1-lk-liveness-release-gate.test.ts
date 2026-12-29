/**
 * PR-LK-liveness (R1, PR #345) — the RELEASE CONTRACT, asserted from the
 * repository itself.
 *
 * The round-3 gate review raised findings that no behavioural unit test can see:
 * what reaches CI, what the PR description may truthfully claim about the phone
 * lane, how a one-merge/three-deploy change is gated by hand, and the style of
 * the added production lines. Each block below fails when its claim stops being
 * true, so the PR description, the runbook and the code cannot drift apart:
 *
 *   1. CI wiring: the tests this PR adds exist, are collected by vitest, and the
 *      Quality, supabase-check and deploy-fly paths really execute what the PR
 *      relies on; the migration number is not duplicated (a rebase onto a main
 *      that gained its own 0118 turns red).
 *   2. Phone-shared RPCs: 0118 re-declares claim_voice_worker and
 *      reset_voice_worker as the 0112 text plus exactly one line; the opt-in
 *      defaults the PR description lists are the defaults the code ships; the
 *      phone-impact record (plan section 9) names exactly what agent.py does.
 *   3. The hand-run deploy gate: the runbook records the window, the pause, the
 *      zero checks and the recovery, and its claims about the workflow hold.
 *   4. Production line length (100 columns) and the wrapped host patterns that
 *      replaced two single-line regexes.
 *   5. The open S0-F3 observation is recorded where the code points at it.
 *
 * This file reads repository text only: no database, no network, no git.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { browserLiveKitEndpoint } from '../lib/livekit-endpoints.js';
import { LIVEKIT_HOST_RE } from '../routes/voice-worker.js';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (relative: string): string => lf(readFileSync(`${ROOT}${relative}`, 'utf8'));
const MIGRATIONS = 'app/supabase/migrations/';

const migrationFiles = (): string[] =>
  readdirSync(`${ROOT}${MIGRATIONS}`).filter((f) => f.endsWith('.sql')).sort();
/** Migration numbers (the 4-digit prefix) that more than one file claims, sorted. */
const duplicateMigrationNumbers = (files: string[]): string[] => {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const file of files) {
    const number = file.slice(0, 4);
    if (seen.has(number)) dupes.add(number);
    seen.add(number);
  }
  return [...dupes].sort();
};
const migrationNamed = (prefix: string): string => {
  const matches = migrationFiles().filter((f) => f.startsWith(`${prefix}_`));
  if (matches.length !== 1) throw new Error(`expected exactly one ${prefix}_ migration`);
  return matches[0];
};

const M0112 = read(`${MIGRATIONS}${migrationNamed('0112')}`);
const M0118 = read(`${MIGRATIONS}${migrationNamed('0118')}`);
const RUNBOOK = read('docs/runbooks/r1-operations.md');
const DEPLOY = read('.github/workflows/deploy-fly.yml');
const DRIFT_SCRIPT = read('scripts/verify-prod-function-drift.sh');

/** The test files this PR adds. Untracked until committed: `git commit -a` drops them. */
const NEW_TEST_FILES = [
  'app/api/src/__tests__/r1-0118-prod-drift-check.test.ts',
  'app/api/src/__tests__/r1-lk-liveness-release-gate.test.ts',
] as const;

/** Collapse runs of whitespace, so a prose assertion survives re-wrapping. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

/** `text` contains `needle`, ignoring how either is wrapped. */
function expectFlatContains(text: string, needle: string, message = needle): void {
  expect(flat(text), message).toContain(flat(needle));
}

/** Section of `text` from `from` up to (not including) `to`. Throws when absent. */
function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  if (start === -1) throw new Error(`anchor not found: ${from}`);
  const end = text.indexOf(to, start + from.length);
  if (end === -1) throw new Error(`anchor not found: ${to}`);
  return text.slice(start, end);
}

// ── 1. CI wiring ────────────────────────────────────────────────────────

/** `src/**\/*.test.ts` style globs: `**` crosses directories, `*` does not. */
function globMatches(glob: string, path: string): boolean {
  const pattern = glob
    .split('**/')
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
    .join('(?:.*/)?');
  return new RegExp(`^${pattern}$`).test(path);
}

describe('1. CI wiring: what this PR adds is collected and executed', () => {
  it.each(NEW_TEST_FILES)('%s exists, so a commit that omits it fails Quality', (file) => {
    expect(existsSync(`${ROOT}${file}`)).toBe(true);
  });

  it('the API vitest include collects every new test file', () => {
    const config = read('app/api/vitest.config.ts');
    const include = /include:\s*\['([^']+)'\]/.exec(config)?.[1];
    expect(include).toBeDefined();
    for (const file of NEW_TEST_FILES) {
      expect(globMatches(include!, file.replace('app/api/', ''))).toBe(true);
    }
    expect(globMatches(include!, 'scripts/not-a-test.mjs')).toBe(false);
  });

  it('Quality runs the whole API suite on every pull request (no path filter)', () => {
    const quality = read('.github/workflows/quality.yml');
    expect(JSON.parse(read('app/api/package.json')).scripts.test).toBe('vitest run');
    expect(quality).toMatch(/working-directory: app\/api\n\s+run: npm ci && .*npm test\b/);
    const triggers = between(quality, '\non:', '\npermissions:');
    expect(triggers).toContain('pull_request:');
    expect(triggers).not.toContain('paths');
  });

  it('supabase-check runs the 0118 assertions on a real Postgres for this PR', () => {
    const workflow = read('.github/workflows/supabase-ci.yml');
    const pullRequest = between(workflow, '  pull_request:', '  push:');
    expect(pullRequest).toContain("- 'app/supabase/**'");
    expect(between(workflow, '  supabase-check:', '  isolated-sql-screening:')).toContain(
      'bash scripts/supabase-test.sh',
    );
    expect(read('scripts/supabase-test.sh')).toContain(
      'bash scripts/test-r1-foundation.sh',
    );
    expect(read('scripts/test-r1-foundation.sh')).toContain(
      '"$TESTS/r1_foundation_assert.sql"',
    );
  });

  it('r1_foundation_assert.sql carries the discriminating 0118 assertions', () => {
    const sql = read('app/supabase/tests/r1_foundation_assert.sql');
    expect(sql.match(/_r1_tests\.assert\('0118 /g)?.length).toBeGreaterThanOrEqual(20);
    for (const title of [
      '0118 claim/reset keep the 0112 name reset and add the host reset',
      '0118 claim returns the claimed machine and nulls a stale host',
      '0118 reset nulls the host and releases the claim',
      '0118 RPC rejects a phone lease (invalid_pipeline) without a write',
      '0118 browser-only check rejects a direct phone host write',
    ]) {
      expect(sql, title).toContain(title);
    }
  });

  it('deploy-fly applies migrations, then drift-checks, before any app deploy', () => {
    const migrate = between(DEPLOY, '  migrate-production:', '\n  deploy-api:');
    expect(migrate).toContain('needs: detect');
    const push = migrate.indexOf('db push --db-url');
    const drift = migrate.indexOf('bash scripts/verify-prod-function-drift.sh');
    expect(push).toBeGreaterThan(-1);
    expect(drift).toBeGreaterThan(push);
    expect(DEPLOY.match(/needs: \[detect, migrate-production\]/g)).toHaveLength(3);
  });

  // Production applies with `supabase db push --include-all`, so a number GAP is
  // legitimate: the R1 migrations (0118-0124) and main's own phone migrations
  // (e.g. 0125) land as separate PRs in any order. What must never happen is two
  // files sharing a number (a rebase collision), so that is what turns this red.
  it('migration numbers are unique, so a rebase collision turns red', () => {
    const files = migrationFiles();
    for (const file of files) expect(file, 'migration filename').toMatch(/^\d{4}_.+\.sql$/);
    expect(duplicateMigrationNumbers(files)).toEqual([]);
  });

  it('0118 exists exactly once and carries the _r1_ infix', () => {
    const files = migrationFiles().filter((f) => f.startsWith('0118_'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^0118_r1_/);
  });

  it('a duplicate migration number is detected (the uniqueness check can go red)', () => {
    expect(
      duplicateMigrationNumbers([
        '0118_r1_browser_ready_livekit_host.sql',
        '0118_phone_something_else.sql',
        '0119_r1_capacity_model.sql',
        '0125_phone_recording_integrity.sql',
      ]),
    ).toEqual(['0118']);
    // Gaps and out-of-order arrival are fine.
    expect(
      duplicateMigrationNumbers(['0119_a.sql', '0125_b.sql', '0118_c.sql', '0124_d.sql']),
    ).toEqual([]);
  });
});

// ── 2. Phone-shared RPCs and the opt-in defaults ────────────────────────

/** One `create or replace function screening_v2.<name>(` from header to `$$;`. */
function declarations(sql: string, name: string): string[] {
  const anchor = `create or replace function screening_v2.${name}(`;
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const start = sql.indexOf(anchor, from);
    if (start === -1) return found;
    const end = sql.indexOf('\n$$;', start);
    if (end === -1) throw new Error(`${name} declaration is unterminated`);
    found.push(sql.slice(start, end + 4));
    from = end;
  }
}

/** Multiset line diff via LCS, so a moved line counts as removed plus added. */
function lineDelta(prev: string, next: string): { added: string[]; removed: string[] } {
  const a = prev.split('\n');
  const b = next.split('\n');
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      removed.push(a[i]);
      i += 1;
    } else {
      added.push(b[j]);
      j += 1;
    }
  }
  removed.push(...a.slice(i));
  added.push(...b.slice(j));
  return { added, removed };
}

/** The newest declaration of `name` in a migration numbered below 0118. */
function latestEarlier(name: string): { file: string; body: string } {
  let latest: { file: string; body: string } | undefined;
  for (const file of migrationFiles()) {
    if (Number(file.slice(0, 4)) >= 118) continue;
    const found = declarations(read(`${MIGRATIONS}${file}`), name);
    if (found.length > 0) latest = { file, body: found[found.length - 1] };
  }
  if (!latest) throw new Error(`${name} is not declared before 0118`);
  return latest;
}

describe('2. 0118 re-declares the two phone-shared RPCs as 0112 plus ONE line', () => {
  it.each(['claim_voice_worker', 'reset_voice_worker'])(
    '%s: 0112 is its latest earlier declaration, and 0118 only adds the host reset',
    (name) => {
      const earlier = latestEarlier(name);
      expect(earlier.file).toBe(migrationNamed('0112'));
      const [next, ...rest] = declarations(M0118, name);
      expect(rest).toEqual([]);
      const { added, removed } = lineDelta(earlier.body, next);
      expect(removed).toEqual([]);
      expect(added).toEqual(['         livekit_host       = null,']);
    },
  );

  it('the host reset sits in the NEW-claim UPDATE, never in the idempotent branch', () => {
    const [claim] = declarations(M0118, 'claim_voice_worker');
    const update = claim.indexOf("set state              = 'starting',");
    expect(update).toBeGreaterThan(-1);
    expect(claim.indexOf('livekit_host')).toBeGreaterThan(update);
    expect(claim.slice(0, update)).not.toContain('livekit_host');
  });

  it('re-issues the exact 0112 privileges for both replaced RPCs', () => {
    for (const sig of [
      'screening_v2.claim_voice_worker(text, text, uuid, bigint, timestamptz)',
      'screening_v2.reset_voice_worker(text, text, timestamptz)',
    ]) {
      const grant = `revoke all on function ${sig}\n  from public, anon, authenticated;\n`
        + `grant execute on function ${sig}\n  to service_role;`;
      expect(M0112).toContain(grant);
      expect(M0118).toContain(grant);
    }
  });

  it('the CHECK makes the added assignment a no-op for every phone lease', () => {
    expect(M0118).toContain(
      "check (livekit_host is null or pipeline = 'browser') not valid;",
    );
    expect(M0118).toContain("'invalid_pipeline'");
  });
});

/** The cells of the runbook table row that starts with `key`. */
function optInRow(key: string): string[] {
  const line = RUNBOOK.split('\n').find((l) => l.startsWith(`| \`${key}\``));
  if (!line) throw new Error(`runbook opt-in row not found: ${key}`);
  return line.split('|').map((cell) => cell.trim());
}

describe('2. the opt-in table in the runbook and the PR is what the code ships', () => {
  const originalTarget = process.env.BROWSER_LIVEKIT_TARGET;
  afterEach(() => {
    if (originalTarget === undefined) delete process.env.BROWSER_LIVEKIT_TARGET;
    else process.env.BROWSER_LIVEKIT_TARGET = originalTarget;
  });

  it('lists the three exact switches with the right owner and the off behaviour', () => {
    const readiness = optInRow('R1_READINESS_HOST=on');
    expect(readiness[1]).toContain('(exact)');
    expect(readiness[2]).toBe('browser worker');
    expect(readiness[3]).toContain('legacy');
    expect(readiness[3]).toContain('no `livekit_host` is ever sent');
    const oneJob = optInRow('BROWSER_WORKER_ONE_JOB=on');
    expect(oneJob[2]).toBe('browser worker');
    expect(oneJob[3]).toContain('SDK CPU load average');
    const target = optInRow('BROWSER_LIVEKIT_TARGET=r1');
    expect(target[2]).toBe('API');
    expect(target[3]).toContain('never run');
  });

  it('the worker switches default off in .env.example and are absent from both fly configs', () => {
    const example = read('app/voice-livekit/.env.example');
    expect(example).toMatch(/^R1_READINESS_HOST=off$/m);
    expect(example).toMatch(/^BROWSER_WORKER_ONE_JOB=off$/m);
    for (const file of ['app/voice-livekit/fly.toml', 'app/voice-livekit/fly.phone.toml']) {
      expect(read(file), file).not.toMatch(/^\s*(R1_READINESS_HOST|BROWSER_WORKER_ONE_JOB)\s*=/m);
    }
    const schema = read('config/environment.schema.json');
    expect(schema).toContain('"R1_READINESS_HOST"');
    expect(schema).toContain('"BROWSER_WORKER_ONE_JOB"');
  });

  it('the API target is Cloud unless it is exactly `r1`', () => {
    delete process.env.BROWSER_LIVEKIT_TARGET;
    expect(browserLiveKitEndpoint().target).toBe('cloud');
    for (const value of ['', 'R1', ' r1', 'r1 ', 'true', 'on', '1', 'cloud']) {
      process.env.BROWSER_LIVEKIT_TARGET = value;
      expect(browserLiveKitEndpoint().target, JSON.stringify(value)).toBe('cloud');
    }
    process.env.BROWSER_LIVEKIT_TARGET = 'r1';
    expect(browserLiveKitEndpoint().target).toBe('r1');
  });

  it('the dispatch verification default in .env.example is the 10 s the runbook states', () => {
    expect(read('app/api/.env.example')).toMatch(/^BROWSER_DISPATCH_VERIFY_SEC=10$/m);
    expectFlatContains(RUNBOOK, 'means the default of 10 s');
  });
});

// ── 3. The hand-run deploy gate ─────────────────────────────────────────

const PHONE_IMPACT_HEADING = '### PR-LK-liveness (PR #345): phone impact (plan section 9)';
const GATE_SECTION = between(
  RUNBOOK,
  '### PR-LK-liveness (PR #345): the gate for this merge is run by hand',
  PHONE_IMPACT_HEADING,
);
const PHONE_IMPACT_SECTION = between(
  RUNBOOK,
  PHONE_IMPACT_HEADING,
  '## Budget, cap, and reconciliation',
);

/** The five read-only queries of the generic merge gate, in order. */
const GATE_QUERIES = [
  { label: 'live R1 sessions', table: 'call_sessions', columns: ['interview_round_id', 'status'] },
  { label: 'live phone attempts', table: 'phone_call_attempts', columns: ['lease_expires_at'] },
  { label: 'phone.dial jobs', table: 'job_queue', columns: ['name', 'status', 'scheduled_at'] },
  { label: 'phone appointments', table: 'phone_appointments', columns: ['starts_at', 'status'] },
  { label: 'phone.assessment jobs', table: 'job_queue', columns: ['name', 'status'] },
] as const;

/** Is `column` declared on `screening_v2.<table>` by CREATE TABLE or ADD COLUMN? */
function migrationsDeclareColumn(table: string, column: string): boolean {
  const create = new RegExp(`create table (?:if not exists )?screening_v2\\.${table}\\s*\\(`);
  const add = new RegExp(
    `alter table (?:if exists )?(?:only )?screening_v2\\.${table}[^;]*?add column `
      + `(?:if not exists )?${column}\\b`,
  );
  const column_at_line_start = new RegExp(`^\\s+${column}\\s`, 'm');
  return migrationFiles().some((file) => {
    const sql = read(`${MIGRATIONS}${file}`);
    if (add.test(sql)) return true;
    const header = create.exec(sql);
    if (!header) return false;
    const body = sql.slice(header.index, sql.indexOf('\n);', header.index));
    return column_at_line_start.test(body);
  });
}

describe('3. the merge gate for this PR is run by hand, and the record says so', () => {
  it('records the window, the pause, the zero checks and the gate record template', () => {
    for (const text of [
      'between 07:00 and 08:00',
      'no Quality re-run or deploy dispatch is allowed after 08:15',
      'At least 30 minutes before the merge',
      '`r1_settings.paused = true`',
      'five read-only queries',
      'Abort on any row',
      'active `phone.assessment` jobs',
      'phone Canary-1 dry run',
      'Gate record, PR #345',
      '- Live R1 sessions: 0',
      '- Live phone attempts',
      '- phone.dial jobs active or due in 30 minutes: 0',
      '- Active phone.assessment jobs: 0',
      '- Quality and supabase-check green on commit',
    ]) {
      expectFlatContains(GATE_SECTION, text);
    }
  });

  it('states what one merge does: migration lock, drift check, three deploys, #334', () => {
    for (const text of [
      'ACCESS EXCLUSIVE lock on `voice_worker_leases`',
      '10 s `lock_timeout`',
      'three queries',
      'API, the browser voice app and the phone voice app all redeploy',
      '90 s drain',
      '#334',
    ]) {
      expectFlatContains(GATE_SECTION, text);
    }
  });

  it('those claims are true of the migration, the drift script and the workflow', () => {
    expect(M0118).toContain("set local lock_timeout = '10s';");
    expect(M0118).toMatch(
      /alter table screening_v2\.voice_worker_leases\n\s+add column if not exists livekit_host/,
    );
    const checks = /CHECKS=\(\n([\s\S]*?)\n\)/.exec(DRIFT_SCRIPT)?.[1].split('\n') ?? [];
    // The gate record's "three queries" are the three checks this PR shipped,
    // still the first three lines and unchanged. 0130 (M017) appends six
    // checks for the functions it declares, then 0132 appends one for the
    // raised fleet daily cap (phone-0132-daily-cap.test.ts), then 0134 (M027)
    // appends five for the Ashby outbox functions it declares
    // (ashby-recommendation-tag-migration.test.ts), then 0156 (R1 own status) appends six for the
    // R1 status functions and the 0125 relabel it re-declares (r1-0156-migration.test.ts),
    // then 0157 (shared scorecard view) appends two for the functions it declares
    // (shared-view-migration.test.ts), then 0182 (M045 S7) appends one for staff_access_check
    // (staff-access-check-migration.test.ts), then 0195 (the pre-consent hang-up cap) appends two,
    // its constant and apply_phone_event (phone-hangup-cap-migration.test.ts), then 0199 (three
    // dials per cycle) appends four, its constant, its two readers and admit_phone_attempt
    // (phone-dial-limit-migration.test.ts), then 0208 and 0209 (cold / warm call routing)
    // append seven: the three bodies 0208 re-declares, its verdict and cold-lane read, and the
    // two impact functions 0209 re-declares (phone-routing-migration.test.ts), then 0212 (one
    // person on a new job) appends five: the verdict and ensure it re-declares, its enqueue, its
    // tag backfill list and its hold-release list (ashby-tag-new-application-migration.test.ts),
    // then 0213 appends one for partner_stop_phone (ashby-partner-christy-migration.test.ts),
    // then 0214 appends two: the cancel it re-declares and its urgent read
    // (ashby-partner-call-now-migration.test.ts), then 0215 appends one for
    // get_phone_assessment_state (phone-jd-1500-migration.test.ts), then 0216 and 0217 (WhatsApp
    // before the call) append five: the three phone bodies 0216 re-declares, its gate, and the
    // partner facts 0217 re-declares (whatsapp-migration.test.ts), then 0222 (M052, Lexy on
    // WhatsApp) appends four for the 0216 functions it re-declares
    // (whatsapp-lexy-migration.test.ts), then 0230 (M053, "Call me now" on WhatsApp) appends nine:
    // the five bodies it re-declares and its urgent read, press, apply and chat offer
    // (whatsapp-tap-migration.test.ts), then 0231 (M054, TA replies from HIKU) appends nine: the
    // three bodies it re-declares, its send, check, hand back and switch, and the two apply
    // actions it re-declares (whatsapp-staff-reply-migration.test.ts), then 0235 (the WhatsApp
    // simulation fixes) appends two: the chat claim and the apply action it re-declares
    // (whatsapp-sim-fixes-migration.test.ts), then 0238 (M057, Bot knowledge) appends three for
    // new functions only: the Christy read, make live and the settings write
    // (whatsapp-knowledge-migration.test.ts), then 0240 (M056, interviewers read company-wide)
    // appends one: the automatic bucket's rule reader it re-declares
    // (interviewer-company-wide-migration.test.ts), then 0244 (M058, the review priority) appends
    // four: the three candidate list helpers it re-declares and its store
    // (candidate-ta-priority-migration.test.ts), then 0245 (M060, the accent listening
    // result) appends five for new functions only: its gates, inputs, claim, store and read
    // (candidate-accent-scores-migration.test.ts), then 0246 (M063, WhatsApp call booking)
    // appends eight: the six bodies it re-declares (the booking writer, the apply action,
    // the inbound map, the WhatsApp gate, the chat settle, the warm planner), its booked-call due
    // read and its take
    // (whatsapp-book-migration.test.ts), then 0250 (M064) appends one: the dial stamp; 0251 one:
    // the due read it re-declares; 0252 one: the event apply it re-declares; 0253 two: the
    // call-back digits and press; then 0254 (the opt-out said before consent) one: the event
    // apply it re-declares (m0254-opt-out-migration.test.ts); then 0255 (the put-back of a
    // booked call) one: the put-back it re-declares; then 0256 (a candidate calls in)
    // thirty-one: the eight bodies it re-declares and its new functions
    // (m065-inbound-migration.test.ts); then 0257 (requests on an inbound screening)
    // thirteen: ten bodies and three new functions (m065-requests-migration.test.ts; its
    // other two bodies are 0256's hold and clear, which keep their lines); then Sources (M067) six
    // new functions: the reading result, Make live, the daily claim, the page read and the two bot
    // reads (whatsapp-sources-migration.test.ts); then 0260 (M066, a natural
    // WhatsApp chat) six: the inbound record and the booking gate it re-declares, the
    // open question, both chat claims and the settle (whatsapp-natural-migration.test.ts); then
    // 0261 (M066, everyday times) sixteen (whatsapp-natural-times-migration.test.ts); then
    // 0264 (Sources check 2) four: the lock of a judged section, the test of its mark, and the
    // answer to an older time button with the function that works it out
    // (whatsapp-source-judge-2-migration.test.ts); then 0267 ("Call me now" only while a call can
    // go out) three (whatsapp-offer-held-migration.test.ts); then 0268 (a call the candidate asks
    // for on WhatsApp) eight (whatsapp-asked-call.test.ts), and nothing else follows. 0265 and
    // 0266 (a caller's own time) have one line each among those of 0257 (m065-own-time.test.ts).
    // 0269 (no call straight back after a hang-up) appends 29: its helpers and the bodies
    // it re-declares (m069-drop-rule-migration.test.ts). 0270 (a message after a missed booked call
    // or a cut-off) appends six (whatsapp-call-followups-migration.test.ts).
    // 0271 (two applications, withdrawals, "cancel the call") appends eleven
    // (whatsapp-jobs-cancel-migration.test.ts); 0272 (calls wait when nobody understood,
    // a withdrawal beside "never call me") three
    // (whatsapp-role-hold-migration.test.ts).
    expect(checks).toHaveLength(
      3 + 6 + 1 + 5 + 6 + 2 + 1 + 2 + 4 + 7 + 5 + 1 + 2 + 1 + 5 + 4 + 9 + 9 + 2 + 3 + 1 + 4 + 5
        + 8 + 1 + 1 + 1 + 2 + 1 + 1 + 31 + 13 + 2 + 6 + 6 + 16 + 4 + 3 + 8 + 29 + 6 + 11 + 3);
    expect(checks.slice(0, 3).map((c) => c.trim())).toEqual([
      '"screening_v2.request_phone_rescreen(uuid,text,text,text,uuid,timestamptz)' +
        '|ensure_ashby_phone_engagement"',
      '"screening_v2.claim_voice_worker(text,text,uuid,bigint,timestamptz)|livekit_host"',
      '"screening_v2.reset_voice_worker(text,text,timestamptz)|livekit_host"',
    ]);
    const appended = checks.slice(3).map((c) => /^\s*"screening_v2\.([a-z0-9_]+)\(/.exec(c)?.[1]);
    expect(appended).toEqual([
      'admit_phone_attempt',
      'ensure_ashby_phone_engagement',
      'apply_ashby_candidate_profile',
      'claim_ashby_profile_due',
      'release_ashby_number_after_identity_mismatch',
      'verify_candidate_phone',
      'phone_max_daily_dials',
      'enqueue_ashby_operation',
      'claim_ashby_operation',
      'enqueue_ashby_recommendation_tag',
      'ashby_candidate_tag_verdict',
      'backfill_ashby_recommendation_tags',
      'r1_attach_assessment',
      'r1_apply_status_effect',
      'r1_check_override_rate',
      'r1_apply_due_pending_rejects',
      'r1_cancel_pending_reject',
      'relabel_zero_answer_phone_engagement',
      'resolve_shared_viewer_access',
      'shared_view_distinct_candidates',
      'staff_access_check',
      'phone_max_pre_consent_hangups',
      'apply_phone_event',
      'phone_max_dials_per_cycle',
      'phone_engagement_reached_dials',
      'phone_engagement_callback_owed',
      'admit_phone_attempt',
      'admit_phone_attempt',
      'ensure_ashby_phone_engagement',
      'phone_due_row_dialable',
      'phone_route_verdict',
      'ashby_cold_lanes',
      'impact_application_compute',
      'impact_facts_sources',
      'ashby_candidate_tag_verdict',
      'enqueue_ashby_new_application_tag',
      'ashby_new_application_tag_backfill_rows',
      'ensure_ashby_phone_engagement',
      'ashby_cross_job_hold_release_rows',
      'partner_stop_phone',
      'partner_cancel_phone_assessment',
      'list_phone_call_now_due',
      'get_phone_assessment_state',
      'phone_route_admit',
      'phone_due_row_dialable',
      'phone_due_sibling_blocked',
      'phone_whatsapp_gate',
      'partner_phone_facts',
      'whatsapp_apply_action',
      'whatsapp_record_inbound',
      'whatsapp_claim',
      'whatsapp_settle',
      'phone_whatsapp_gate',
      'whatsapp_apply_action',
      'whatsapp_record_inbound',
      'whatsapp_plan',
      'whatsapp_wait_until',
      'list_phone_wa_tap_due',
      'whatsapp_tap_press',
      'whatsapp_tap_apply',
      'whatsapp_chat_settle_tap',
      'whatsapp_chat_claim',
      'whatsapp_lexy_chat_claim',
      'whatsapp_thread_messages',
      'whatsapp_staff_reply',
      'whatsapp_staff_reply_check',
      'whatsapp_staff_handback',
      'set_whatsapp_staff_reply_switch',
      'whatsapp_apply_action',
      'whatsapp_lexy_apply_action',
      'whatsapp_chat_claim',
      'whatsapp_apply_action',
      'whatsapp_knowledge_for_thread',
      'whatsapp_knowledge_make_live',
      'whatsapp_knowledge_settings_write',
      'candidate_bucket_rule_eval',
      'candidate_list_row_sql',
      'candidate_list_ta',
      'candidate_list_where_sql',
      'candidate_ta_priority_store',
      'candidate_accent_recordings',
      'candidate_accent_audio_inputs',
      'candidate_accent_claim',
      'candidate_accent_store',
      'candidate_accent_scores_read',
      'schedule_phone_appointment',
      'whatsapp_apply_action',
      'whatsapp_record_inbound',
      'list_phone_wa_book_due',
      'whatsapp_book_take',
      'phone_whatsapp_gate',
      'whatsapp_chat_settle',
      'whatsapp_plan',
      'stamp_phone_attempt_dial',
      'list_phone_due',
      'apply_phone_event',
      'phone_callback_digits',
      'phone_callback_press',
      'apply_phone_event', 'abandon_phone_attempt_infra',
      'admit_phone_attempt',
      'apply_phone_event',
      'ensure_ashby_phone_engagement',
      'phone_due_row_dialable',
      'phone_due_sibling_blocked',
      'phone_engagement_reached_dials',
      'reclaim_phone_attempt_leases',
      'release_ashby_number_after_identity_mismatch',
      'phone_inbound_max_live',
      'phone_inbound_postcall_hold',
      'phone_inbound_unbridged_guard',
      'phone_inbound_refusal_is_opt_out',
      'phone_inbound_reopen_closed',
      'phone_inbound_mismatch_releases_number',
      'phone_inbound_preconsent_next_at',
      'phone_inbound_server_take',
      'phone_inbound_server_release',
      'phone_inbound_pick_engagement',
      'phone_inbound_capacity_full',
      'phone_inbound_hour_full',
      'phone_inbound_marker_hold',
      'phone_inbound_clear_marker',
      'end_phone_inbound_attempt_unbridged',
      'end_phone_inbound_attempt_for_call',
      'open_phone_inbound_cycle',
      'phone_inbound_admit',
      'phone_inbound_answer',
      'phone_inbound_set_session',
      'phone_inbound_mark_barrier',
      'phone_session_inbound_context',
      'phone_inbound_orphan_read',
      'phone_callback_hangup',
      'phone_callback_digits',
      'phone_callback_report',
      'phone_callback_press',
      'whatsapp_tap_press',
      'partner_press_call_now',
      'schedule_phone_appointment',
      'request_phone_rescreen',
      'whatsapp_plan',
      'confirm_candidate_voice_callback',
      // 0265 and 0266 (M065, a caller's own time), after the re-declared bodies of 0257
      'schedule_phone_appointment',
      'confirm_candidate_voice_callback',
      'phone_inbound_mark_bridged',
      'phone_inbound_bot_lost',
      'phone_inbound_guard_hold',
      'whatsapp_source_read_done', 'whatsapp_source_make_live', 'whatsapp_source_check_claim',
      'whatsapp_source_pages', 'whatsapp_source_for_thread', 'whatsapp_source_for_invite',
      'whatsapp_record_inbound',
      'whatsapp_natural_open_ask',
      'whatsapp_natural_claim',
      'whatsapp_natural_lexy_claim',
      'whatsapp_natural_settle',
      'whatsapp_book_gate',
      'whatsapp_natural_pick',
      'whatsapp_natural_route',
      'whatsapp_natural_claim',
      'whatsapp_natural_lexy_claim',
      'whatsapp_natural_settle',
      'whatsapp_natural_hold_until',
      'set_whatsapp_natural_part',
      'set_whatsapp_natural_hinglish_switch',
      'whatsapp_natural_settle_led',
      'whatsapp_chat_claim',
      'whatsapp_lexy_chat_claim',
      'whatsapp_said_no',
      'whatsapp_book_gate',
      'whatsapp_natural_ack_code',
      'whatsapp_book_ask',
      'phone_whatsapp_gate',
      'whatsapp_source_judge_lock',
      'whatsapp_source_judge_now',
      'whatsapp_lifted_no_code',
      'whatsapp_book_answer',
      'whatsapp_tap_offerable', 'whatsapp_tap_followups', 'whatsapp_chat_settle_tap',
      // 0268 (a call the candidate asks for on WhatsApp): whatsapp-asked-call.test.ts
      'whatsapp_ask_reply', 'phone_outbound_cycles', 'whatsapp_queue_reply',
      'phone_whatsapp_gate', 'whatsapp_tap_press',
      'stamp_phone_attempt_dial', 'partner_press_call_now', 'request_phone_rescreen',
      // 0269 (no call straight back after a hang-up): m069-drop-rule-migration.test.ts
      'phone_drop_quick_percent',
      'phone_drop_position',
      'phone_cycle_auto_dials',
      'phone_drop_earlier',
      'phone_drop_session_held',
      'phone_drop_recording_waits',
      'phone_session_gate_stale',
      'phone_drop_wait',
      'phone_drop_nothing_left',
      'phone_drop_over',
      'phone_attempt_score_suppression',
      'phone_session_callback_leg',
      'get_phone_assessment_state',
      'finalize_phone_partial_sessions',
      'sweep_phone_stranded_recordings',
      'work_probe_phone',
      'reclaim_phone_attempt_leases',
      'apply_phone_event',
      'confirm_candidate_voice_callback',
      'schedule_phone_appointment',
      'phone_callback_press',
      'stamp_phone_attempt_dial',
      'whatsapp_tap_press',
      'whatsapp_tap_followups',
      'whatsapp_book_check',
      'whatsapp_natural_ack_code',
      'commit_phone_question_boundary',
      'commit_phone_question_boundary_with_coverage',
      'whatsapp_now_fits',
      // 0270 (a message after a missed booked call or a cut-off):
      // whatsapp-call-followups-migration.test.ts
      'whatsapp_call_followups_on',
      'whatsapp_call_followup_code',
      'whatsapp_call_followups',
      'whatsapp_tap_followups',
      'whatsapp_natural_kind',
      'whatsapp_natural_open_ask',
      // 0271 (two applications, withdrawals): whatsapp-jobs-cancel-migration.test.ts
      'whatsapp_natural_named', 'whatsapp_natural_last_job', 'whatsapp_natural_undo',
      'whatsapp_natural_undo_pick', 'whatsapp_natural_undo_ask', 'whatsapp_natural_undo_chat',
      'whatsapp_natural_pick', 'whatsapp_natural_when_time',
      'whatsapp_natural_wish', 'whatsapp_natural_route', 'whatsapp_natural_claim',
      // 0272: whatsapp-role-hold-migration.test.ts
      'whatsapp_natural_role_hold', 'whatsapp_natural_leave', 'whatsapp_natural_pick',
    ]);
    expect(DRIFT_SCRIPT).toContain('drift check could not query');
    expect(DRIFT_SCRIPT).toContain('drift check got no readable position');
    expect(DRIFT_SCRIPT).toContain('PROD FUNCTION DRIFT');
    expect(GATE_SECTION).toContain('drift check could not query');
    expect(GATE_SECTION).toContain('drift check got no readable position');
    expect(GATE_SECTION).toContain('PROD FUNCTION DRIFT');
    expect(DEPLOY).toMatch(/^name: Deploy \(Fly\)$/m);
    expectFlatContains(GATE_SECTION, '`Deploy (Fly)` with service `all`');
    expect(DEPLOY).toMatch(
      /options: \[api, browser-voice, phone-voice, phone-inbound, both, all\]/,
    );
    expect(DEPLOY).toContain('--include-all');
  });

  it('TRIPWIRE: the automated zero-live pre-step covers live R1 only, as the doc says', () => {
    // PR #378 added the R1 count; when phone or screening work is checked too, this fails:
    // update the runbook (and this test) in that PR.
    expectFlatContains(
      GATE_SECTION,
      'The automated zero-live pre-step named in the plan (section 9) covers live R1 only',
    );
    expect(DEPLOY).toContain('where interview_round_id is not null');
    expect(DEPLOY.match(/call_sessions/g) ?? []).toHaveLength(1);
    // M065: one count of calls that came in, for the phone-inbound app alone.
    expect(DEPLOY.match(/phone_call_attempts/g)).toHaveLength(1);
    expect(DEPLOY).toContain("phone_call_attempts where kind = 'inbound' and (state in (");
    expectFlatContains(GATE_SECTION, 'for the deploy of the `phone-inbound` app only');
    for (const table of ['job_queue', 'phone_appointments']) {
      expect(DEPLOY, `deploy-fly.yml mentions ${table}`).not.toContain(table);
    }
  });

  it('the merge-gate SQL has the five checks and every table and column exists', () => {
    const gate = between(RUNBOOK, '## Merge and deploy gate', '### PR-LK-liveness (PR #345)');
    const sql = /```sql\n([\s\S]*?)```/.exec(gate)?.[1] ?? '';
    const statements = sql
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement !== '');
    expect(statements).toHaveLength(GATE_QUERIES.length);
    statements.forEach((statement, index) => {
      const query = GATE_QUERIES[index];
      expect(statement, query.label).toMatch(/^select id from /);
      expect(statement, query.label).toContain(`screening_v2.${query.table}`);
      expect(statement, query.label).not.toMatch(/\b(insert|update|delete|alter|drop)\b/i);
      for (const column of query.columns) {
        expect(statement, `${query.label}: ${column}`).toContain(column);
        expect(
          migrationsDeclareColumn(query.table, column),
          `${query.table}.${column} is declared by a migration`,
        ).toBe(true);
      }
    });
    expect(statements[2]).toContain("name = 'phone.dial'");
    expect(statements[4]).toContain("name = 'phone.assessment'");
  });
});

describe('2. the phone-impact record (plan section 9) says what the code does', () => {
  const AGENT = read('app/voice-livekit/agent.py');

  it('records the three departures from section 9 and why each is acceptable', () => {
    for (const text of [
      'This PR touches the phone-shared tier',
      '**R1 early return in `_prewarm_post_machine_ready`.**',
      'Section 9 says "no R1 work in prewarm"',
      '**`build_worker_options` and the `__main__` block.**',
      '**0118 re-declares `claim_voice_worker` and `reset_voice_worker`.**',
      'puts "the phone SQL RPCs" on the never-touch list',
      'plus exactly ONE added line, `livekit_host = null,`',
      'writes null over null: a no-op',
      'It modifies exactly three pre-existing definitions',
      'no new top-level imports',
    ]) {
      expectFlatContains(PHONE_IMPACT_SECTION, text);
    }
  });

  it('every agent.py definition the record names exists, and the launcher is wired', () => {
    for (const name of [
      '_prewarm_post_machine_ready',
      'build_worker_options',
      'run_worker_app',
      '_browser_r1_readiness',
      '_phone_agent_name',
    ]) {
      expect(AGENT, name).toMatch(new RegExp(`^def ${name}\\(`, 'm'));
    }
    expectFlatContains(PHONE_IMPACT_SECTION, '`__main__` block now calls `run_worker_app`');
    expect(AGENT).toMatch(/^if __name__ == "__main__":\n {4}run_worker_app\(\)\n*$/m);
  });

  it('the prewarm carve-out is a bare return behind the named-browser opt-in', () => {
    const prewarm = between(
      AGENT,
      'def _prewarm_post_machine_ready(',
      '\ndef build_worker_options(',
    );
    const branch = /\n {4}if _browser_r1_readiness\(\):\n((?: {8}.*\n| *\n)+)/.exec(prewarm);
    expect(branch).not.toBeNull();
    const body = branch![1]
      .split('\n')
      .filter((line) => line.trim() !== '' && !/^ *#/.test(line));
    expect(body).toEqual(['        return']);
    const predicate = between(
      AGENT,
      'def _browser_r1_readiness(',
      '\ndef _browser_livekit_host(',
    );
    expect(predicate).toContain(
      'return _browser_worker_named() and os.getenv("R1_READINESS_HOST") == "on"',
    );
  });

  it('the two opt-in options keys are written only behind one-job or per-machine names', () => {
    const options = between(
      AGENT,
      'def build_worker_options(',
      '\ndef _phone_one_call_per_machine_load(',
    );
    // The named-browser branch ends at the first `return WorkerOptions(...)`, and the
    // phone keys (which have their own load gate) come only after it.
    const branchEnd = options.indexOf('return WorkerOptions(**options)');
    expect(branchEnd).toBeGreaterThan(-1);
    expect(branchEnd).toBeLessThan(options.indexOf('agent_name = _phone_agent_name()'));
    const browser = options.slice(0, branchEnd);
    expect(browser.match(/options\["load_(?:fnc|threshold)"\] = /g) ?? []).toHaveLength(2);
    // M019: per-machine browser names (concurrent R1) also force one job per worker.
    const gate = browser.indexOf(
      'if _browser_worker_one_job() or _browser_per_machine_agent_name_enabled():',
    );
    expect(gate).toBeGreaterThan(-1);
    for (const key of ['load_fnc', 'load_threshold']) {
      expect(browser.indexOf(`options["${key}"] = `), key).toBeGreaterThan(gate);
    }
    // The gate and the named predicate are the only way in: no unconditional write.
    expect(browser.slice(0, gate)).not.toMatch(/options\["load_/);
  });

  it('the shared worker_ready_api keyword is optional and sent only when set', () => {
    const api = read('app/voice-livekit/worker_ready_api.py');
    expect(api).toContain('livekit_host: Optional[str] = None,');
    expect(api).toMatch(/if livekit_host is not None:\n {8}body\["livekit_host"\] = livekit_host/);
  });
});

// ── 4. Line length and the wrapped host patterns ────────────────────────

const LINE_LIMIT = 100;

/**
 * Lines that were already over the limit on origin/main and are not this PR's to
 * reflow: matched by prefix, at most `max` of them per file, so a NEW long line
 * can never hide behind an entry.
 */
const GRANDFATHERED: Record<string, Array<{ prefix: string; max: number }>> = {
  'app/api/src/lib/browser-orchestration.ts': [
    { prefix: 'await service.releaseWorker({ app, machineId: input.machineId, sessionId:', max: 1 },
  ],
  'app/api/src/routes/voice-worker.ts': [
    { prefix: 'rpc(n: string, a: Record<string, unknown>): Promise<{ data: unknown;', max: 1 },
  ],
};

const LINE_LIMITED_FILES = [
  'app/api/src/lib/browser-orchestration.ts',
  'app/api/src/routes/voice-worker.ts',
  `${MIGRATIONS}${migrationNamed('0118')}`,
  ...NEW_TEST_FILES,
];

describe('4. added production lines stay within 100 columns', () => {
  it.each(LINE_LIMITED_FILES)('%s has no over-long line except grandfathered ones', (file) => {
    const allowed = GRANDFATHERED[file] ?? [];
    const used = new Map<string, number>();
    const offenders: string[] = [];
    read(file).split('\n').forEach((line, index) => {
      if (line.length <= LINE_LIMIT) return;
      const entry = allowed.find((a) => line.trim().startsWith(a.prefix));
      const count = entry ? (used.get(entry.prefix) ?? 0) + 1 : 0;
      if (entry) used.set(entry.prefix, count);
      if (!entry || count > entry.max) offenders.push(`${index + 1}: ${line.length} columns`);
    });
    expect(offenders).toEqual([]);
  });
});

/** The host pattern 0118 declares, as it was written before the lines were wrapped. */
const CANONICAL_SQL_HOST_PATTERN = [
  '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?',
  '([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$',
].join('');

/** Every `~ ( 'a' || 'b' )` operand in the migration, its literals concatenated. */
function regexOperands(sql: string): string[] {
  const found: string[] = [];
  for (const match of sql.matchAll(/~ \(\s*((?:'[^']*'\s*(?:\|\|\s*)?)+)\)/g)) {
    found.push([...match[1].matchAll(/'([^']*)'/g)].map((part) => part[1]).join(''));
  }
  return found;
}

describe('4. the wrapped host patterns match what they replaced', () => {
  it('0118: the CHECK and the RPC both use the canonical pattern, split over two lines', () => {
    expect(regexOperands(M0118)).toEqual([CANONICAL_SQL_HOST_PATTERN, CANONICAL_SQL_HOST_PATTERN]);
    // No single-line regex literal is left behind in either place.
    expect(M0118).not.toMatch(/~ '/);
    expect(M0118).toContain("|| '([.][a-z0-9]");
  });

  it('the API pattern is the pre-wrap literal, character for character', () => {
    const preWrap = [
      String.raw`^(?=.{1,253}$)`,
      String.raw`(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)`,
      String.raw`(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$`,
    ].join('');
    expect(LIVEKIT_HOST_RE.source).toBe(new RegExp(preWrap).source);
    expect(LIVEKIT_HOST_RE.flags).toBe('');
  });

  it('the API accepts a host exactly when the lease CHECK accepts its lowercase form', () => {
    const sql = new RegExp(CANONICAL_SQL_HOST_PATTERN);
    const sqlAccepts = (host: string): boolean =>
      host.length >= 1 && host.length <= 253 && sql.test(host);
    const longest = [63, 63, 63, 61].map((n) => 'a'.repeat(n)).join('.');
    const corpus = [
      'r1.example.test', 'R1.Example.Test', '10.0.0.5', 'a', 'a-b.c1.example', 'xn--bcher-kva.test',
      '-a.example', 'a-.example', 'a..b', 'a.b.', '.a.b', 'under_score.test', 'host:7880',
      'host/path', 'user@host', ' host', 'host ', 'host\n', '', '[fdaa::3]',
      'a'.repeat(63), 'a'.repeat(64), `${'a'.repeat(63)}.test`, `${'a'.repeat(64)}.test`,
      longest, `${longest}a`,
    ];
    expect(longest).toHaveLength(253);
    for (const host of corpus) {
      expect(LIVEKIT_HOST_RE.test(host), JSON.stringify(host)).toBe(sqlAccepts(host.toLowerCase()));
    }
    // The corpus exercises both verdicts.
    expect(corpus.filter((h) => LIVEKIT_HOST_RE.test(h)).length).toBeGreaterThan(6);
    expect(corpus.filter((h) => !LIVEKIT_HOST_RE.test(h)).length).toBeGreaterThan(10);
  });
});

// ── 5. The open S0-F3 observation ───────────────────────────────────────

describe('5. the S0-F3 dispatch-matrix rerun is recorded where the code points', () => {
  const HEADING = 'S0-F3 dispatch-matrix rerun';

  it('the runbook names what the rerun must record and the decision rule', () => {
    const section = between(RUNBOOK, `### ${HEADING}`, '## Key rotation');
    for (const text of [
      '`JobStatus`',
      '`state.endedAt`',
      'Stop a worker machine in the middle of a job',
      'whether deleting a dispatch ends its running job',
      'JS_RUNNING',
      'two failures in a',
      'not implemented now',
      'not a blocker',
    ]) {
      expect(flat(section).toLowerCase(), text).toContain(flat(text).toLowerCase());
    }
  });

  it('jobIsLive points at that section, so the two cannot be separated', () => {
    const source = read('app/api/src/lib/browser-orchestration.ts');
    expect(source).toContain(`"${HEADING}"`);
    expect(source).toContain('RESIDUAL');
    expect(source).toContain('state.endedAt');
    expect(RUNBOOK).toContain('set `state.endedAt`');
  });
});
