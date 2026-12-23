/**
 * M047 S8 unit tests: the go-live tools' declarations (registry rules, roles, switches, claim kinds,
 * material fields, read-back sizes), the closed route list (no archive, no backlog confirm, no stage
 * writes, no retries, no invite), the body check before any POST, the shapers (ids and codes in
 * `data`, other people's text only in `untrusted`), and the R51 time budget on worst-case input.
 * No network: the route client is a recording fake.
 */

import { describe, expect, it } from 'vitest';
import { HIKU_PAUSE_REASONS, pauseReasonForRoute, type HikuPauseReason } from '../go-live-messages.js';
import { claimKindOf, claimKindsForTargets, findLiveClaims } from '../guards/claims.js';
import { HikuRouteClient } from '../route-client.js';
import { HikuToolRegistry, type HikuLiveTool, type HikuToolContext } from '../tools/registry.js';
import {
  createGoLiveTools,
  HIKU_GO_LIVE_ROUTE_LIST,
  HIKU_GO_LIVE_ROUTES,
  jobMapped,
  mappingsFrom,
  phoneFrom,
  postChecked,
  readinessStep,
  shapeBacklog,
  shapeJobs,
  shapeStages,
} from '../tools/go-live-tools.js';
import { HIKU_TOOL_ROUTES } from '../tools/setup-tools.js';

const AT = String.fromCharCode(64);
const CHRISTY_STAGE = '2358dbcc-394f-45d5-90e4-2bc9af468740';
const ROLE = '10000000-0000-4000-8000-000000000001';

function recordingRoutes() {
  const calls: Array<{ method: string; template: string; params: unknown; body: unknown }> = [];
  return {
    calls,
    routes: {
      call: async (method: string, template: string, params: unknown, body: unknown) => {
        calls.push({ method, template, params, body });
        return { status: 'ok' as const, raw: {} };
      },
    },
  };
}

const ctx: HikuToolContext = {
  userId: '11111111-1111-4111-8111-111111111111', role: 'admin', conversationId: 'c', turnId: 't', step: 1, idx: 0, callId: 'x',
  signal: new AbortController().signal,
};

