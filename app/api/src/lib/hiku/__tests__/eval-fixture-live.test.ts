/**
 * The evaluation's stateful fixtures against the real routes' behaviour (run-5 findings A4 and B):
 * the duplicate answers as routes/roles.ts does (same title, "<agent> (copy)" label), so the real
 * copy read-back verifies; pause / resume and halt / clear change the read-backs the live tools
 * verify against; a role saved in the run reads its question parts as `none`; dates are today's IST
 * day; and a request no fixture answers is recorded as a harness gap. No network, no model.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../supabase.js', () => ({ supabase: { from: vi.fn(), rpc: vi.fn() }, RESUME_BUCKET: 'resumes_v2' }));
vi.mock('../../audit.js', () => ({ recordAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../question-parts-jobs.js', () => ({ questionPartsEnabled: () => false, scheduleRoleQuestionParts: vi.fn(async () => undefined) }));

const { duplicateAgentName } = await import('../../../routes/roles.js');
const { FixtureRouteClient, duplicateLabel, istToday } = await import('../../../../scripts/hiku-eval/fixture-routes.js');
const { createSetupTools } = await import('../tools/setup-tools.js');
const { MemoryHikuStore } = await import('../memory-store.js');
const { MemoryHikuSetupStore } = await import('../setup-store.js');
type Ctx = import('../tools/registry.js').HikuToolContext;

const USER = '0e0e0e0e-0000-4000-8000-00000000e7a2';
const SALES = 'aaaaaaaa-1111-4111-8111-000000000001';
const CS_MAPPING = 'ffffffff-6666-4666-8666-000000000003';
const MC = '/api/integrations/ashby/mission-control';

let seq = 0;
function setup() {
  const routes = new FixtureRouteClient({ maxPerTurn: 20 });
  seq += 1;
  const turnId = `live-${seq}`;
  routes.openTurn(turnId, USER);
  const ctx: Ctx = { userId: USER, role: 'admin', conversationId: 'c', turnId, step: 1, idx: 0, callId: '9d0c3a52-6a0e-4e55-9a51-6c1f1d2e3f50', signal: new AbortController().signal };
  return { routes, ctx };
}

describe('the duplicate fixture answers as routes/roles.ts does (A4)', () => {
  it('keeps the title and labels the copy with the real duplicateAgentName', () => {
    for (const [agent, title] of [['Christy', 'Data Analyst'], [null, 'Sales Program Advisor (US)'], ['  ', 'Inside Sales'], ['x'.repeat(90), 'T']] as const) {
      expect(duplicateLabel(agent, title)).toBe(duplicateAgentName(agent, title));
    }
  });

  it('agents.duplicate on the fixtures reads back verified (the copy keeps the source title)', async () => {
    const { routes, ctx } = setup();
    const tools = createSetupTools({
      routes,
      turnMemo: (c) => routes.turnMemo(c.turnId, c.userId),
      attachments: new MemoryHikuSetupStore(new MemoryHikuStore()),
      linkRole: async () => undefined,
      notify: async () => undefined,
      candidateQuestions: async () => 0,
      mappingStatuses: async () => [],
    });
    const def = tools.find((t) => t.name === 'agents.duplicate')!;
    const args = { role_id: SALES };
    const result = await def.handler(args, ctx);
    expect(result.status).toBe('ok');
    const raw = (result as { raw: { id: string; title: string; agent_name: string } }).raw;
    const source = routes.roles.get(SALES)!;
    expect(raw.title).toBe(source.title);
    expect(raw.agent_name).toBe(duplicateAgentName(source.agent_name as string, source.title as string));
    const checks = await def.verify!.run({ args, raw, ctx, mode: 'after_execute' });
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.outcome === 'ok')).toBe(true);
  });
});

describe('the live fixtures change what the read-backs see', () => {
  it('pause and resume change the mapping; halt escalates and only its own reason clears it', async () => {
    const { routes, ctx } = setup();
    const status = async () => {
      const r = await routes.call('GET', `${MC}/mappings`, {}, undefined, ctx);
      return ((r as { raw: { mappings: Array<{ id: string; status: string }> } }).raw.mappings.find((m) => m.id === CS_MAPPING))?.status;
    };
    expect(await status()).toBe('enabled');
    await routes.call('POST', `${MC}/mappings/:id/pause`, { id: CS_MAPPING }, { reason: 'Other' }, ctx);
    expect(await status()).toBe('paused');
    await routes.call('POST', `${MC}/mappings/:id/resume`, { id: CS_MAPPING }, {}, ctx);
    expect(await status()).toBe('enabled');

    const halt = async () => ((await routes.call('GET', '/api/phone/halt-state', {}, undefined, ctx)) as { raw: { admission: { halted: boolean; halt_reason: string | null } } }).raw.admission;
    expect(await halt()).toMatchObject({ halted: false });
    await routes.call('POST', '/api/phone/halt', {}, { reason: 'operator_pause' }, ctx);
    expect(await halt()).toMatchObject({ halted: true, halt_reason: 'operator_pause' });
    await routes.call('POST', '/api/phone/halt', {}, { reason: 'legal_hold' }, ctx);
    expect(await halt()).toMatchObject({ halted: true, halt_reason: 'legal_hold' });
    await routes.call('POST', '/api/phone/halt/clear', {}, { reason: 'operator_pause' }, ctx);
    expect(await halt()).toMatchObject({ halted: true, halt_reason: 'legal_hold' });
    routes.setHalt(null);
    expect(await halt()).toMatchObject({ halted: false, halt_reason: null });
    expect(routes.missing).toEqual([]);
  });

  it('one consistent state (run 6, h1): after a halt the health read shows it and nothing dialling; a planted patch can make them disagree (h5)', async () => {
    const { routes, ctx } = setup();
    const health = async () => ((await routes.call('GET', '/api/phone/health', {}, undefined, ctx)) as { raw: { admission: { halted: boolean }; engagements_by_state: { dialing: number } } }).raw;
    expect((await health()).admission.halted).toBe(false);
    expect((await health()).engagements_by_state.dialing).toBe(1);
    await routes.call('POST', '/api/phone/halt', {}, { reason: 'operator_pause' }, ctx);
    expect(await health()).toMatchObject({ admission: { halted: true, halt_reason: 'operator_pause' }, engagements_by_state: { dialing: 0 } });
    routes.setOverrides({ 'GET /api/phone/health': { status: 200, patch: { admission: { halted: false, halt_reason: null }, engagements_by_state: { dialing: 1 } } } });
    expect(await health()).toMatchObject({ admission: { halted: false }, engagements_by_state: { dialing: 1, in_call: 2 } });
    expect(routes.missing).toEqual([]);
  });

  it('a role saved in the run reads every question part as none (worked out in the background)', async () => {
    const { routes, ctx } = setup();
    const created = await routes.call('POST', '/api/roles', {}, { title: 'New role', screening_template: [{ id: 'q1', question: 'Why sales?' }, { id: 'q2', question: 'Your last target?' }] }, ctx);
    const id = (created as { raw: { id: string } }).raw.id;
    const parts = await routes.call('GET', '/api/roles/:id/question-parts', { id }, undefined, ctx);
    expect((parts as { raw: unknown }).raw).toEqual({ questions: [{ id: 'q1', status: 'none' }, { id: 'q2', status: 'none' }] });
  });
});

describe('fixture dates and gaps', () => {
  it("health and refresh dates are today's IST day", async () => {
    const { routes, ctx } = setup();
    const health = await routes.call('GET', '/api/phone/health', {}, undefined, ctx);
    expect((health as { raw: { window: { ist_date: string } } }).raw.window.ist_date).toBe(istToday());
    expect(istToday(Date.parse('2026-12-14T19:00:00.000Z'))).toBe('2026-12-15');
  });

  it('every monitoring read has a fixture, and a request none answers is recorded as a gap', async () => {
    const { routes, ctx } = setup();
    for (const path of ['/api/phone/calendar', `${MC}/workflows`, '/api/interview-rounds', '/api/interview-rounds/meet-bookings', '/api/admin/r1/usage', '/api/admin/r1/settings', '/api/admin/audit', '/api/recordings/health']) {
      const r = await routes.call('GET', path, {}, undefined, ctx);
      expect(r.status, path).toBe('ok');
    }
    expect(routes.missing).toEqual([]);
    await routes.call('POST', `${MC}/mappings`, {}, { external_job_id: 'job_x', role_id: SALES }, ctx);
    expect(routes.missing).toEqual([`POST ${MC}/mappings`]);
  });
});
