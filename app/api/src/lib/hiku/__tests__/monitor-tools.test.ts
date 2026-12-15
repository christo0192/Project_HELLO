/**
 * The monitoring reads of slice S7 (design 2.5): the catalogue (read / reads, strict, fixed labels,
 * no `@`), roles per tool (admin-only reads refused for an interviewer with no request; viewers get
 * nothing), each tool's exact route and query, the route's 400 / 403 / 404 / 429 / 500 mapped as the
 * read tools map them, and every shaper keeping allow-listed counts, states and codes only: route
 * answers full of candidate personal data and staff-written free text lose all of it. Timing (R51):
 * each shaper on worst-case input stays under 50 ms.
 */

import { describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt, loadSystemPromptText } from '../render.js';
import { HikuToolRegistry, type HikuToolContext } from '../tools/registry.js';
import { createMonitorTools, HIKU_MONITOR_ROUTES, istDayStartIso } from '../tools/monitor-tools.js';
import {
  shapeAshbyWorkflows,
  shapeAuditRecent,
  shapeCandidatesSummary,
  shapeLexyRounds,
  shapeLexySettings,
  shapeLexyUsage,
  shapeMeetBookings,
  shapePhoneCalendar,
  shapeRecordingsHealth,
} from '../tools/monitor-shapers.js';
import { shapeCandidateBrief } from '../tools/candidate-shapers.js';
import { AT, CAND, CAPS, execute, expectNoPii, fakeRoutes, PII, ROLE, timeIt, USER } from './s7-helpers.js';

const ctx: HikuToolContext = { userId: USER, role: 'admin', conversationId: 'c', turnId: 'turn-s7', step: 1, idx: 0, callId: 'call', signal: new AbortController().signal };

const NAMES = ['ashby.workflows', 'audit.recent', 'candidate.brief', 'candidates.summary', 'lexy.meet_bookings', 'lexy.rounds', 'lexy.settings', 'lexy.usage', 'phone.calendar', 'recordings.health'];
const ADMIN_ONLY = ['audit.recent', 'lexy.settings', 'lexy.usage', 'recordings.health'];

function world() {
  const call = vi.fn(async (..._args: unknown[]) => ({ status: 'ok' as const, raw: {}, httpStatus: 200 }));
  const list = createMonitorTools({ routes: { call } });
  return { list, call, registry: new HikuToolRegistry(list) };
}

// ── fixtures: what the real routes answer, with personal data planted everywhere ──

const calendarAnswer = {
  ok: true, enabled: true, range: { from: '2026-12-01T18:30:00.000Z', to: '2026-12-03T18:30:00.000Z' }, count: 3, truncated: false,
  window: { time_zone: 'Asia/Kolkata', open_ist: '09:00', close_ist: '21:00' },
  appointments: [
    { id: 'a1', engagement_id: 'e1', starts_at: '2026-12-02T05:00:00.000Z', ist_date: '2026-12-02', ist_start: '10:30', status: 'scheduled', source: 'hr_manual', cancel_reason: PII.reason, engagement_state: 'scheduled', role_id: ROLE, candidate: { id: CAND, name: PII.name, status: 'screening', reference: PII.email } },
    { id: 'a2', engagement_id: 'e2', starts_at: '2026-12-02T06:00:00.000Z', ist_date: '2026-12-02', ist_start: '11:30', status: 'cancelled', source: PII.phone, cancel_reason: PII.reason, engagement_state: 'closed', role_id: ROLE, candidate: { id: CAND, name: PII.name, status: 'x', reference: PII.phone } },
    { id: 'a3', engagement_id: 'e3', starts_at: '2026-12-03T06:00:00.000Z', ist_date: '2026-12-03', ist_start: '11:30', status: 'scheduled', engagement_state: PII.name, role_id: 'not-a-uuid', candidate: { id: 'not-a-uuid', name: PII.name } },
  ],
};