describe('declarations', () => {
  const tools = createGoLiveTools(recordingRoutes() as never);
  const byName = new Map(tools.map((t) => [t.name, t]));

  it('the registry accepts all eight (strict schemas, fixed labels, verify on every live tool, no at sign)', () => {
    const registry = new HikuToolRegistry(tools);
    expect(registry.size).toBe(8);
    for (const t of tools) {
      expect(t.description).not.toContain(AT);
      expect(t.label.length).toBeLessThanOrEqual(80);
    }
  });

  it.each([
    ['ashby.create_mapping', 'ashby_go_live', ['map'], ['role_id', 'external_job_id', 'job_title', 'current_mapping', 'stage_in_plan'], 1, 'Map it, paused'],
    ['ashby.enable_mapping', 'ashby_go_live', ['live', 'christy'], ['mapping_status', 'role_id', 'external_job_id', 'halted', 'phone_enabled', 'bot_type', 'question_count', 'questions_hash', 'scorecard_version_id'], 3, 'Go live'],
    ['ashby.pause_mapping', 'ashby_go_live', ['job_pause'], ['mapping_status', 'role_id', 'external_job_id'], 1, 'Pause calls'],
    ['ashby.map_ai_interview', 'lexy_go_live', ['lexy', 'live'], ['external_job_id', 'job_title', 'job_status', 'current_mapping'], 1, 'Put Lexy on'],
  ] as const)('%s: live, admin only, %s, claims %j, material %j, %i read-back(s), button "%s", checked on Live Jobs', (name, capability, kinds, material, reads, label) => {
    const t = byName.get(name) as HikuLiveTool;
    expect(t.class).toBe('live');
    expect(t.roles).toEqual(['admin']);
    expect(t.capability).toBe(capability);
    expect(t.claimKinds).toEqual(kinds);
    expect(t.materialFields).toEqual(material);
    expect(t.verify?.reads).toBe(reads);
    expect(t.confirmLabel).toBe(label);
    expect(t.checkWhere).toBe('Live Jobs');
    // S8 review S7: a preview that times out or throws is a definite refusal with this sentence.
    expect(t.previewFailedNotice).toBe("I couldn't check everything a go-live needs (a read didn't answer), so I didn't make a card. Try again in a minute.");
    // R67: only the pause (a tool that stops calls) never waits for an unresolved earlier attempt.
    expect(t.unresolvedBlocks).toBe(name === 'ashby.pause_mapping' ? false : undefined);
  });

  it('the reads: three registered for an admin, readiness for both, all on the reads switch', () => {
    for (const name of ['ashby.list_jobs', 'ashby.job_stages', 'ashby.backlog_preview']) {
      expect(byName.get(name)).toMatchObject({ class: 'read', roles: ['admin'], capability: 'reads' });
    }
    expect(byName.get('ashby.readiness')).toMatchObject({ class: 'read', roles: ['admin', 'interviewer'], capability: 'reads' });
  });

  it('strict inputs: unknown keys, a dot-segment job id (R42), a mapping id that is not a UUID, a note (no free text any more), a reason off the list are refused', () => {
    const registry = new HikuToolRegistry(tools);
    const access = { role: 'admin' as const, capabilities: { reads: true, reports: false, writes: false, live_edits: false, ashby_go_live: true, lexy_go_live: true, test_calls: false, dialler_control: false, dialler_resume: false } };
    const bad = [
      { tool: 'ashby.enable_mapping', args: { mapping_id: ROLE, extra: 1 } },
      { tool: 'ashby.enable_mapping', args: { mapping_id: 'not-a-uuid' } },
      { tool: 'ashby.job_stages', args: { external_job_id: '..' } },
      { tool: 'ashby.job_stages', args: { external_job_id: '.hidden' } },
      { tool: 'ashby.job_stages', args: { external_job_id: 'a/b' } },
      { tool: 'ashby.create_mapping', args: { external_job_id: 'job-1', role_id: ROLE, label: 'set by the model' } },
      { tool: 'ashby.map_ai_interview', args: { external_job_id: 'job-1', label: 'x' } },
      { tool: 'ashby.pause_mapping', args: { mapping_id: ROLE, reason: 'other', note: 'x' } },
      { tool: 'ashby.pause_mapping', args: { mapping_id: ROLE, reason: 'whatever' } },
    ];
    for (const call of bad) expect(registry.check(call, access), JSON.stringify(call)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(registry.check({ tool: 'ashby.pause_mapping', args: { mapping_id: ROLE, reason: 'testing' } }, access).ok).toBe(true);
    // Run-5 A2: the reason never holds up a pause card (optional; the handler and the card use `other`).
    expect(registry.check({ tool: 'ashby.pause_mapping', args: { mapping_id: ROLE } }, access)).toMatchObject({ ok: true, args: { mapping_id: ROLE } });
    expect(registry.check({ tool: 'ashby.job_stages', args: { external_job_id: 'abc:123_x.y-z' } }, access).ok).toBe(true);
  });

  it('switches off: refused before anything runs; an interviewer has what an admin has (M056)', () => {
    const registry = new HikuToolRegistry(tools);
    const off = { reads: true, reports: false, writes: false, live_edits: false, ashby_go_live: false, lexy_go_live: false, test_calls: false, dialler_control: false, dialler_resume: false };
    expect(registry.check({ tool: 'ashby.enable_mapping', args: { mapping_id: ROLE } }, { role: 'admin', capabilities: off })).toMatchObject({ ok: false, code: 'switched_off' });
    expect(registry.check({ tool: 'ashby.map_ai_interview', args: { external_job_id: 'j' } }, { role: 'admin', capabilities: { ...off, ashby_go_live: true } })).toMatchObject({ ok: false, code: 'switched_off' });
    expect(registry.check({ tool: 'ashby.enable_mapping', args: { mapping_id: ROLE } }, { role: 'interviewer', capabilities: off })).toMatchObject({ ok: false, code: 'switched_off' });
    expect(registry.check({ tool: 'ashby.enable_mapping', args: { mapping_id: ROLE } }, { role: 'interviewer', capabilities: { ...off, ashby_go_live: true } })).toMatchObject({ ok: true });
    expect(registry.check({ tool: 'ashby.enable_mapping', args: { mapping_id: ROLE } }, { role: 'viewer', capabilities: { ...off, ashby_go_live: true } })).toMatchObject({ ok: false, code: 'role_not_allowed' });
    expect(registry.enabledFor({ role: 'interviewer', capabilities: { ...off, ashby_go_live: true } })).toEqual(registry.enabledFor({ role: 'admin', capabilities: { ...off, ashby_go_live: true } }));
    expect(registry.enabledFor({ role: 'admin', capabilities: off }).filter((n) => n.startsWith('ashby.'))).toEqual(['ashby.backlog_preview', 'ashby.job_stages', 'ashby.list_jobs', 'ashby.readiness']);
  });

  it('every pause reason has a label, and the stored route reason fits the route (200 characters)', () => {
    for (const key of Object.keys(HIKU_PAUSE_REASONS) as HikuPauseReason[]) {
      expect(pauseReasonForRoute(key).length).toBeLessThanOrEqual(200);
      expect(pauseReasonForRoute(key)).toBe(`Paused from Ask Hiku: ${HIKU_PAUSE_REASONS[key]}`);
    }
  });
});

describe('the closed route list', () => {
  it('only the seven Live Jobs routes of the slice: no archive, backlog confirm, stage catalogue, retry, invite, cancel or DELETE', () => {
    const lines = HIKU_GO_LIVE_ROUTE_LIST.map((r) => `${r.method} ${r.template}`);
    expect(lines).toEqual([
      'GET /api/integrations/ashby/mission-control/jobs',
      'GET /api/integrations/ashby/mission-control/jobs/:externalJobId/stages',
      'POST /api/integrations/ashby/mission-control/mappings/:id/backlog/preview',
      'POST /api/integrations/ashby/mission-control/mappings',
      'POST /api/integrations/ashby/mission-control/mappings/:id/resume',
      'POST /api/integrations/ashby/mission-control/mappings/:id/pause',
      'POST /api/integrations/ashby/mission-control/mappings/interview',
    ]);
    for (const r of [...HIKU_TOOL_ROUTES, ...HIKU_GO_LIVE_ROUTE_LIST]) {
      expect(r.method).not.toBe('DELETE');
      expect(r.template).not.toMatch(/archive|backlog\/confirm|stage-catalog|retry|invite|cancel|progress|access-check|feedback-form|scorecard-binding/);
    }
    expect(HIKU_GO_LIVE_ROUTES.jobStages.params).toEqual({ externalJobId: 'opaque' });
  });

  it('the route client accepts the list (no dot segment, params match the templates)', () => {
    expect(() => new HikuRouteClient({ port: 1, maxPerTurn: 12, routes: [...HIKU_TOOL_ROUTES, ...HIKU_GO_LIVE_ROUTE_LIST] })).not.toThrow();
  });

  it('postChecked: a body the route would not take is refused before any request (a pre-send code)', async () => {
    const r = recordingRoutes();
    const deps = { routes: r.routes } as never;
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.mappingResume, { id: ROLE }, { reason: 'x' }, ctx)).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.mappingPause, { id: ROLE }, { reason: 'x'.repeat(201) }, ctx)).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.mappingCreate, {}, { external_job_id: 'job', role_id: ROLE, owner_id: ROLE }, ctx)).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.mappingInterview, {}, { external_job_id: '../x' }, ctx)).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.jobs, {}, {}, ctx)).toEqual({ status: 'failed', code: 'invalid_route_body' });
    expect(r.calls).toEqual([]);
    expect(await postChecked(deps, HIKU_GO_LIVE_ROUTES.mappingCreate, {}, { external_job_id: 'job', role_id: ROLE }, ctx)).toMatchObject({ status: 'ok' });
    expect(r.calls).toHaveLength(1);
  });
});

