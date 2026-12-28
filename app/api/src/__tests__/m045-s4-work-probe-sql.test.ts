/**
 * Migration 0192 (M045 S4): the work probe's frame, and the drift guards between its SQL and the
 * claims and sweeps it copies.
 *
 * Every key of work_probe is a copy of the WHERE of one claim or sweep. A copy that drifts from its
 * source is the main risk of the probe (design 1C: "predicate drift"): a narrower copy would leave
 * work waiting for the 10-minute safety net. So:
 *   - each SQL source is pinned to the migration that declares it NEWEST today; the moment a later
 *     migration redeclares it, the test fails and says which key to re-derive (and to re-run the
 *     parity suite app/supabase/tests/m045_work_probe_assert.sql);
 *   - the copied fragments are pinned against the source text, and the constants against the
 *     TypeScript that passes them;
 *   - the two keys that copy TypeScript selections (the R1 orphan lapse, the recording sweeper) are
 *     pinned against that TypeScript's filters.
 * The behaviour itself (probe false => the claim finds nothing and changes nothing, in every state)
 * is proven on real Postgres by m045_work_probe_assert.sql.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { R1_ORPHAN_LAPSE_BOUNDS } from '../lib/r1/orphan-lapse.js';
import { TERMINAL_SESSION_STATUSES } from '../lib/recording/config.js';
import { SEED_PER_PASS } from '../integrations/ashby/progress-worker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, '../../../supabase/migrations');
const SRC = path.resolve(here, '..');
const FILE = '0192_m045_work_probe.sql';

const lf = (s: string): string => s.replace(/\r\n/g, '\n');
const read = (f: string): string => lf(readFileSync(path.join(MIGRATIONS, f), 'utf8'));
const readSrc = (rel: string): string => lf(readFileSync(path.join(SRC, rel), 'utf8'));
const code = (sql: string): string => sql.replace(/--[^\n]*/g, '');
const flat = (sql: string): string => code(sql).replace(/\s+/g, ' ').trim().toLowerCase();
const allFiles = (): string[] => readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const SQL = read(FILE);
const CODE = flat(SQL);

/** The body of a function as declared in a file (flattened), between its `as $$` and `$$;`. */
function bodyIn(file: string, name: string): string {
  const text = flat(read(file));
  const start = text.lastIndexOf(`create or replace function screening_v2.${name}(`);
  if (start < 0) throw new Error(`${file} does not declare ${name}`);
  const open = text.indexOf('$$', start);
  const close = text.indexOf('$$', open + 2);
  return text.slice(open + 2, close);
}

const PROBE = bodyIn(FILE, 'work_probe');
/** For a word-for-word comparison: no whitespace, and no closing parentheses or semicolon at the end. */
const norm = (text: string): string => text.replace(/\s+/g, '').replace(/[);]+$/, '');

