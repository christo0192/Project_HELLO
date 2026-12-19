/**
 * candidates.search on the evaluation's fixture list (scripts/hiku-eval/fixture-routes.ts): the fixture
 * understands the keys the tool now sends (scorecard window, rubric ticks, page) as the real list reads
 * them, so a case written for the filters runs offline. No network, no model.
 */

import { describe, expect, it } from 'vitest';
import { FixtureRouteClient, istToday } from '../../../../scripts/hiku-eval/fixture-routes.js';
import { createCandidateTools } from '../tools/candidate-tools.js';
import { HikuToolRegistry, type HikuToolContext } from '../tools/registry.js';

const USER = '0e0e0e0e-0000-4000-8000-00000000e7a3';
const JOB = 'ffffffff-6666-4666-8666-000000000001';
/** A live job whose agent has no rubric on the fixture list. */
const JOB_NO_RUBRIC = 'ffffffff-6666-4666-8666-000000000003';
const DAY_MS = 24 * 60 * 60 * 1000;

let seq = 0;
function openTurnOn(routes: FixtureRouteClient): HikuToolContext {
  seq += 1;
  const turnId = `search-${seq}`;
  routes.openTurn(turnId, USER);
  return { userId: USER, role: 'admin', conversationId: 'c', turnId, step: 1, idx: 0, callId: '9d0c3a52-6a0e-4e55-9a51-6c1f1d2e3f60', signal: new AbortController().signal };
}

async function searchRaw(args: Record<string, unknown>) {
  const routes = new FixtureRouteClient({ maxPerTurn: 12 });
  const ctx = openTurnOn(routes);
  const def = new HikuToolRegistry(createCandidateTools({ routes })).get('candidates.search')!;
  return def.handler(args, ctx);
}

async function search(args: Record<string, unknown>) {
  const routes = new FixtureRouteClient({ maxPerTurn: 12 });
  seq += 1;
  const turnId = `search-${seq}`;
  routes.openTurn(turnId, USER);
  const ctx: HikuToolContext = { userId: USER, role: 'admin', conversationId: 'c', turnId, step: 1, idx: 0, callId: '9d0c3a52-6a0e-4e55-9a51-6c1f1d2e3f60', signal: new AbortController().signal };
  const def = new HikuToolRegistry(createCandidateTools({ routes })).get('candidates.search')!;
  const result = await def.handler(args, ctx);
  expect(result.status).toBe('ok');
  const shaped = def.shaper((result as { raw: unknown }).raw, args);
  const data = shaped.data as { total: number; page: number; pages: number; candidates: Array<{ name: string | null }> };
  return { data, names: data.candidates.map((c) => c.name) };
}