const workflowsAnswer = {
  ok: true, truncated: false,
  workflows: [
    { applicationLinkId: 'l1', externalApplicationId: PII.email, externalJobId: 'job_A', lifecycle: 'screening', terminalState: null, ingestionState: 'done', operations: [{ id: 'o1', type: 'writeback', state: 'failed', errorCode: 'x' }, { id: 'o2', type: 'tag', state: 'pending', errorCode: null }], sessionStatus: 'completed', heldForEvidence: true, updatedAt: '2026-12-02T00:00:00Z' },
    { applicationLinkId: 'l2', externalApplicationId: PII.name, externalJobId: 'job_A', lifecycle: 'writeback_pending', terminalState: 'archived', operations: [], updatedAt: '2026-12-02T00:00:00Z' },
    { applicationLinkId: 'l3', externalApplicationId: 'x', externalJobId: `bad job ${PII.name}`, lifecycle: PII.name, operations: [{ state: 'failed' }], updatedAt: 'x' },
  ],
};

const roundsAnswer = {
  view: 'to-review', sort: 'oldest', page: 1, page_size: 50, total: 2, counts: { 'to-review': 2, 'in-progress': 1, reviewed: 4, all: 7 }, r1_deployed: true,
  rounds: [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', candidate_id: CAND, candidate_name: PII.name, status: 'completed', channel: 'meet', attempts_allowed: 3, attempts_counted: 1, recommendation: 'advance', overall: 3.4, status_write: null, scores_withheld: false, is_staff_dry_run: false, attempts: [{ transcript: PII.transcript }], result: { label: PII.summary } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', candidate_id: CAND, candidate_name: PII.email, status: 'completed', channel: PII.phone, recommendation: PII.rationale },
  ],
};

const meetAnswer = {
  meet_enabled: true, next_cursor: 'abc',
  bookings: [
    { id: 'b1', candidate_id: CAND, round_id: 'r', status: 'bot_scheduled', reason: 'eligible', start_at: '2026-12-02T04:00:00.000Z', source: 'ashby', staff_trial: true, video_source: 'speaker' },
    { id: 'b2', candidate_id: CAND, status: 'completed', start_at: '2026-12-02T20:00:00.000Z', source: 'public_page', staff_trial: false, name: PII.name },
  ],
};

const usageAnswer = { month_start: '2026-12-01', monthly_cap_minutes: 4000, pause_line_minutes: 3800, minutes_used: 812.5, sends_left: 14, livekit_target: 'cloud', pool_check_applies: true, dashboard_read_at: '2026-12-02T00:00:00Z', runtime: { enabled: true, status: 'enabled', reason: PII.name }, owner: PII.email };
const settingsAnswer = { singleton: true, enabled: true, paused: false, auto_status_enabled: true, advance_threshold: '65.00', hold_threshold: 45, monthly_cap_minutes: 4000, max_concurrent_sessions: 5, livekit_target: 'r1', recording_mode: 'mixed', updated_by: USER, integrity_rules: { note: PII.name }, browser_worker_pool_size: 2, runtime: { enabled: true, status: 'enabled', integrity_mode: 'observe' } };
const summaryAnswer = { assessed_count: 42, average_score: 3.1, recommendation_distribution: { advance: 10, hold: 20, reject: 12, other: PII.name } };
const S_PHONE = '5a5a5a5a-0000-4000-8000-000000000001';
const S_R1 = '5a5a5a5a-0000-4000-8000-000000000002';
const candidateAnswer = {
  candidate: {
    id: CAND, name: PII.name, email: PII.email, phone: PII.phone, resume_text: PII.resume, status: 'screened', owner_id: USER, notes: PII.reason,
    dial_count: 2, phone_state: 'completed', phone_state_reason: 'scored', last_dialed_at: '2026-12-02T00:00:00Z', intake_type: 'ashby', decision_use_blocked_at: null,
  },
  sessions: [
    { id: S_R1, status: 'completed', interview_round_id: 'aaaaaaaa-0000-4000-8000-000000000009', transcript: PII.transcript },
    { id: S_PHONE, status: 'completed', interview_round_id: null, transcript: PII.transcript, candidate_words: 120 },
  ],
  assessments: [
    // Newest first, as the route orders them: Lexy's R1 assessment is never the phone verdict (review S3).
    { id: 'x2', session_id: S_R1, recommendation: 'advance', overall_score: 3.9, weighted_score_5: 4.5, metric_results: [{ metric: { key: 'closing' }, score: 4 }] },
    {
      id: 'x1', session_id: S_PHONE, recommendation: 'hold', overall_score: 2.75, weighted_score_5: 3.2, scoring_status: 'complete', summary: PII.summary, raw: { quote: PII.transcript },
      english: { comment: PII.rationale }, metric_results: [{ metric: { key: 'communication', name: PII.label }, score: 3, evidenceStatus: 'scored', rationale: PII.rationale, evidence: [PII.transcript] }, { metric: { key: 'Bad Key' }, score: 1 }],
    },
    { id: 'x0', session_id: S_PHONE, recommendation: 'reject', overall_score: 1 },
    { id: 'xx', session_id: '5a5a5a5a-0000-4000-8000-00000000000f', recommendation: 'advance', overall_score: 4 },
  ],
  role_title: PII.label,
};
const auditAnswer = { audit: [{ id: 'e1', action: 'resource_read', actor_type: 'recruiter', actor_id: USER, target_type: 'candidate', target_id: CAND, result: 'success', created_at: '2026-12-02T00:00:00Z' }, { action: PII.email, target_type: PII.name, result: 'failure', created_at: 'x' }] };
const recordingsAnswer = { worker: { enabled: true, running: true, loops: [{ name: 'x' }] }, halt: { halted: false, reason: null, since: null, degraded: false }, backlog: { stuckCount: 1, oldestStuckAgeSec: 30, exhaustedCount: 0, deferredByReason: { quota: 2, [PII.name]: 3 }, queueDepth: 4, oldestScheduledAt: 'x', oldestQueuedAgeSec: 9, dlqDepth: 0 }, degraded: false, reasons: ['ok_code', PII.name] };