describe('0192: frame', () => {
  it('is the only migration with its number', () => {
    expect(allFiles().filter((f) => f.startsWith('0192_'))).toEqual([FILE]);
  });

  it('opens with a LOCAL lock_timeout and ends with the PostgREST reload, once', () => {
    expect(CODE.startsWith("set local lock_timeout = '10s';")).toBe(true);
    expect(CODE.endsWith("notify pgrst, 'reload schema';")).toBe(true);
    expect(CODE.split("notify pgrst, 'reload schema';").length - 1).toBe(1);
  });

  it('declares exactly one new function and three indexes, and changes nothing else', () => {
    const declared = [...CODE.matchAll(/create (?:or replace )?function screening_v2\.([a-z0-9_]+)\s*\(/g)].map((m) => m[1]);
    expect(declared).toEqual(['work_probe']);
    for (const f of allFiles().filter((x) => x < FILE)) {
      expect(read(f), `${f} already declares work_probe`).not.toMatch(/function screening_v2\.work_probe\b/);
    }
    expect([...CODE.matchAll(/create (unique )?index[^;]*;/g)].map((m) => m[0])).toEqual([
      'create index if not exists idx_phone_call_attempts_recording_link on screening_v2.phone_call_attempts (ended_at) '
        + 'where recording_ready = false and recording_object_key is not null and recording_session_id is not null;',
      'create index if not exists idx_ashby_application_links_created_at on screening_v2.ashby_application_links (created_at);',
      'create index if not exists idx_job_queue_name_scheduled on screening_v2.job_queue (name, scheduled_at) '
        + "where status in ('pending', 'delayed');",
    ]);
    // The live-call table's index waits at most 2 s for its lock; then back to 10 s.
    expect(CODE).toContain("set local lock_timeout = '2s'; create index if not exists idx_phone_call_attempts_recording_link");
    expect(CODE).toContain("recording_session_id is not null; set local lock_timeout = '10s';");
    expect(SQL).toContain('APPLIED ONLY WHEN NO CALL IS LIVE');
    // Keywords outside string literals (a request type 'delete' is data, not a statement).
    const statements = CODE.replace(/'[^']*'/g, "''");
    expect(statements).not.toMatch(/\b(alter|drop|truncate|insert|delete)\b/);
    expect(statements).not.toMatch(/\bupdate\b/);
    expect(CODE).not.toMatch(/create (table|trigger|view|policy|materialized)|\bdo \$/);
  });

  it('STABLE, SECURITY DEFINER, search_path pinned, service_role only, no row lock', () => {
    const start = CODE.indexOf('create or replace function screening_v2.work_probe(');
    const header = CODE.slice(start, CODE.indexOf('$$', start));
    expect(header).toContain(' stable ');
    expect(header).toContain(' security definer ');
    expect(header).toContain('set search_path = pg_catalog, screening_v2');
    expect(header).toContain('p_now timestamptz default now()');
    expect(header).toContain('set plan_cache_mode = force_custom_plan');
    expect(CODE).toContain('revoke all on function screening_v2.work_probe(timestamptz, jsonb) from public, anon, authenticated;');
    expect(CODE).toContain('grant execute on function screening_v2.work_probe(timestamptz, jsonb) to service_role;');
    expect(CODE).not.toMatch(/grant [a-z ,]+ on function screening_v2\.work_probe\([^)]*\) to (anon|authenticated|public)/);
    expect(PROBE).not.toMatch(/for (update|share|no key update|key share)/);
    // It calls no other function (the coverage rule of 0139 is inlined: see the progress copy).
    expect([...PROBE.matchAll(/screening_v2\.([a-z0-9_]+)\(/g)].map((m) => m[1])).toEqual([]);
  });

  it('the reserved keys are null and the version is 1', () => {
    expect(PROBE).toContain("'v', 1,");
    expect(PROBE).toContain("'phone', null,");
    expect(PROBE).toContain("'facts_dirty', null,");
    expect(PROBE).toContain("'impact_dirty', null);");
  });
});

// ── The coupling guard: each copied source is pinned to its newest declaration ─────────────

const SOURCES: Array<{ fn: string; file: string; drives: string }> = [
  { fn: 'claim_job', file: '0028_queue_leases.sql', drives: 'queues, queues_fresh' },
  { fn: 'reclaim_expired_jobs', file: '0028_queue_leases.sql', drives: 'expired_job_leases' },
  { fn: 'claim_ashby_operation', file: '0152_ashby_ai_interview_mappings.sql', drives: 'ashby_ops_due' },
  { fn: 'claim_ashby_profile_due', file: '0152_ashby_ai_interview_mappings.sql', drives: 'ashby_profile_due' },
  // 0263 keeps the lease in a column of its own. The probe does not look at it: see the progress copy.
  { fn: 'claim_ashby_progress_due', file: '0263_progress_lease_duplicate_indexes.sql', drives: 'ashby_progress_due' },
  { fn: 'record_ashby_progress_run', file: '0139_ashby_progress_worker.sql', drives: 'ashby_progress_due (the backfill close)' },
  { fn: 'ashby_progress_covered_links', file: '0139_ashby_progress_worker.sql', drives: 'ashby_progress_due (coverage)' },
  { fn: 'r1_apply_due_pending_rejects', file: '0156_r1_own_status.sql', drives: 'r1.pending_rejects_due' },
  { fn: 'r1_check_override_rate', file: '0156_r1_own_status.sql', drives: 'r1.override_check_due' },
  { fn: 'reap_completed_jobs', file: '0038_recording_finalize_convergence.sql', drives: 'completed_jobs_to_reap' },
  { fn: 'list_terminal_session_leases', file: '0083_voice_worker_terminal_release.sql', drives: 'worker_terminal_leases' },
];

describe('0192: coupled to the claims it copies', () => {
  for (const { fn, file, drives } of SOURCES) {
    it(`${fn}: still declared newest by ${file}`, () => {
      const declares = (f: string): boolean => new RegExp(`create\\s+or\\s+replace\\s+function\\s+screening_v2\\.${fn}\\s*\\(`, 'i').test(read(f));
      // CONTROL: the pattern finds the declaration the copy was derived from.
      expect(declares(file), `${file} no longer declares ${fn}`).toBe(true);
      const later = allFiles().filter((f) => f > file && f !== FILE && declares(f));
      expect(later, `${fn} was redeclared: re-derive what work_probe answers for ${drives} (0192) from the newest `
        + 'declaration, update this pin and re-run app/supabase/tests/m045_work_probe_assert.sql').toEqual([]);
    });
  }
});

// ── The copied fragments, pinned against their sources ─────────────────────────────────────

describe('0192: the copies', () => {
  it('queues and expired leases: claim_job and reclaim_expired_jobs', () => {
    const claim = bodyIn('0028_queue_leases.sql', 'claim_job');
    expect(claim).toContain("where name = p_queue_name and status in ('pending', 'delayed') and scheduled_at <= p_now");
    // due <=> the earliest claimable job of the name is scheduled at or before p_now.
    expect(PROBE).toContain("coalesce((select min(j.scheduled_at) from screening_v2.job_queue j where j.name = n.n and j.status in ('pending', 'delayed')) <= v_now, false) as due");
    // fresh <=> such a job was scheduled after the previous answer.
    expect(PROBE).toContain("coalesce((select max(j.scheduled_at) from screening_v2.job_queue j where j.name = n.n and j.status in ('pending', 'delayed') and j.scheduled_at <= v_now) > v_since, false) as fresh");
    const reclaim = bodyIn('0028_queue_leases.sql', 'reclaim_expired_jobs');
    expect(reclaim).toContain("where status = 'active' and lease_expires_at is not null and lease_expires_at <= p_now");
    expect(PROBE).toContain("where j.status = 'active' and j.lease_expires_at is not null) <= v_now");
  });

  it('operations: claim_ashby_operation\'s WHERE, word for word, with the lane\'s type', () => {
    const claim = bodyIn('0152_ashby_ai_interview_mappings.sql', 'claim_ashby_operation');
    const where = (text: string, from: string, to: string): string => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));
    const src = where(claim, "where o.provider = 'ashby'", 'order by o.scheduled_at')
      .replace('and (p_operation_type is null or o.operation_type = p_operation_type) ', 'and o.operation_type = t.op ')
      .replace(/p_now/g, 'v_now');
    const copy = where(PROBE, "where o.provider = 'ashby'", "into v_ops");
    expect(norm(copy)).toBe(norm(src));
    // The lanes the API claims (operation-worker.ts).
    const worker = readSrc('integrations/ashby/operation-worker.ts');
    expect(worker).toContain("deps.recommendationTag ? 'recommendation_tag' : deps.scorecard ? 'scorecard_write' : 'invite_delivery'");
    expect(PROBE).toContain("(values ('invite_delivery'), ('scorecard_write'), ('recommendation_tag')) as t(op)");
  });

  it('profile: claim_ashby_profile_due\'s WHERE with the constants the API passes', () => {
    const stores = readSrc('integrations/ashby/workflow-stores.ts');
    const constant = (name: string): number => Number(new RegExp(`const ${name} = ([0-9_]+);`).exec(stores)![1]!.replace(/_/g, ''));
    expect(constant('PROFILE_DUE_MIN_AGE_SECONDS')).toBe(900);
    expect(constant('PROFILE_DUE_RETRY_SECONDS')).toBe(21600);
    expect(constant('PROFILE_DUE_MAX_ATTEMPTS')).toBe(4);
    expect(stores).toContain('p_min_age_seconds: PROFILE_DUE_MIN_AGE_SECONDS,');
    expect(stores).toContain('p_retry_seconds: PROFILE_DUE_RETRY_SECONDS,');
    expect(stores).toContain('p_max_attempts: PROFILE_DUE_MAX_ATTEMPTS,');
    const claim = bodyIn('0152_ashby_ai_interview_mappings.sql', 'claim_ashby_profile_due');
    const src = claim.slice(claim.indexOf('from screening_v2.ashby_application_links l'), claim.indexOf(' order by l.profile_checked_at'))
      .replace(/p_max_attempts/g, '4').replace(/p_retry_seconds/g, '21600').replace(/p_min_age_seconds/g, '900').replace(/p_now/g, 'v_now');
    const from = PROBE.indexOf('from screening_v2.ashby_application_links l join screening_v2.ashby_job_mappings m');
    const copy = PROBE.slice(from, PROBE.indexOf(' end if;', from));
    // Only on the `full` probe (once a minute), null otherwise.
    expect(PROBE).toContain('if v_full then v_profile := exists ( select 1 from screening_v2.ashby_application_links l');
    expect(norm(copy)).toBe(norm(src));
  });

  it('progress: the seed (SEED_PER_PASS > 0), a due covered row, a closable open backfill, the coverage rule inlined', () => {
    expect(SEED_PER_PASS).toBeGreaterThan(0);
    // The coverage rule of ashby_progress_covered_links, word for word, at each of its four uses.
    const covered = bodyIn('0139_ashby_progress_worker.sql', 'ashby_progress_covered_links');
    const rule = covered.slice(covered.indexOf("where l.provider = 'ashby'") + 'where '.length).trim();
    expect(rule).toContain("d.request_type in ('restrict', 'delete')");
    expect(norm(PROBE).split(norm(rule)).length - 1).toBe(4);
    const claim = bodyIn('0263_progress_lease_duplicate_indexes.sql', 'claim_ashby_progress_due');
    expect(claim).toContain('where not exists ( select 1 from screening_v2.ashby_application_progress p where p.application_link_id = c.link_id)');
    expect(claim).toContain('join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id where p.next_check_at <= v_now and (p.leased_until is null or p.leased_until <= v_now) order by');
    // The claim also leaves out a row that a pass holds; the probe counts it. So the probe can only say "due" too
    // often, for the length of a lease, and the pass then finds nothing. It never misses a row that can be claimed.
    expect(PROBE).not.toContain('leased_until');
    expect(PROBE).toContain('join screening_v2.ashby_application_links l on l.id = p.application_link_id where p.next_check_at <= v_now');
    expect(PROBE).toContain('and not exists (select 1 from screening_v2.ashby_application_progress p where p.application_link_id = l.id))');
    // Every probe: the links of the last hour (its own statement, for the created_at index), else null;
    // `full` (once a minute): every link, and the backfill close.
    expect(PROBE).toContain("if not v_progress and not v_full then v_progress := exists ( select 1 from screening_v2.ashby_application_links l where l.created_at >= v_now - interval '1 hour'");
    expect(PROBE).toContain('if not v_progress then v_progress := null; end if;');
    expect(PROBE).toContain('if not v_progress and v_full then v_progress := exists ( select 1 from screening_v2.ashby_application_links l where l.provider');
    const run = bodyIn('0139_ashby_progress_worker.sql', 'record_ashby_progress_run');
    expect(run).toContain("where mode = 'backfill' and finished_at is null order by started_at desc limit 1 for update;");
    expect(run).toContain('join screening_v2.ashby_progress_covered_links() c on c.link_id = p.application_link_id where p.updated_at <= v_bf.started_at');
    expect(PROBE).toContain("where r.mode = 'backfill' and r.finished_at is null order by r.started_at desc limit 1) bf");
    expect(PROBE).toContain('where p.updated_at <= bf.started_at');
    // The pass records a run whenever a backfill is open (progress-worker.ts).
    expect(readSrc('integrations/ashby/progress-worker.ts')).toContain('claim.backfillOpen) {');
  });

  it('r1: the pending-reject selection, the override check with its defaults (window 20, threshold 10)', () => {
    const apply = bodyIn('0156_r1_own_status.sql', 'r1_apply_due_pending_rejects');
    expect(apply).toContain("where r.status_write = 'pending_reject' and r.status_written_at is null and r.pending_reject_until <= p_now");
    expect(apply).toContain('perform screening_v2.r1_check_override_rate(p_now);');
    expect(PROBE).toContain("where r.status_write = 'pending_reject' and r.status_written_at is null and r.pending_reject_until <= v_now");
    const file = flat(read('0156_r1_own_status.sql'));
    expect(file).toContain('p_window integer default 20, p_threshold_pct numeric default 10');
    const rate = bodyIn('0156_r1_own_status.sql', 'r1_check_override_rate');
    expect(rate).toContain("where r.status_write in ('rejected', 'pending_reject_cancelled') and coalesce(r.status_written_at, r.pending_reject_cancelled_at) > coalesce(v_settings.override_window_reset_at, '-infinity'::timestamptz) order by coalesce(r.status_written_at, r.pending_reject_cancelled_at) desc nulls last, r.id");
    expect(rate).toContain('if v_settings.auto_status_enabled and v_n > 0 and v_over * 100 > p_threshold_pct * v_n then');
    expect(PROBE).toContain("where r.status_write in ('rejected', 'pending_reject_cancelled') and coalesce(r.status_written_at, r.pending_reject_cancelled_at) > coalesce(s.override_window_reset_at, '-infinity'::timestamptz) order by coalesce(r.status_written_at, r.pending_reject_cancelled_at) desc nulls last, r.id limit 20) w)");
    expect(PROBE).toContain("count(*) filter (where w.status_write = 'pending_reject_cancelled') * 100 > 10 * count(*)");
    // The runtime's own gate: r1_settings.enabled of the singleton (runtime.ts).
    const runtime = readSrc('lib/r1/runtime.ts');
    expect(runtime).toContain(".from('r1_settings')");
    expect(runtime).toContain(".select('enabled')");
    expect(runtime).toContain(".eq('singleton', true)");
    expect(PROBE).toContain("'enabled', coalesce((select s.enabled from screening_v2.r1_settings s where s.singleton limit 1), false)");
  });

  it('r1 orphans: the lapse\'s read and its first test (orphan-lapse.ts)', () => {
    const lapse = readSrc('lib/r1/orphan-lapse.ts');
    expect(lapse).toContain(".not('interview_round_id', 'is', null)");
    expect(lapse).toContain(".eq('mode', 'browser')");
    expect(lapse).toContain(".in('status', LIVE_STATUSES)");
    expect(lapse).toContain('const LIVE_STATUSES = Object.keys(PLANS) as LiveStatus[];');
    expect(lapse).toMatch(/type LiveStatus = 'created' \| 'waiting' \| 'in_progress';/);
    expect(lapse).toContain('let lastActivity = latest([startedAt, ms(row.waiting_at), ms(row.updated_at)]) as number;');
    expect(lapse).toContain('if (nowMs - lastActivity <= plan.idleSec * 1000) return;');
    expect(lapse).toContain('if (!plan || startedAt === null) return;');
    expect(R1_ORPHAN_LAPSE_BOUNDS.createdIdleSec).toBe(900);
    expect(R1_ORPHAN_LAPSE_BOUNDS.waitingIdleSec).toBe(1200);
    expect(R1_ORPHAN_LAPSE_BOUNDS.inProgressIdleSec).toBe(3000);
    // The staged bound is LONGER, so the 3000 s first test stays a superset.
    expect(R1_ORPHAN_LAPSE_BOUNDS.stagedInProgressIdleSec).toBeGreaterThan(R1_ORPHAN_LAPSE_BOUNDS.inProgressIdleSec);
    expect(PROBE).toContain("where s.interview_round_id is not null and s.mode = 'browser' and s.status in ('created', 'waiting', 'in_progress') and s.started_at is not null and greatest(s.started_at, s.waiting_at, s.updated_at) < v_now - make_interval(secs => case s.status when 'created' then 900 when 'waiting' then 1200 else 3000 end)");
  });

  it('recording sweep: both passes of sweeper.ts, filter for filter', () => {
    const sweeper = readSrc('lib/recording/sweeper.ts');
    for (const filter of [
      ".in('status', [...TERMINAL_SESSION_STATUSES])", ".not('recording_egress_id', 'is', null)", ".is('recording_object_key', null)",
      ".eq('recording_egress_status', 'active')", ".is('recording_finalize_exhausted_at', null)", ".is('recording_deleted_at', null)",
      ".is('recording_revoked_at', null)", ".eq('recording_quarantined', false)", ".gt('ended_at', notBefore)", ".lt('ended_at', notAfter)",
      ".eq('recording_ready', false)", ".not('recording_object_key', 'is', null)", ".not('recording_session_id', 'is', null)",
      ".like('egress_id', 'EG_worker_%')", ".or('egress_status.is.null,egress_status.neq.failed')", ".eq('recording_provenance', 'worker_inband')",
      'return `EG_worker_${attemptId}`;', 'a.egress_id === workerInbandEgressIdFor(a.id));', 'if (egressBySession.get(sessionId) === a.egress_id) targets.add(sessionId);',
      'const notBefore = new Date(nowMs - options.maxAgeSec * 1000).toISOString();', 'const notAfter = new Date(nowMs - options.graceSec * 1000).toISOString();',
    ]) expect(sweeper, filter).toContain(filter);
    expect([...TERMINAL_SESSION_STATUSES]).toEqual(['completed', 'failed', 'cancelled', 'expired']);
    expect(PROBE).toContain("where s.status in ('completed', 'failed', 'cancelled', 'expired') and s.recording_egress_id is not null and s.recording_object_key is null and s.recording_egress_status = 'active' and s.recording_finalize_exhausted_at is null and s.recording_deleted_at is null and s.recording_revoked_at is null and s.recording_quarantined = false and s.ended_at > v_now - make_interval(secs => v_max_age) and s.ended_at < v_now - make_interval(secs => v_grace))");
    expect(PROBE).toContain("where a.recording_ready = false and a.recording_quarantined = false and a.recording_deleted_at is null and a.recording_object_key is not null and a.recording_session_id is not null and a.egress_id like 'eg_worker_%' and (a.egress_status is null or a.egress_status <> 'failed') and a.ended_at > v_now - make_interval(secs => v_max_age) and a.ended_at < v_now - make_interval(secs => v_grace) and a.egress_id = 'eg_worker_' || a.id::text and s.recording_object_key is not null and s.recording_provenance = 'worker_inband' and s.recording_deleted_at is null and s.recording_revoked_at is null and s.recording_quarantined = false and s.recording_egress_id = a.egress_id)");
  });

  it('reap: reap_completed_jobs\' victims and its age clamp', () => {
    const reap = bodyIn('0038_recording_finalize_convergence.sql', 'reap_completed_jobs');
    expect(flat(read('0038_recording_finalize_convergence.sql'))).toContain('v_age integer := least(greatest(coalesce(p_older_than_seconds, 604800), 3600), 7776000);');
    expect(reap).toContain("where status = 'completed' and completed_at is not null and completed_at < p_now - make_interval(secs => v_age)");
    expect(CODE).toContain('604800), 3600), 7776000)::integer;');
    expect(PROBE).toContain("where j.status = 'completed' and j.completed_at is not null) < v_now - make_interval(secs => v_reap_age), false);");
  });

  it('workers: list_terminal_session_leases', () => {
    const term = bodyIn('0083_voice_worker_terminal_release.sql', 'list_terminal_session_leases');
    expect(term).toContain("join screening_v2.call_sessions s on s.id = l.claimed_session_id where l.app = p_app and l.state in ('starting', 'ready', 'busy', 'draining') and s.status in ('completed', 'failed', 'cancelled', 'expired')");
    expect(PROBE).toContain("join screening_v2.call_sessions s on s.id = l.claimed_session_id where l.state in ('starting', 'ready', 'busy', 'draining') and s.status in ('completed', 'failed', 'cancelled', 'expired');");
    // The reaper is not under the probe: no copy of list_reapable_voice_workers.
    expect(PROBE).not.toContain('worker_reapable');
  });

  it('the knobs\' defaults are the environment\'s defaults', () => {
    const env = readSrc('lib/env.ts');
    expect(env).toContain("recordingFinalizeGraceSec: positiveInt('RECORDING_FINALIZE_GRACE_SEC', 60,");
    expect(env).toMatch(/'RECORDING_FINALIZE_SWEEP_MAX_AGE_SEC', 604_800,/);
    expect(env).toContain("recordingJobReapAgeSec: positiveInt('RECORDING_JOB_REAP_AGE_SEC', 604_800,");
    expect(CODE).toContain("then least(greatest((v_params ->> 'recording_grace_seconds')::numeric, 0), 100000000) end, 60),");
    expect(CODE).toContain("then least(greatest((v_params ->> 'recording_max_age_seconds')::numeric, 0), 100000000) end, 604800),");
  });
});