describe('candidates.search on the fixture list', () => {
  it('a rubric tick keeps the candidates rated at those levels under the current definition, for a job', async () => {
    // closing: Avery 4, Jordan 4, Riley 2; Sam's 1 was given under an earlier definition, which never counts.
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [3, 4] }] })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [1, 2] }] })).names).toEqual(['Riley Placeholder']);
    // several metrics must all match
    expect((await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [4] }, { key: 'product_knowledge', levels: [3, 4] }] })).names).toEqual(['Jordan Sample']);
  });

  it('the scorecard window is in IST days, inclusive', async () => {
    const today = istToday();
    const yesterday = istToday(Date.now() - DAY_MS);
    expect((await search({ job_id: JOB, scored_from: today, scored_to: today })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
    expect((await search({ job_id: JOB, scored_from: yesterday, scored_to: yesterday })).names.sort()).toEqual(['Riley Placeholder', 'Sam Testcase']);
    expect((await search({ job_id: JOB, scored_from: yesterday, scored_to: today, rubric: [{ key: 'closing', levels: [4] }] })).names.sort()).toEqual(['Avery Example', 'Jordan Sample']);
  });

  it('a page past the last one is empty with the same total; page 1 holds everything the job has', async () => {
    const one = await search({ job_id: JOB, limit: 50 });
    expect(one.data).toMatchObject({ page: 1, pages: 1 });
    expect(one.data.total).toBeGreaterThanOrEqual(5);
    const two = await search({ job_id: JOB, page: 2, limit: 50 });
    expect(two.data).toMatchObject({ page: 2, total: one.data.total });
    expect(two.names).toEqual([]);
  });

  it('the tool\'s own checks decide: an unknown key is refused with the job\'s keys, a job without a rubric is refused', async () => {
    expect(await searchRaw({ job_id: JOB, rubric: [{ key: 'night_shift_fit', levels: [3] }] })).toMatchObject({ status: 'failed', code: 'rubric_key_unknown', detail: { job_metric_1: 'closing', job_metric_2: 'product_knowledge', job_metric_3: 'legacy_pitch' } });
    expect(await searchRaw({ job_id: JOB_NO_RUBRIC, rubric: [{ key: 'closing', levels: [3] }] })).toMatchObject({ status: 'failed', code: 'rubric_unavailable_for_job' });
  });

  it('a tick on a retired metric nobody rated is answered empty by the tool (the list would drop it and answer the whole job)', async () => {
    const result = await searchRaw({ job_id: JOB, rubric: [{ key: 'legacy_pitch', levels: [1, 2, 3, 4] }] });
    expect(result.status).toBe('ok');
    const page = (result as { raw: { page: { total: number; rows: unknown[] } } }).raw.page;
    expect(page.total).toBe(0);
    expect(page.rows).toEqual([]);
    const shaped = (await search({ job_id: JOB, rubric: [{ key: 'closing', levels: [4] }] })).data as unknown as { rubric_applied?: unknown; job_metrics?: unknown };
    expect(shaped.rubric_applied).toEqual([{ key: 'closing', levels: [4], rated_in_job: 2 }]);
    expect(shaped.job_metrics).toEqual([{ key: 'closing' }, { key: 'product_knowledge' }, { key: 'legacy_pitch' }]);
  });

  it('the fixture list is as lenient as the real one: unknown or malformed ticks are dropped (the whole job answers), a key must belong to the job\'s agent, a retired unrated metric is dropped', async () => {
    const routes = new FixtureRouteClient({ maxPerTurn: 12 });
    const ctx = openTurnOn(routes);
    const total = async (body: Record<string, string>): Promise<number> => {
      const r = await routes.call('POST', '/api/candidates/page', {}, { page: '1', size: '50', ...body }, ctx);
      expect(r.status).toBe('ok');
      return (r as { raw: { total: number } }).raw.total;
    };
    const whole = await total({ job: JOB });
    expect(await total({ job: JOB, rubric: 'night_shift_fit:3.4' })).toBe(whole);
    expect(await total({ job: JOB, rubric: 'closing:9;;nonsense;Closing:3' })).toBe(whole);
    expect(await total({ job: JOB, rubric: 'legacy_pitch:1.2.3.4' })).toBe(whole);
    expect(await total({ job: JOB_NO_RUBRIC, rubric: 'closing:4' })).toBe(await total({ job: JOB_NO_RUBRIC }));
    expect(await total({ rubric: 'closing:4' })).toBe(await total({}));
    // A known key still filters, and an unknown key beside it is simply dropped.
    expect(await total({ job: JOB, rubric: 'closing:4;night_shift_fit:1' })).toBe(2);
    const facets = await routes.call('POST', '/api/candidates/facets', {}, { job: JOB, rubric_group: '1' }, ctx);
    expect((facets as { raw: { rubric: unknown } }).raw.rubric).toMatchObject({ rated_total: 4, earlier_version: 1, metrics: [{ key: 'closing', counts: [0, 1, 0, 2] }, { key: 'product_knowledge', counts: [0, 1, 1, 0] }, { key: 'legacy_pitch', counts: [0, 0, 0, 0] }] });
    const none = await routes.call('POST', '/api/candidates/facets', {}, { job: JOB_NO_RUBRIC, rubric_group: '1' }, ctx);
    expect((none as { raw: { rubric: unknown } }).raw.rubric).toBeNull();
  });
});