describe('the monitoring catalogue', () => {
  it('is the ten S7 reads, all read / reads, strict, fixed labels, no at sign', () => {
    const { list, registry } = world();
    expect(list.map((t) => t.name).sort()).toEqual(NAMES);
    expect(registry.size).toBe(10);
    for (const t of list) {
      expect(t.class).toBe('read');
      expect(t.capability).toBe('reads');
      expect(t.labelFor).toBeUndefined();
      expect(`${t.name}${t.description}${t.label}`).not.toContain(AT);
    }
    const a = buildSystemPrompt(loadSystemPromptText(), registry).text;
    expect(a).not.toContain(AT);
    expect(a).toBe(buildSystemPrompt(loadSystemPromptText(), world().registry).text);
  });

  it('roles: viewer nothing; interviewer the six staff reads; admin all ten', () => {
    const { registry } = world();
    expect(registry.enabledFor({ role: 'viewer', capabilities: CAPS })).toEqual([]);
    expect(registry.enabledFor({ role: 'interviewer', capabilities: CAPS }).sort()).toEqual(NAMES.filter((n) => !ADMIN_ONLY.includes(n)));
    expect(registry.enabledFor({ role: 'admin', capabilities: CAPS }).sort()).toEqual(NAMES);
    expect(registry.enabledFor({ role: 'admin', capabilities: { ...CAPS, reads: false } })).toEqual([]);
  });

  it('an interviewer calling an admin read is refused before any request', async () => {
    const w = world();
    for (const tool of ADMIN_ONLY) {
      const { outcome } = await execute(w.registry, tool, {}, { role: 'interviewer' });
      expect(outcome).toMatchObject({ kind: 'refused', code: 'role_not_allowed' });
    }
    const { outcome } = await execute(w.registry, 'candidate.brief', { candidate_id: CAND }, { role: 'viewer' });
    expect(outcome).toMatchObject({ kind: 'refused', code: 'role_not_allowed' });
    expect(w.call).not.toHaveBeenCalled();
  });

  it('schemas refuse bad dates, reversed and over-long ranges, unknown views and extra keys', () => {
    const { registry } = world();
    const access = { role: 'admin' as const, capabilities: CAPS };
    const bad: Array<[string, unknown]> = [
      ['phone.calendar', { from: '2026-12-01' }],
      ['phone.calendar', { from: '2026-02-30', to: '2026-03-01' }],
      ['phone.calendar', { from: '2026-12-10', to: '2026-12-01' }],
      ['phone.calendar', { from: '2026-01-01', to: '2026-02-01' }],
      ['phone.calendar', { from: '2026-12-01T00:00:00Z', to: '2026-12-02' }],
      ['lexy.rounds', { view: 'everything' }],
      ['lexy.meet_bookings', { from: '2026-01-01', to: '2027-01-01' }],
      ['lexy.meet_bookings', { status: 'nope' }],
      ['candidate.brief', { candidate_id: '../admin' }],
      ['candidate.brief', { candidate_id: CAND, name: 'x' }],
      ['audit.recent', { limit: 500 }],
      ['recordings.health', { path: '/api/x' }],
    ];
    for (const [tool, args] of bad) expect(registry.check({ tool, args }, access), `${tool} ${JSON.stringify(args)}`).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'phone.calendar', args: { from: '2026-12-01', to: '2026-12-31' } }, access)).toMatchObject({ ok: true });
  });
});