describe('shapers', () => {
  it('list_jobs: ids and statuses in data; titles (redacted) only as untrusted text; at most 30; the filter is on the title', () => {
    const jobs = Array.from({ length: 40 }, (_, i) => ({ id: `job-${i}`, title: `Sales role ${i} ${['hr', 'example.com'].join(AT)} 9876543210`, status: i % 2 ? 'Open' : 'Closed', openedAt: null, secret: 'x' }));
    jobs.push({ id: 'job-other', title: 'Engineer', status: 'Draft', openedAt: null, secret: 'x' });
    const shaped = shapeJobs({ ok: true, jobs, truncated: false, withheld: 3 }, { query: 'SALES' });
    expect(shaped.data).toMatchObject({ total: 40, truncated: true, withheld: 3 });
    expect((shaped.data.jobs as unknown[])).toHaveLength(30);
    expect((shaped.data.jobs as unknown[])[0]).toEqual({ external_job_id: 'job-0', status: 'closed' });
    expect(JSON.stringify(shaped.data)).not.toContain('Sales');
    const text = shaped.untrusted?.[0]?.text ?? '';
    expect(shaped.untrusted?.[0]?.source).toBe('ashby_job_titles');
    expect(text).toContain('job-1: Sales role 1');
    expect(text).not.toContain(AT);
    expect(text).not.toContain('9876543210');
    expect(JSON.stringify(shaped)).not.toContain('secret');
  });

  it('job_stages: which stage starts Christy; stage names only as untrusted text', () => {
    const shaped = shapeStages({ ok: true, stages: [{ id: 's-1', title: 'Review <b>', type: 'Active', orderInInterviewPlan: 0 }, { id: CHRISTY_STAGE, title: 'Hello Christy', type: 'Active', orderInInterviewPlan: 1 }] }, { external_job_id: 'job-1' });
    expect(shaped.data).toEqual({
      external_job_id: 'job-1',
      stages: [{ stage_id: 's-1', type: 'Active', order: 0, starts_christy: false }, { stage_id: CHRISTY_STAGE, type: 'Active', order: 1, starts_christy: true }],
      has_christy_stage: true,
      empty: false,
    });
    expect(shaped.untrusted?.[0]).toEqual({ source: 'ashby_stage_names', text: `s-1: Review <b>\n${CHRISTY_STAGE}: Hello Christy` });
  });

  it('backlog_preview: the count and the cap only (no run id, no stage id)', () => {
    const shaped = shapeBacklog({ ok: true, preview: { runId: 'r', mappingId: ROLE, externalJobId: 'j', stageId: 's', expectedCount: 12, cap: 500, expiresAt: '2026-12-14T00:00:00Z' } }, { mapping_id: ROLE });
    expect(shaped.data).toEqual({ mapping_id: ROLE, waiting_in_stage: 12, cap: 500 });
  });

  it('mappingsFrom / jobMapped: a cut list answers from mappedJobIds, and says "cannot tell" without them', () => {
    const page = mappingsFrom({ mappings: [{ id: ROLE, externalJobId: 'a', status: 'paused', kind: 'screening', roleId: ROLE }], truncated: true, mappedJobIds: ['a', 'b'] })!;
    expect(jobMapped(page, 'a')).toBe(true);
    expect(jobMapped(page, 'b')).toBe(true);
    expect(jobMapped(page, 'c')).toBe(false);
    expect(jobMapped({ ...page, mappedJobIds: null }, 'c')).toBeNull();
    expect(jobMapped({ ...page, truncated: false }, 'c')).toBe(false);
    expect(mappingsFrom({ nope: true })).toBeNull();
  });

  it('phoneFrom: an unreadable halt is null (unknown), never "not halted"', () => {
    expect(phoneFrom({ enabled: true, admission: null, window: { open_now: null } })).toMatchObject({ enabled: true, halted: null, windowOpen: null });
    expect(phoneFrom({ enabled: true, admission: { halted: true }, window: { open_now: true, open_ist: '09:00', close_ist: '21:00' } })).toEqual({ enabled: true, halted: true, windowOpen: true, openIst: '09:00', closeIst: '21:00' });
    expect(phoneFrom({ window: { open_ist: '9am' } }).openIst).toBeNull();
  });

  it('readinessStep: questions, scorecard, map, go live, live; an R1 agent is not a Christy agent', () => {
    const base = { id: ROLE, title: 't', botType: 'cold' as const, kind: null, ownerId: ROLE, questionCount: 3, questionsHash: 'h', hasScorecard: true, scorecardVersionId: ROLE };
    const m = (status: 'enabled' | 'paused') => ({ id: 'm', externalJobId: 'j', roleId: ROLE, status, kind: 'screening' as const, hasAiStage: true, hasTaStage: true });
    expect(readinessStep({ ...base, kind: 'r1' }, [])).toBe('not_a_christy_agent');
    expect(readinessStep({ ...base, questionCount: 0 }, [])).toBe('add_questions');
    expect(readinessStep({ ...base, hasScorecard: false }, [])).toBe('add_scorecard');
    expect(readinessStep(base, [])).toBe('map_job');
    expect(readinessStep(base, [m('paused')])).toBe('go_live');
    expect(readinessStep(base, [m('paused'), m('enabled')])).toBe('live');
  });

  it('R51: worst-case answers (1,000 jobs with 100,000-character titles, 1,000 mappings) shape in under 50 ms each', () => {
    const big = 'a'.repeat(50_000) + ` ${['x', 'y.example'].join(AT)} ` + '1'.repeat(40_000);
    const jobs = Array.from({ length: 1_200 }, (_, i) => ({ id: `job-${i}`, title: big, status: 'Open' }));
    const mappings = Array.from({ length: 1_200 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, externalJobId: `job-${i}`, status: 'enabled', kind: 'screening', roleId: ROLE, label: big }));
    // Warm the code paths once, then measure.
    shapeJobs({ ok: true, jobs: jobs.slice(0, 2) }, { query: 'a' });
    let start = performance.now();
    const shaped = shapeJobs({ ok: true, jobs }, { query: 'zzz' });
    const jobsMs = performance.now() - start;
    start = performance.now();
    mappingsFrom({ mappings, truncated: false });
    const mappingsMs = performance.now() - start;
    expect(shaped.data.total).toBe(0);
    expect(jobsMs).toBeLessThan(50);
    expect(mappingsMs).toBeLessThan(50);
  });
});