describe('each tool calls exactly its route', () => {
  it('with the validated query, IST days turned into UTC instants', async () => {
    const f = fakeRoutes(Object.values(HIKU_MONITOR_ROUTES));
    const registry = new HikuToolRegistry(createMonitorTools({ routes: f.client }));
    const run = (name: string, args: Record<string, unknown>) => registry.get(name)!.handler(args, ctx);
    await run('phone.calendar', { from: '2026-12-02', to: '2026-12-03' });
    await run('ashby.workflows', {});
    await run('lexy.rounds', {});
    await run('lexy.meet_bookings', { from: '2026-12-02', to: '2026-12-02', status: 'completed' });
    await run('lexy.usage', {});
    await run('lexy.settings', {});
    await run('candidates.summary', {});
    await run('candidate.brief', { candidate_id: CAND });
    await run('audit.recent', {});
    await run('recordings.health', {});
    expect(f.seen).toEqual([
      '/api/phone/calendar?from=2026-12-01T18%3A30%3A00.000Z&to=2026-12-03T18%3A30%3A00.000Z',
      '/api/integrations/ashby/mission-control/workflows?limit=200',
      '/api/interview-rounds?page_size=50&view=to-review',
      '/api/interview-rounds/meet-bookings?from=2026-12-01T18%3A30%3A00.000Z&limit=100&status=completed&to=2026-12-02T18%3A30%3A00.000Z',
      '/api/admin/r1/usage',
      '/api/admin/r1/settings',
      '/api/candidates/summary',
      `/api/candidates/${CAND}`,
      '/api/admin/audit?limit=20',
      '/api/recordings/health',
    ]);
    expect(istDayStartIso('2026-12-14')).toBe('2026-12-13T18:30:00.000Z');
  });

  it('maps 400, 403, 404, 429 and 500 as the read tools do; the shaper never runs on a failure', async () => {
    const cases: Array<[number, Record<string, unknown>]> = [
      [400, { kind: 'failed', code: 'bad_request', httpStatus: 400 }],
      [403, { kind: 'failed', code: 'forbidden', httpStatus: 403 }],
      [404, { kind: 'failed', code: 'not_found', httpStatus: 404 }],
      [429, { kind: 'rate_limited', retryAfterS: 7 }],
      [500, { kind: 'failed', code: 'route_error', httpStatus: 500 }],
    ];
    for (const [status, expected] of cases) {
      const f = fakeRoutes(Object.values(HIKU_MONITOR_ROUTES));
      f.answers.set(`/api/candidates/${CAND}`, { status, body: candidateAnswer });
      const registry = new HikuToolRegistry(createMonitorTools({ routes: f.client }));
      const { outcome, recorder } = await execute(registry, 'candidate.brief', { candidate_id: CAND }, { role: 'interviewer' });
      expect(outcome, String(status)).toMatchObject(expected);
      expectNoPii(recorder.rows);
    }
  });

  it('an interviewer asking for another owner\'s candidate gets the route 404 as a failure, nothing else', async () => {
    const f = fakeRoutes(Object.values(HIKU_MONITOR_ROUTES));
    // The page route answers 404 for a candidate the interviewer does not own (no answer set here).
    const registry = new HikuToolRegistry(createMonitorTools({ routes: f.client }));
    const { outcome } = await execute(registry, 'candidate.brief', { candidate_id: CAND }, { role: 'interviewer' });
    expect(outcome).toMatchObject({ kind: 'failed', code: 'not_found', httpStatus: 404 });
    expect(f.seen).toEqual([`/api/candidates/${CAND}`]);
  });
});

describe('the shapers keep allow-listed counts, states and codes only', () => {
  it('phone.calendar: counts per day and status, candidate refs and names only', () => {
    const s = shapePhoneCalendar(calendarAnswer);
    // R68: the name the route gives reaches the model; nothing else personal, and never the stored summary.
    expectNoPii({ ...s, data: { ...s.data, appointments: (s.data.appointments as Array<Record<string, unknown>>).map(({ name: _name, ...a }) => a) } });
    expectNoPii(s.summary);
    expect(s.data).toMatchObject({
      enabled: true, count: 3, truncated: false,
      by_day: { '2026-12-02': { scheduled: 1, cancelled: 1 }, '2026-12-03': { scheduled: 1 } },
      by_status: { scheduled: 2, cancelled: 1 },
    });
    expect((s.data.appointments as unknown[])[0]).toEqual({ ref: `cand:${CAND}`, name: PII.name, ist_date: '2026-12-02', ist_start: '10:30', status: 'scheduled', engagement_state: 'scheduled', role_id: ROLE });
    expect((s.data.appointments as Array<Record<string, unknown>>)[2]).toMatchObject({ ref: null, engagement_state: null, role_id: null });
  });

  it('ashby.workflows: counts by lifecycle, terminal state and job; failing operations; no application id', () => {
    const s = shapeAshbyWorkflows(workflowsAnswer);
    expectNoPii(s);
    expect(s.data).toMatchObject({ total: 3, operations_failed: 2, operations_pending: 1, held_for_evidence: 1, by_lifecycle: { screening: 1, writeback_pending: 1, unknown: 1 }, by_terminal_state: { archived: 1 } });
    expect(JSON.stringify(s)).not.toContain('l1');
    expect(s.data.jobs).toEqual([
      { external_job_id: 'job_A', total: 2, by_lifecycle: { screening: 1, writeback_pending: 1 }, operations_failed: 1 },
      { external_job_id: null, total: 1, by_lifecycle: { unknown: 1 }, operations_failed: 1 },
    ]);
  });

  it('lexy.rounds: view counts, status counts, round refs with names, no transcripts', () => {
    const s = shapeLexyRounds(roundsAnswer);
    // R68: a name-shaped name reaches the model; an address in the name field does not; the summary has none.
    expectNoPii({ ...s, data: { ...s.data, rounds: (s.data.rounds as Array<Record<string, unknown>>).map(({ name: _name, ...r }) => r) } });
    expectNoPii(s.summary);
    expect((s.data.rounds as Array<Record<string, unknown>>).map((r) => r.name)).toEqual([PII.name, null]);
    expect(s.data).toMatchObject({ view: 'to-review', total: 2, counts: { 'to-review': 2, 'in-progress': 1, reviewed: 4, all: 7 }, by_status_this_page: { completed: 2 }, r1_deployed: true });
    expect((s.data.rounds as unknown[])[0]).toEqual({ round_id: 'aaaaaaaa-0000-4000-8000-000000000001', ref: `cand:${CAND}`, name: PII.name, status: 'completed', channel: 'meet', attempts_counted: 1, attempts_allowed: 3, recommendation: 'advance', status_write: null, scores_withheld: false, staff_dry_run: false });
    expect((s.data.rounds as Array<Record<string, unknown>>)[1]).toMatchObject({ channel: null, recommendation: null });
  });

  it('lexy.meet_bookings: counts by IST day, status and source; staff trials; no refs', () => {
    const s = shapeMeetBookings(meetAnswer);
    expectNoPii(s);
    expect(JSON.stringify(s)).not.toContain(CAND);
    expect(s.data).toEqual({ meet_enabled: true, count: 2, more: true, by_day: { '2026-12-02': { bot_scheduled: 1 }, '2026-12-03': { completed: 1 } }, by_status: { bot_scheduled: 1, completed: 1 }, by_source: { ashby: 1, public_page: 1 }, staff_trials: 1 });
  });

  it('lexy.usage and lexy.settings: numbers, flags and codes', () => {
    const u = shapeLexyUsage(usageAnswer);
    const st = shapeLexySettings(settingsAnswer);
    expectNoPii([u, st]);
    expect(JSON.stringify(st)).not.toContain(USER);
    expect(u.data).toMatchObject({ month_start: '2026-12-01', monthly_cap_minutes: 4000, minutes_used: 812.5, sends_left: 14, livekit_target: 'cloud', r1_enabled: true, minutes_reserved: null });
    expect(st.data).toEqual({
      enabled: true, paused: false, auto_status_enabled: true, advance_threshold: 65, hold_threshold: 45, monthly_cap_minutes: 4000, pause_line_minutes: null,
      max_concurrent_sessions: 5, browser_worker_pool_size: 2, livekit_target: 'r1', recording_mode: 'mixed', integrity_mode: 'observe', r1_enabled: true,
    });
  });

  it('candidates.summary: aggregates only', () => {
    const s = shapeCandidatesSummary(summaryAnswer);
    expectNoPii(s);
    expect(s.data).toEqual({ assessed_count: 42, average_score: 3.1, recommendation_distribution: { advance: 10, hold: 20, reject: 12 } });
  });

  it('candidate.brief (R68): name and contacts in data, candidate and scorer text only untrusted, nothing personal stored', () => {
    const s = shapeCandidateBrief(candidateAnswer, { candidate_id: CAND });
    expect(JSON.stringify(s)).not.toContain(USER);
    expect(s.data).toMatchObject({
      ref: `cand:${CAND}`, name: PII.name, email: PII.email, phone: null, status: 'screened', phone_state: 'completed', phone_state_reason: 'scored', dial_count: 2,
      session_count: 2, christy_assessment_count: 2, lexy_assessment_count: 1, scores_withheld: false, lexy_rounds: null,
    });
    const screenings = s.data.christy_screenings as Array<Record<string, unknown>>;
    expect(screenings).toHaveLength(2);
    expect(screenings[0]).toMatchObject({ verdict: 'Borderline', overall_score: 2.75, weighted_score: 3.2, scoring_status: 'complete', metrics: [{ key: 'communication', level: 3, evidence_status: 'scored' }] });
    expect(screenings[1]).toMatchObject({ verdict: 'Reject', overall_score: 1, metrics: [] });
    const data = JSON.stringify(s.data);
    for (const marker of ['RESUME-BODY', 'TRANSCRIPT-BODY', 'SUMMARY-BY', 'RATIONALE-BY', 'REASON-WRITTEN', 'Rahul']) expect(data, marker).not.toContain(marker);
    const reasons = s.untrusted?.find((u) => u.source === 'scorecard_reasons')?.text ?? '';
    expect(reasons).toContain('SUMMARY-BY-SCORER she was confident');
    expect(reasons).toContain('RATIONALE-BY-SCORER strong closing');
    expectNoPii(s.summary);
    expect(shapeCandidateBrief({}, { candidate_id: CAND }).data).toMatchObject({ ref: `cand:${CAND}`, christy_screenings: [], scores_withheld: true });
  });

  it('candidate.brief (R60, review F1): a decision-use block withholds every verdict and score', () => {
    const blocked = { ...candidateAnswer, candidate: { ...candidateAnswer.candidate, decision_use_blocked_at: '2026-12-10T00:00:00Z' } };
    const s = shapeCandidateBrief(blocked, { candidate_id: CAND });
    expect(s.data).toMatchObject({ scores_withheld: true, christy_screenings: [] });
    expect((s.untrusted ?? []).some((u) => u.source === 'scorecard_reasons')).toBe(false);
    for (const leak of ['hold', '2.75', '3.2', 'communication', '"advance"', '3.9']) expect(JSON.stringify(s), leak).not.toContain(leak);
    expect(s.summary).toMatchObject({ scores_withheld: true });
    // A candidate row without the field cannot prove the result may be shown (fail closed).
    const { decision_use_blocked_at: _b, ...noField } = candidateAnswer.candidate;
    expect(shapeCandidateBrief({ ...candidateAnswer, candidate: noField }, { candidate_id: CAND }).data).toMatchObject({ scores_withheld: true, christy_screenings: [] });
  });

  it('candidate.brief (review S3): an R1 assessment or one on an unlisted session is never the phone verdict', () => {
    const onlyR1 = { ...candidateAnswer, assessments: [candidateAnswer.assessments[0], candidateAnswer.assessments[3]] };
    expect(shapeCandidateBrief(onlyR1, { candidate_id: CAND }).data).toMatchObject({ christy_screenings: [], christy_assessment_count: 0, lexy_assessment_count: 1, scores_withheld: false });
  });

  it('lexy.rounds (R60): a withheld round shows no recommendation or status, whatever the route row carries', () => {
    const s = shapeLexyRounds({ rounds: [
      { id: 'aaaaaaaa-0000-4000-8000-000000000003', candidate_id: CAND, status: 'completed', recommendation: 'reject', status_write: 'rejected', scores_withheld: true },
      { id: 'aaaaaaaa-0000-4000-8000-000000000004', candidate_id: CAND, status: 'completed', recommendation: 'advance', status_write: 'advanced' },
    ] });
    expect(s.data.rounds).toEqual([
      expect.objectContaining({ recommendation: null, status_write: null, scores_withheld: true }),
      expect.objectContaining({ recommendation: null, status_write: null, scores_withheld: true }),
    ]);
  });

  it('counters have no prototype: a code named constructor is just a count', () => {
    const s = shapeAuditRecent({ audit: [{ action: 'constructor', result: 'constructor' }, { action: 'constructor', result: 'success' }] });
    expect(JSON.parse(JSON.stringify(s.data.by_action))).toEqual({ constructor: 2 });
    expect(JSON.parse(JSON.stringify(s.data.by_result))).toEqual({ constructor: 1, success: 1 });
  });

  it('audit.recent: action, target type, result and time; no actor, no target id', () => {
    const s = shapeAuditRecent(auditAnswer);
    expectNoPii(s);
    expect(JSON.stringify(s)).not.toContain(USER);
    expect(JSON.stringify(s)).not.toContain(CAND);
    expect(s.data.events).toEqual([
      { action: 'resource_read', target_type: 'candidate', result: 'success', at: '2026-12-02T00:00:00.000Z' },
      { action: null, target_type: null, result: 'failure', at: null },
    ]);
  });

  it('recordings.health: flags, codes, counts', () => {
    const s = shapeRecordingsHealth(recordingsAnswer);
    expectNoPii(s);
    expect(s.data).toMatchObject({ degraded: false, reasons: ['ok_code'], worker: { enabled: true, running: true, loops: 1 }, backlog: { stuck: 1, deferred_by_reason: { quota: 2 }, queue_depth: 4, dlq_depth: 0 } });
  });

  it('a hostile or empty answer never throws and yields empty counts', () => {
    for (const raw of [null, undefined, 'x', 42, [], { appointments: 'x', workflows: {}, rounds: null, bookings: 7, audit: 'y' }]) {
      for (const shape of [shapePhoneCalendar, shapeAshbyWorkflows, shapeLexyRounds, shapeMeetBookings, shapeLexyUsage, shapeLexySettings, shapeCandidatesSummary, shapeAuditRecent, shapeRecordingsHealth]) {
        expect(() => shape(raw)).not.toThrow();
      }
      expect(() => shapeCandidateBrief(raw, { candidate_id: CAND })).not.toThrow();
    }
  });
});