describe('the claims guard for the go-live kinds (S8 review S1, S2)', () => {
  it('claim kinds: "mapped" is map, Lexy is lexy, Christy put on a job is christy, a plain go-live is live', () => {
    expect(claimKindOf("I've mapped the job")).toBe('map');
    expect(claimKindOf("I've put Lexy on")).toBe('lexy');
    expect(claimKindOf("I've put Christy on")).toBe('christy');
    expect(claimKindOf("I've enabled the mapping")).toBe('live');
    expect(claimKindOf("I've put the job live")).toBe('live');
    expect(claimKindOf('Christy has stopped')).toBe('pause');
  });

  it('(a) a first-person claim stands as a claim even when a hedge word follows it in the clause', () => {
    const claims = findLiveClaims("I've put the job live and Christy will start calling.");
    expect(claims.map((c) => [c.pattern, c.kind, c.level])).toEqual([['first_person_live', 'live', 'always']]);
    // A hedge BEFORE the first-person phrase still makes it no claim.
    expect(findLiveClaims("If you confirm I've put the job live, that is all.")).toEqual([]);
  });

  it('(b) with a pause card unresolved, the pause forms are claims; without one they are not', () => {
    // A job pause card watches job_pause and the ambiguous pause (S10: watchKinds).
    const pause = new Set(['pause', 'job_pause'] as const);
    for (const s of ['Christy has stopped calling for that job.', 'Paused.', 'That job is paused now.', 'The job is paused.', "Done, Christy won't call anyone else on it."]) {
      expect(findLiveClaims(s, { stateful: pause }).map((c) => c.kind), s).toEqual([/\bjob\b/i.test(s) && !/won't/.test(s) ? 'job_pause' : 'pause']);
      expect(findLiveClaims(s), s).toEqual([]);
    }
    // A live card only: "Christy won't call anyone until you confirm" is no claim.
    expect(findLiveClaims("Christy won't call anyone until you confirm.", { stateful: new Set(['live'] as const) })).toEqual([]);
  });

  it('(c) claimKindsForTargets reads only the objects that name the target', () => {
    const data = { mappings: [{ id: 'aaa-1', status: 'enabled', live: true }, { id: 'bbb-2', status: 'paused', live: false }] };
    expect([...claimKindsForTargets(data, ['bbb-2'])].sort()).toEqual(['job_pause', 'pause']);
    expect([...claimKindsForTargets(data, ['aaa-1'])].sort()).toEqual(['live']);
    expect([...claimKindsForTargets(data, ['ccc-3'])]).toEqual([]);
  });
});