describe('R51: every shaper stays under 50 ms on worst-case input', () => {
  it('huge strings and long lists', () => {
    const huge = 'a'.repeat(200_000);
    const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
    // Shared inner lists (by reference), so the fixture itself stays small in memory.
    const ops = many(200, () => ({ state: huge }));
    const metrics = many(500, () => ({ metric: { key: huge }, evidenceStatus: huge }));
    const inputs: Array<[string, (raw: unknown) => unknown, unknown]> = [
      ['phone.calendar', (raw) => shapePhoneCalendar(raw), { appointments: many(5_000, () => ({ ist_date: huge, starts_at: huge, status: huge, ist_start: huge, engagement_state: huge, role_id: huge, candidate: { id: huge, name: huge } })) }],
      ['ashby.workflows', (raw) => shapeAshbyWorkflows(raw), { workflows: many(5_000, (i) => ({ externalJobId: `${i}${huge}`, lifecycle: huge, terminalState: huge, operations: ops })) }],
      ['lexy.rounds', (raw) => shapeLexyRounds(raw), { rounds: many(5_000, () => ({ id: huge, candidate_id: huge, status: huge, recommendation: huge, channel: huge })), counts: { all: huge } }],
      ['lexy.meet_bookings', (raw) => shapeMeetBookings(raw), { bookings: many(5_000, () => ({ status: huge, start_at: huge, source: huge })) }],
      ['lexy.usage', (raw) => shapeLexyUsage(raw), { month_start: huge, runtime: { enabled: huge } }],
      ['lexy.settings', (raw) => shapeLexySettings(raw), { advance_threshold: huge, recording_mode: huge, runtime: { integrity_mode: huge } }],
      ['candidates.summary', (raw) => shapeCandidatesSummary(raw), { recommendation_distribution: { advance: huge } }],
      ['candidate.brief', (raw) => shapeCandidateBrief(raw, { candidate_id: CAND }), { candidate: { id: huge, status: huge, phone_state: huge }, sessions: many(5_000, () => ({ status: huge })), assessments: many(5_000, () => ({ recommendation: huge, metric_results: metrics })) }],
      ['audit.recent', (raw) => shapeAuditRecent(raw), { audit: many(5_000, () => ({ action: huge, target_type: huge, result: huge, created_at: huge })) }],
      ['recordings.health', (raw) => shapeRecordingsHealth(raw), { reasons: many(5_000, () => huge), backlog: { deferredByReason: Object.fromEntries(many(5_000, (i) => [`k${i}${huge.slice(0, 100)}`, i])) }, worker: { loops: many(5_000, () => huge) } }],
    ];
    for (const [name, shape, raw] of inputs) {
      shape(raw); // warm-up (JIT)
      // The best of three: the budget is the work done, not the machine's scheduling noise.
      const ms = Math.min(timeIt(() => shape(raw)), timeIt(() => shape(raw)), timeIt(() => shape(raw)));
      expect(ms, name).toBeLessThan(50);
    }
  });
});

describe('lexy.meet_bookings window (review S4)', () => {
  it('no dates: the last 14 IST days, today included, stated in the result; one date alone is refused', async () => {
    const f = fakeRoutes(Object.values(HIKU_MONITOR_ROUTES));
    f.answers.set('/api/interview-rounds/meet-bookings', { status: 200, body: { meet_enabled: true, next_cursor: null, bookings: [] } });
    // 2026-12-14 12:00 IST.
    const registry = new HikuToolRegistry(createMonitorTools({ routes: f.client, clock: () => Date.parse('2026-12-14T06:30:00.000Z') }));
    const { outcome } = await execute(registry, 'lexy.meet_bookings', {});
    expect(f.seen).toEqual(['/api/interview-rounds/meet-bookings?from=2026-11-30T18%3A30%3A00.000Z&limit=100&to=2026-12-14T18%3A30%3A00.000Z']);
    expect(outcome).toMatchObject({ kind: 'ok', result: { data: { from: '2026-12-01', to: '2026-12-14', count: 0, more: false } } });
    expect(registry.check({ tool: 'lexy.meet_bookings', args: { from: '2026-12-01' } }, { role: 'admin', capabilities: CAPS })).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});
